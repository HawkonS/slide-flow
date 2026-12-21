"""Tests for the read-first resource title governance maintenance tool."""

import importlib.util
import sqlite3
import tempfile
import unittest
from pathlib import Path


TOOL_PATH = Path(__file__).resolve().parents[1] / "tools" / "govern_resource_titles.py"
SPEC = importlib.util.spec_from_file_location("govern_resource_titles", TOOL_PATH)
tool = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(tool)


def source_row(**overrides):
    row = {
        "resource_id": 1,
        "name": "旧名字",
        "current_version": 2,
        "version_id": 10,
        "ppt_path": "oss://resource/v2.pptx",
    }
    row.update(overrides)
    return row


class TitleInspectionTests(unittest.TestCase):
    def test_extracted_title_becomes_a_candidate_without_mutating_source(self):
        row = source_row()
        before = dict(row)
        result = tool.inspect_resource(row, lambda ref: ["  新的 标题 "])
        self.assertEqual(row, before)
        self.assertEqual(result["status"], tool.READY)
        self.assertEqual(result["extracted_title"], "新的 标题")
        self.assertFalse(result["needs_review"])

    def test_same_empty_missing_and_invalid_sources_are_classified(self):
        cases = [
            (lambda ref: ["旧名字"], "same"),
            (lambda ref: [""], "no_title"),
            (lambda ref: [], "no_title_or_unreadable"),
            (lambda ref: ["一", "二"], "unexpected_slide_count"),
        ]
        for extract, expected in cases:
            with self.subTest(expected=expected):
                result = tool.inspect_resource(source_row(), extract)
                self.assertEqual(result["status"], expected)
        missing = tool.inspect_resource(source_row(version_id=None, ppt_path=""))
        self.assertEqual(missing["status"], "no_source")

    def test_uncertain_titles_are_held_for_review(self):
        generic = tool.inspect_resource(source_row(), lambda ref: ["谢谢聆听"])
        self.assertEqual(generic["status"], tool.READY)
        self.assertIn("generic_title", generic["flags"])
        self.assertTrue(generic["needs_review"])
        placeholder = tool.inspect_resource(source_row(), lambda ref: ["单击此处添加标题"])
        self.assertIn("placeholder_like", placeholder["flags"])
        numeric = tool.inspect_resource(source_row(), lambda ref: ["2026"])
        self.assertIn("numeric_title", numeric["flags"])
        sentence = tool.inspect_resource(source_row(), lambda ref: ["团队参与课题，发现管理瓶颈。"])
        self.assertIn("sentence_like", sentence["flags"])
        self.assertTrue(sentence["needs_review"])

    def test_duplicate_candidates_need_review_and_are_excluded_by_default(self):
        first = tool.inspect_resource(source_row(resource_id=1), lambda ref: ["相同标题"])
        second = tool.inspect_resource(source_row(resource_id=2), lambda ref: ["相同标题"])
        safe = tool.inspect_resource(source_row(resource_id=3), lambda ref: ["唯一标题"])
        rows = [first, second, safe]
        summary = tool.finalize_results(rows)
        self.assertIn("duplicate_candidate_title", first["flags"])
        self.assertTrue(first["needs_review"])
        self.assertEqual(summary["ready_to_rename"], 1)
        self.assertEqual(summary["needs_review"], 2)
        self.assertEqual([row["resource_id"] for row in tool.applicable_rows(rows)], [3])
        self.assertEqual(len(tool.applicable_rows(rows, include_review=True)), 3)

    def test_csv_report_neutralizes_formula_like_titles(self):
        row = tool.inspect_resource(source_row(), lambda ref: ['=HYPERLINK("https://example.invalid","x")'])
        with tempfile.TemporaryDirectory() as directory:
            _, csv_path = tool.write_report(
                Path(directory), [row], tool.finalize_results([row]),
            )
            report = csv_path.read_text(encoding="utf-8-sig")
        self.assertIn("\"'=HYPERLINK(", report)
        self.assertNotIn(',=HYPERLINK(', report)


class TitleApplyTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        self.db.executescript(
            """
            CREATE TABLE resources (
                id INTEGER PRIMARY KEY, name TEXT, current_version INTEGER,
                updated_by INTEGER, updated_at TEXT, deleted_at TEXT
            );
            CREATE TABLE resource_versions (
                id INTEGER PRIMARY KEY, resource_id INTEGER, version_no INTEGER,
                ppt_path TEXT, deleted_at TEXT
            );
            """
        )
        self.db.execute(
            "INSERT INTO resources VALUES (1, '旧名字', 2, 9, 'old', NULL)"
        )
        self.db.execute(
            "INSERT INTO resource_versions VALUES (10, 1, 2, 'oss://resource/v2.pptx', NULL)"
        )
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def report_row(self, **overrides):
        row = tool.inspect_resource(source_row(), lambda ref: ["新的标题"])
        row.update(overrides)
        return row

    def test_apply_only_updates_name_and_actor_on_matching_snapshot(self):
        row = self.report_row()
        result = tool.apply_report([row], self.db, actor_id=7)
        self.assertEqual(len(result["applied"]), 1)
        current = self.db.execute("SELECT * FROM resources WHERE id = 1").fetchone()
        self.assertEqual((current["name"], current["updated_by"], current["current_version"]), ("新的标题", 7, 2))
        self.assertNotEqual(current["updated_at"], "old")
        version = self.db.execute("SELECT * FROM resource_versions WHERE id = 10").fetchone()
        self.assertEqual((version["version_no"], version["ppt_path"]), (2, "oss://resource/v2.pptx"))
        again = tool.apply_report([row], self.db, actor_id=7)
        self.assertEqual(len(again["applied"]), 0)
        self.assertIn("名称在预演后已变化", again["skipped"][0]["reason"])

    def test_changed_source_or_version_is_skipped_before_update(self):
        changed_ref = tool.apply_report([self.report_row(ppt_ref="oss://resource/other.pptx")], self.db, actor_id=7)
        self.assertEqual(len(changed_ref["applied"]), 0)
        self.assertIn("源文件引用", changed_ref["skipped"][0]["reason"])
        changed_version = tool.apply_report([self.report_row(current_version_no=1)], self.db, actor_id=7)
        self.assertEqual(len(changed_version["applied"]), 0)
        self.assertIn("当前版本", changed_version["skipped"][0]["reason"])
        self.assertEqual(self.db.execute("SELECT name FROM resources WHERE id = 1").fetchone()[0], "旧名字")

    def test_backup_creates_an_independent_sqlite_copy(self):
        with tempfile.TemporaryDirectory() as directory:
            source_path = Path(directory) / "source.db"
            target_path = Path(directory) / "backup.db"
            source = sqlite3.connect(source_path)
            source.execute("CREATE TABLE sample (value TEXT)")
            source.execute("INSERT INTO sample VALUES ('kept')")
            source.commit()
            source.close()
            tool.backup_database(source_path, target_path)
            restored = sqlite3.connect(target_path)
            self.assertEqual(restored.execute("SELECT value FROM sample").fetchone()[0], "kept")
            restored.close()


if __name__ == "__main__":
    unittest.main()
