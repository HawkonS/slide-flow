"""Title-linkage rename preview and atomic iteration tests."""

from __future__ import annotations

import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from PIL import Image
from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.util import Pt

from app.config import settings
from app.core.permissions import require_user
from app.core.ppt import extract_pptx_titles
from app.db import init_db, new_resource_detail_token, now_iso
from app.routers.dependencies import db_read_dep, db_dep
from app.routers.resources import title_sync as title_sync_router
from app.services.resource_import import commit as resource_import_commit
from app.services.resource_import.rendering import RESOURCE_IMPORT_RENDERER_VERSION
from app.services.resource_import.remote_fonts import sha256_file
from app.services.resource_import.sessions import _resource_import_root
from app.services.resource_import.commit import _commit_resource_iteration_sync
from app.services.resource_title_sync import (
    commit_title_sync_sync,
    create_title_sync_preview,
    normalize_title_sync_name,
)


class ResourceTitleSyncTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="slideflow-title-sync-")
        self.root = Path(self.temporary.name).resolve()
        paths = {
            "root_dir": self.root,
            "data_dir": self.root / "data",
            "db_dir": self.root / "data" / "db",
            "assets_dir": self.root / "data" / "assets",
            "resources_dir": self.root / "data" / "assets" / "resources",
            "templates_dir": self.root / "data" / "assets" / "templates",
            "fonts_dir": self.root / "data" / "assets" / "fonts",
            "thumbs_dir": self.root / "data" / "assets" / "thumbs",
            "downloads_dir": self.root / "data" / "assets" / "downloads",
            "log_dir": self.root / "data" / "logs",
            "db_path": self.root / "data" / "db" / "slide_flow.db",
        }
        self.patchers = [patch.object(settings, name, value) for name, value in paths.items()]
        self.patchers.append(patch.object(settings, "storage_backend", "local"))
        for patcher in self.patchers:
            patcher.start()

        init_db()
        self.db = sqlite3.connect(settings.db_path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA foreign_keys = ON")
        self.owner = self.insert_user("title-owner")
        self.other = self.insert_user("title-other")
        self.current_user = self.owner

        app = FastAPI()
        app.include_router(title_sync_router.router)
        app.dependency_overrides[require_user] = lambda: self.current_user
        app.dependency_overrides[db_dep] = lambda: self.db
        app.dependency_overrides[db_read_dep] = lambda: self.db
        self.client = TestClient(app)

    def tearDown(self):
        self.client.close()
        self.db.close()
        for patcher in reversed(self.patchers):
            patcher.stop()
        self.temporary.cleanup()

    def insert_user(self, username: str) -> sqlite3.Row:
        timestamp = now_iso()
        user_id = int(
            self.db.execute(
                """
                INSERT INTO users (
                    name, username, username_key, password_hash, role, created_at, updated_at
                ) VALUES (?, ?, ?, 'not-used', 'user', ?, ?)
                """,
                (username, username, username, timestamp, timestamp),
            ).lastrowid
        )
        self.db.commit()
        return self.db.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()

    def make_pptx(self, name: str, title: str, *, placeholder: bool = True) -> Path:
        path = settings.resources_dir / name
        path.parent.mkdir(parents=True, exist_ok=True)
        prs = Presentation()
        if placeholder:
            slide = prs.slides.add_slide(prs.slide_layouts[5])
            slide.shapes.title.text = title
            run = slide.shapes.title.text_frame.paragraphs[0].runs[0]
            run.font.size = Pt(32)
            run.font.bold = True
            run.font.color.rgb = RGBColor(20, 40, 80)
        else:
            slide = prs.slides.add_slide(prs.slide_layouts[6])
            box = slide.shapes.add_textbox(400000, 200000, 6000000, 800000)
            box.text_frame.text = title
        prs.save(path)
        return path

    def insert_resource(self, *, title: str = "旧标题", placeholder: bool = True) -> int:
        timestamp = now_iso()
        ppt_path = self.make_pptx(f"resource-{timestamp}-{id(object())}.pptx", title, placeholder=placeholder)
        png_path = ppt_path.with_suffix(".png")
        Image.new("RGB", (320, 180), "white").save(png_path)
        resource_id = int(
            self.db.execute(
                """
                INSERT INTO resources (
                    detail_token, name, owner_id, subject, tags, status,
                    visibility_scope, management_scope, secrecy_level,
                    current_version, updated_by, created_at, updated_at
                ) VALUES (?, ?, ?, '产品', '', '正式', 'private', 'private', '', 1, ?, ?, ?)
                """,
                (
                    new_resource_detail_token(),
                    title,
                    int(self.owner["id"]),
                    int(self.owner["id"]),
                    timestamp,
                    timestamp,
                ),
            ).lastrowid
        )
        self.db.execute(
            """
            INSERT INTO resource_versions (
                resource_id, version_no, ppt_path, png_path, font_names, missing_fonts,
                common_remark_html, change_note, created_by, created_at
            ) VALUES (?, 1, ?, ?, '[]', '[]', '<p>keep</p>', 'v1', ?, ?)
            """,
            (resource_id, str(ppt_path), str(png_path), int(self.owner["id"]), timestamp),
        )
        version_id = int(
            self.db.execute(
                "SELECT id FROM resource_versions WHERE resource_id = ? AND version_no = 1",
                (resource_id,),
            ).fetchone()["id"]
        )
        self.db.execute(
            "INSERT INTO personal_remarks (resource_id, version_id, user_id, content_html, updated_at) VALUES (?, ?, ?, ?, ?)",
            (resource_id, version_id, int(self.owner["id"]), "<p>mine</p>", timestamp),
        )
        self.db.commit()
        return resource_id

    def insert_template(self, *, name: str = "标准标题模板", placeholder: bool = True) -> int:
        timestamp = now_iso()
        path = settings.templates_dir / f"template-{timestamp}-{id(object())}.pptx"
        path.parent.mkdir(parents=True, exist_ok=True)
        prs = Presentation()
        layout = prs.slide_layouts[5] if placeholder else prs.slide_layouts[6]
        slide = prs.slides.add_slide(layout)
        if placeholder:
            slide.shapes.title.text = "模板标题"
            run = slide.shapes.title.text_frame.paragraphs[0].runs[0]
            run.font.size = Pt(40)
            run.font.bold = True
            run.font.color.rgb = RGBColor(20, 40, 200)
        prs.save(path)
        return int(
            self.db.execute(
                """
                INSERT INTO templates (
                    name, series, subject, platform, ratio, template_type,
                    office_file_name, office_path, font_names, missing_fonts,
                    visibility_scope, management_scope, owner_id, created_at, updated_at
                ) VALUES (?, '', '产品', 'wps', '16:9', 'content', ?, ?, '[]', '[]', 'public', 'private', ?, ?, ?)
                """,
                (name, path.name, str(path), int(self.owner["id"]), timestamp, timestamp),
            ).lastrowid
        )

    def metadata(self, name: str) -> dict:
        return {
            "name": name,
            "subject": "产品",
            "tags": "",
            "status": "正式",
            "visibility_scope": "private",
            "management_scope": "private",
            "visible_user_ids": [],
            "visible_user_tags": [],
            "manage_user_ids": [],
            "manage_user_tags": [],
        }

    def make_ready_session(
        self, resource_id: int, name: str, *, rebuild_from_template: bool = False, template_id: int | None = None,
        current_title: str | None = None,
    ) -> tuple[str, dict]:
        result = create_title_sync_preview(
            self.db, resource_id, name, self.owner,
            template_id=template_id, rebuild_from_template=rebuild_from_template, current_title=current_title,
        )
        self.assertTrue(result["supported"], result)
        session_id = result["session_id"]
        directory = _resource_import_root() / session_id
        session = json.loads((directory / "session.json").read_text(encoding="utf-8"))
        preview_dir = directory / "previews_ready"
        preview_dir.mkdir()
        preview = preview_dir / "page.png"
        Image.new("RGB", (320, 180), "white").save(preview)
        source = directory / "title_sync_source.pptx"
        session.update(
            preview_status="ready",
            preview_paths=[str(preview)],
            preview_hashes=[sha256_file(preview)],
            split_paths=[str(source)],
            split_hashes=[sha256_file(source)],
            rendered_source_sha256=sha256_file(source),
            renderer_version=RESOURCE_IMPORT_RENDERER_VERSION,
            render_attempt="ready",
        )
        (directory / "session.json").write_text(json.dumps(session), encoding="utf-8")
        return session_id, session

    def test_preview_uses_temporary_copy_and_leaves_stored_version_untouched(self):
        resource_id = self.insert_resource()
        before_resource = dict(
            self.db.execute("SELECT * FROM resources WHERE id = ?", (resource_id,)).fetchone()
        )
        before_version = dict(
            self.db.execute("SELECT * FROM resource_versions WHERE resource_id = ?", (resource_id,)).fetchone()
        )
        before_ppt = Path(before_version["ppt_path"]).read_bytes()

        result = create_title_sync_preview(self.db, resource_id, "  新标题  测试 ", self.owner)

        self.assertEqual(result["supported"], True)
        self.assertEqual(result["old_title"], "旧标题")
        self.assertEqual(result["new_title"], "新标题 测试")
        self.assertEqual(
            dict(self.db.execute("SELECT * FROM resources WHERE id = ?", (resource_id,)).fetchone()),
            before_resource,
        )
        self.assertEqual(
            dict(self.db.execute("SELECT * FROM resource_versions WHERE resource_id = ?", (resource_id,)).fetchone()),
            before_version,
        )
        self.assertEqual(Path(before_version["ppt_path"]).read_bytes(), before_ppt)
        session_dir = _resource_import_root() / result["session_id"]
        session = json.loads((session_dir / "session.json").read_text(encoding="utf-8"))
        self.assertEqual(session["purpose"], "title_sync")
        self.assertEqual(session["base_version_no"], 1)
        self.assertEqual(session["target_name"], "新标题 测试")
        self.assertEqual(extract_pptx_titles(session_dir / "title_sync_source.pptx"), ["新标题 测试"])
        self.assertEqual(extract_pptx_titles(Path(before_version["ppt_path"])), ["旧标题"])

    def test_preview_falls_back_for_inferred_titles_and_already_matching_names(self):
        inferred = self.insert_resource(title="左上角标题", placeholder=False)
        imports = _resource_import_root()
        before = {p.name for p in imports.iterdir() if p.is_dir()}
        unsupported = create_title_sync_preview(self.db, inferred, "新标题", self.owner)
        self.assertEqual(unsupported["supported"], False)
        self.assertEqual(unsupported["reason"], "no_title_placeholder")
        self.assertEqual({p.name for p in imports.iterdir() if p.is_dir()}, before)

        standard = self.insert_resource(title="旧标题")
        same = create_title_sync_preview(self.db, standard, "旧标题", self.owner)
        self.assertEqual(same["supported"], False)
        self.assertEqual(same["reason"], "already_matches")
        self.assertEqual({p.name for p in imports.iterdir() if p.is_dir()}, before)

    def test_template_fallback_inserts_title_placeholder_and_removes_inferred_title(self):
        resource_id = self.insert_resource(title="左上角标题", placeholder=False)
        before = Path(
            self.db.execute("SELECT ppt_path FROM resource_versions WHERE resource_id = ?", (resource_id,)).fetchone()["ppt_path"]
        ).read_bytes()
        template_id = self.insert_template()
        imports = _resource_import_root()
        before_dirs = {path.name for path in imports.iterdir() if path.is_dir()}

        initial = create_title_sync_preview(self.db, resource_id, "新标题", self.owner)
        self.assertEqual(initial["supported"], False)
        self.assertEqual(initial["reason"], "no_title_placeholder")
        self.assertEqual({path.name for path in imports.iterdir() if path.is_dir()}, before_dirs)

        result = create_title_sync_preview(self.db, resource_id, "新标题", self.owner, template_id=template_id)
        self.assertTrue(result["supported"], result)
        self.assertEqual(result["template_id"], template_id)
        self.assertEqual(result["template_name"], "标准标题模板")
        self.assertEqual(result["removed_title"], "左上角标题")
        session_dir = imports / result["session_id"]
        session = json.loads((session_dir / "session.json").read_text(encoding="utf-8"))
        self.assertEqual(session["old_title"], "左上角标题")
        rewritten = Presentation(session_dir / "title_sync_source.pptx").slides[0]
        self.assertEqual(rewritten.shapes.title.text, "新标题")
        self.assertFalse(any(getattr(shape, "has_text_frame", False) and shape.text == "左上角标题" for shape in rewritten.shapes))
        run = rewritten.shapes.title.text_frame.paragraphs[0].runs[0]
        self.assertEqual(run.font.size.pt, 40)
        self.assertEqual(str(run.font.color.rgb), "1428C8")
        self.assertEqual(
            Path(self.db.execute("SELECT ppt_path FROM resource_versions WHERE resource_id = ?", (resource_id,)).fetchone()["ppt_path"]).read_bytes(),
            before,
        )
        self.assertTrue(session["template_title_replacement"])
        self.assertFalse(session["manual_title_removal"])
        ready_session_id, _ = self.make_ready_session(
            resource_id, "单标题模板替换", template_id=template_id,
        )
        committed = self.client.post(
            f"/api/resources/{resource_id}/title-sync/{ready_session_id}/commit-title",
        )
        self.assertEqual(committed.status_code, 200, committed.text)
        self.assertEqual(committed.json()["version_no"], 2)
        rewritten = Presentation(settings.abs_path(
            self.db.execute(
                "SELECT ppt_path FROM resource_versions WHERE resource_id = ? AND version_no = 2",
                (resource_id,),
            ).fetchone()["ppt_path"]
        )).slides[0]
        self.assertEqual(rewritten.shapes.title.text, "单标题模板替换")

    def test_template_fallback_keeps_generic_title_sync_commit_for_metadata_edits(self):
        resource_id = self.insert_resource(title="左上角标题", placeholder=False)
        template_id = self.insert_template()
        session_id, _ = self.make_ready_session(resource_id, "模板后的标题", template_id=template_id)
        response = self.client.post(
            f"/api/resources/{resource_id}/title-sync/{session_id}/commit",
            json=self.metadata("模板后的标题"),
        )
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["version_no"], 2)
        current = self.db.execute(
            "SELECT name, subject, status, current_version FROM resources WHERE id = ?", (resource_id,),
        ).fetchone()
        self.assertEqual(
            (current["name"], current["subject"], current["status"], current["current_version"]),
            ("模板后的标题", "产品", "正式", 2),
        )
        latest = settings.abs_path(
            self.db.execute(
                "SELECT ppt_path FROM resource_versions WHERE resource_id = ? AND version_no = 2", (resource_id,),
            ).fetchone()["ppt_path"]
        )
        self.assertEqual(extract_pptx_titles(latest), ["模板后的标题"])

    def test_single_title_template_correction_replaces_real_title_placeholder(self):
        resource_id = self.insert_resource(title="识别错的旧标题", placeholder=True)
        template_id = self.insert_template()
        result = create_title_sync_preview(
            self.db, resource_id, "用户给的正确标题", self.owner, template_id=template_id,
        )
        self.assertTrue(result["supported"], result)
        self.assertEqual(result["removed_title"], "识别错的旧标题")
        rewritten = Presentation(_resource_import_root() / result["session_id"] / "title_sync_source.pptx").slides[0]
        self.assertEqual(rewritten.shapes.title.text, "用户给的正确标题")
        self.assertFalse(any(
            getattr(shape, "has_text_frame", False) and shape.text == "识别错的旧标题"
            for shape in rewritten.shapes
        ))
        self.assertEqual(rewritten.shapes.title.text_frame.paragraphs[0].runs[0].font.size.pt, 40)
        session = json.loads(
            (_resource_import_root() / result["session_id"] / "session.json").read_text(encoding="utf-8")
        )
        self.assertTrue(session["template_title_replacement"])
        self.assertFalse(session["manual_title_removal"])

    def test_template_fallback_rejects_template_without_title_or_visibility(self):
        resource_id = self.insert_resource(title="左上角标题", placeholder=False)
        usable = self.insert_template()
        bad_template = self.insert_template(name="无标题模板", placeholder=False)
        imports = _resource_import_root()
        before = {path.name for path in imports.iterdir() if path.is_dir()}
        result = create_title_sync_preview(self.db, resource_id, "新标题", self.owner, template_id=bad_template)
        self.assertEqual(result["supported"], False)
        self.assertEqual(result["reason"], "template_no_title_placeholder")
        self.assertEqual({path.name for path in imports.iterdir() if path.is_dir()}, before)
        self.db.execute("UPDATE templates SET visibility_scope = 'private', owner_id = ? WHERE id = ?", (int(self.other["id"]), usable))
        self.db.commit()
        with self.assertRaises(HTTPException) as forbidden:
            create_title_sync_preview(self.db, resource_id, "新标题", self.owner, template_id=usable)
        self.assertEqual(forbidden.exception.status_code, 403)
        self.assertEqual({path.name for path in imports.iterdir() if path.is_dir()}, before)

    def test_explicit_old_title_correction_removes_only_matching_text_and_inserts_template_title(self):
        resource_id = self.insert_resource(title="错误的页面标题", placeholder=False)
        source_path = Path(
            self.db.execute("SELECT ppt_path FROM resource_versions WHERE resource_id = ?", (resource_id,)).fetchone()[0]
        )
        presentation = Presentation(source_path)
        presentation.slides[0].shapes.add_textbox(400000, 1700000, 6000000, 800000).text_frame.text = "不能删除的正文"
        presentation.save(source_path)
        template_id = self.insert_template()
        result = create_title_sync_preview(
            self.db, resource_id, "真正的标题", self.owner,
            template_id=template_id, current_title="错误的页面标题",
        )
        self.assertTrue(result["supported"], result)
        session_id = result["session_id"]
        generated = Presentation(_resource_import_root() / session_id / "title_sync_source.pptx").slides[0]
        self.assertEqual(generated.shapes.title.text, "真正的标题")
        texts = [shape.text for shape in generated.shapes if getattr(shape, "has_text_frame", False)]
        self.assertNotIn("错误的页面标题", texts)
        self.assertIn("不能删除的正文", texts)
        self.assertEqual(result["removed_title"], "错误的页面标题")

    def test_explicit_old_title_correction_rejects_unmatched_text_without_leaving_sessions(self):
        resource_id = self.insert_resource(title="页面上的错误标题", placeholder=False)
        template_id = self.insert_template()
        imports = _resource_import_root()
        before = {path.name for path in imports.iterdir() if path.is_dir()}
        result = create_title_sync_preview(
            self.db, resource_id, "真正的标题", self.owner,
            template_id=template_id, current_title="不存在的标题",
        )
        self.assertFalse(result["supported"])
        self.assertEqual(result["reason"], "current_title_not_found")
        self.assertEqual({path.name for path in imports.iterdir() if path.is_dir()}, before)

    def test_explicit_old_title_correction_can_replace_a_real_title_placeholder_and_commit(self):
        resource_id = self.insert_resource(title="旧的标准标题", placeholder=True)
        template_id = self.insert_template()
        old_ppt = Path(
            self.db.execute("SELECT ppt_path FROM resource_versions WHERE resource_id = ?", (resource_id,)).fetchone()[0]
        )
        old_bytes = old_ppt.read_bytes()
        session_id, _ = self.make_ready_session(
            resource_id, "纠正后的标准标题", template_id=template_id, current_title="旧的标准标题",
        )
        generated = Presentation(_resource_import_root() / session_id / "title_sync_source.pptx").slides[0]
        self.assertEqual(generated.shapes.title.text, "纠正后的标准标题")
        self.assertEqual(generated.shapes.title.text_frame.paragraphs[0].runs[0].font.size.pt, 40)
        old_version = self.db.execute(
            "SELECT id, ppt_path FROM resource_versions WHERE resource_id = ? AND version_no = 1",
            (resource_id,),
        ).fetchone()
        run_id = self.db.execute(
            """INSERT INTO resource_title_governance_runs
               (owner_id, status, total, completed, created_at, updated_at)
               VALUES (?, 'ready', 1, 1, ?, ?)""",
            (int(self.owner["id"]), now_iso(), now_iso()),
        ).lastrowid
        self.db.execute(
            """INSERT INTO resource_title_governance_items
               (run_id, resource_id, current_name, extracted_title, status, flags_json,
                current_version_no, source_version_id, ppt_ref, decision)
               VALUES (?, ?, ?, ?, 'would_rename', '[]', 1, ?, ?, 'pending')""",
            (run_id, resource_id, "旧的标准标题", "纠正后的标准标题", int(old_version["id"]), old_version["ppt_path"]),
        )
        self.db.commit()
        generic = self.client.post(
            f"/api/resources/{resource_id}/title-sync/{session_id}/commit",
            json=self.metadata("不应使用通用提交"),
        )
        self.assertEqual(generic.status_code, 400, generic.text)
        response = self.client.post(
            f"/api/resources/{resource_id}/title-sync/{session_id}/commit-title",
        )
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["version_no"], 2)
        current = self.db.execute(
            "SELECT name, current_version FROM resources WHERE id = ?", (resource_id,),
        ).fetchone()
        self.assertEqual((current["name"], current["current_version"]), ("纠正后的标准标题", 2))
        latest = settings.abs_path(
            self.db.execute(
                "SELECT ppt_path FROM resource_versions WHERE resource_id = ? AND version_no = 2", (resource_id,),
            ).fetchone()["ppt_path"]
        )
        self.assertIsNotNone(latest)
        self.assertEqual(extract_pptx_titles(latest), ["纠正后的标准标题"])
        self.assertEqual(old_ppt.read_bytes(), old_bytes)
        latest_row = self.db.execute(
            "SELECT id, common_remark_html FROM resource_versions WHERE resource_id = ? AND version_no = 2",
            (resource_id,),
        ).fetchone()
        self.assertEqual(latest_row["common_remark_html"], "<p>keep</p>")
        self.assertEqual(
            self.db.execute(
                "SELECT COUNT(*) FROM personal_remarks WHERE resource_id = ? AND version_id = ?",
                (resource_id, int(latest_row["id"])),
            ).fetchone()[0],
            1,
        )
        governance_item = self.db.execute(
            "SELECT * FROM resource_title_governance_items WHERE run_id = ? AND resource_id = ?",
            (run_id, resource_id),
        ).fetchone()
        self.assertEqual(governance_item["status"], "same")
        self.assertEqual(governance_item["decision"], "confirmed")
        self.assertEqual(governance_item["current_name"], "纠正后的标准标题")
        self.assertEqual(governance_item["confirmed_name"], "纠正后的标准标题")
        self.assertEqual(governance_item["applied_name"], "纠正后的标准标题")
        self.assertIsNotNone(governance_item["applied_at"])
        self.assertEqual(governance_item["current_version_no"], 2)
        self.assertEqual(governance_item["source_version_id"], int(latest_row["id"]))

        # A run written before this reconciliation existed must also settle on
        # the next read, without forcing a destructive re-extraction.
        from app.services.resource_title_governance import reconcile_latest_title_governance_title_versions

        self.db.execute(
            """UPDATE resource_title_governance_items
               SET current_name = '旧的标准标题', extracted_title = '旧标题', status = 'would_rename',
                   current_version_no = 1, source_version_id = ?, ppt_ref = ?,
                   decision = 'pending', confirmed_name = NULL, decided_at = NULL,
                   applied_name = NULL, applied_at = NULL
               WHERE run_id = ? AND resource_id = ?""",
            (int(old_version["id"]), old_version["ppt_path"], run_id, resource_id),
        )
        self.db.commit()
        self.assertTrue(reconcile_latest_title_governance_title_versions(self.db, int(self.owner["id"])))
        self.db.commit()
        healed = self.db.execute(
            "SELECT * FROM resource_title_governance_items WHERE run_id = ? AND resource_id = ?",
            (run_id, resource_id),
        ).fetchone()
        self.assertEqual((healed["status"], healed["applied_name"]), ("same", "纠正后的标准标题"))

    def test_explicit_old_title_correction_rejects_duplicate_matching_shapes_atomically(self):
        resource_id = self.insert_resource(title="重复的标题", placeholder=False)
        source_path = Path(
            self.db.execute("SELECT ppt_path FROM resource_versions WHERE resource_id = ?", (resource_id,)).fetchone()[0]
        )
        presentation = Presentation(source_path)
        presentation.slides[0].shapes.add_textbox(400000, 1500000, 6000000, 800000).text_frame.text = "重复的标题"
        presentation.save(source_path)
        imports = _resource_import_root()
        before = {path.name for path in imports.iterdir() if path.is_dir()}
        result = create_title_sync_preview(
            self.db, resource_id, "新标题", self.owner,
            template_id=self.insert_template(), current_title="重复的标题",
        )
        self.assertFalse(result["supported"])
        self.assertEqual(result["reason"], "current_title_ambiguous")
        self.assertEqual({path.name for path in imports.iterdir() if path.is_dir()}, before)

    def test_explicit_old_title_correction_matches_first_paragraph_and_empty_title_placeholder(self):
        resource_id = self.insert_resource(title="第一段标题", placeholder=False)
        source_path = Path(
            self.db.execute("SELECT ppt_path FROM resource_versions WHERE resource_id = ?", (resource_id,)).fetchone()[0]
        )
        presentation = Presentation(source_path)
        presentation.slides[0].shapes[0].text_frame.add_paragraph().text = "第二段说明"
        presentation.save(source_path)
        template_id = self.insert_template()
        result = create_title_sync_preview(
            self.db, resource_id, "纠正后的标题", self.owner,
            template_id=template_id, current_title="第一段标题",
        )
        self.assertTrue(result["supported"], result)
        generated = Presentation(_resource_import_root() / result["session_id"] / "title_sync_source.pptx").slides[0]
        self.assertIn("第二段说明", [shape.text for shape in generated.shapes if getattr(shape, "has_text_frame", False)])

        blank_placeholder = self.insert_resource(title="临时标题", placeholder=True)
        path = Path(
            self.db.execute("SELECT ppt_path FROM resource_versions WHERE resource_id = ?", (blank_placeholder,)).fetchone()[0]
        )
        presentation = Presentation(path)
        presentation.slides[0].shapes.title.text = ""
        presentation.slides[0].shapes.add_textbox(400000, 1600000, 6000000, 800000).text_frame.text = "独立错误标题"
        presentation.save(path)
        repaired = create_title_sync_preview(
            self.db, blank_placeholder, "正确标题", self.owner,
            template_id=template_id, current_title="独立错误标题",
        )
        self.assertTrue(repaired["supported"], repaired)
        rewritten = Presentation(_resource_import_root() / repaired["session_id"] / "title_sync_source.pptx").slides[0]
        self.assertEqual(rewritten.shapes.title.text, "正确标题")

    def test_stale_title_correction_preview_cannot_overwrite_a_newer_name(self):
        resource_id = self.insert_resource(title="旧页面标题", placeholder=False)
        session_id, _ = self.make_ready_session(
            resource_id, "纠正标题", template_id=self.insert_template(), current_title="旧页面标题",
        )
        self.db.execute("UPDATE resources SET name = ? WHERE id = ?", ("刚修改的新名称", resource_id))
        self.db.commit()
        response = self.client.post(
            f"/api/resources/{resource_id}/title-sync/{session_id}/commit-title",
        )
        self.assertEqual(response.status_code, 409, response.text)
        current = self.db.execute(
            "SELECT name, current_version FROM resources WHERE id = ?", (resource_id,),
        ).fetchone()
        self.assertEqual((current["name"], current["current_version"]), ("刚修改的新名称", 1))

    def test_rebuild_preview_uses_template_page_and_replaces_old_content_as_new_version(self):
        resource_id = self.insert_resource(title="旧页面正文标题", placeholder=False)
        template_id = self.insert_template()
        old_ppt = Path(
            self.db.execute("SELECT ppt_path FROM resource_versions WHERE resource_id = ?", (resource_id,)).fetchone()[0]
        )
        old_bytes = old_ppt.read_bytes()
        session_id, _ = self.make_ready_session(
            resource_id, "模板生成的新标题", rebuild_from_template=True, template_id=template_id,
        )
        session_dir = _resource_import_root() / session_id
        generated = Presentation(session_dir / "title_sync_source.pptx").slides[0]
        self.assertEqual(generated.shapes.title.text, "模板生成的新标题")
        self.assertFalse(any(
            getattr(shape, "has_text_frame", False) and "旧页面正文标题" in shape.text
            for shape in generated.shapes
        ))
        self.assertEqual(old_ppt.read_bytes(), old_bytes)
        generic = self.client.post(
            f"/api/resources/{resource_id}/title-sync/{session_id}/commit",
            json=self.metadata("另一个名字"),
        )
        self.assertEqual(generic.status_code, 400, generic.text)
        response = self.client.post(
            f"/api/resources/{resource_id}/title-sync/{session_id}/commit-rebuild",
        )
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["version_no"], 2)
        current = self.db.execute(
            "SELECT name, current_version FROM resources WHERE id = ?", (resource_id,),
        ).fetchone()
        self.assertEqual((current["name"], current["current_version"]), ("模板生成的新标题", 2))
        self.assertEqual(
            self.db.execute("SELECT COUNT(*) FROM resource_versions WHERE resource_id = ?", (resource_id,)).fetchone()[0],
            2,
        )
        self.assertEqual(old_ppt.read_bytes(), old_bytes)

    def test_preview_validates_name_and_management_permission(self):
        resource_id = self.insert_resource()
        for bad_name in ("", "   ", "a" * 121, "标题\n换行"):
            with self.assertRaises(HTTPException) as raised:
                normalize_title_sync_name(bad_name)
            self.assertEqual(raised.exception.status_code, 400)
        with self.assertRaises(HTTPException) as forbidden:
            create_title_sync_preview(self.db, resource_id, "新标题", self.other)
        self.assertEqual(forbidden.exception.status_code, 403)
        self.assertEqual(normalize_title_sync_name("  新   标题 "), "新 标题")

    def test_page_title_endpoint_reuses_import_extraction_without_writing(self):
        resource_id = self.insert_resource(title="页面上的标题")
        before_resource = dict(
            self.db.execute("SELECT * FROM resources WHERE id = ?", (resource_id,)).fetchone()
        )
        before_version = dict(
            self.db.execute("SELECT * FROM resource_versions WHERE resource_id = ?", (resource_id,)).fetchone()
        )
        before_ppt = Path(before_version["ppt_path"]).read_bytes()
        imports = _resource_import_root()
        before_sessions = {p.name for p in imports.iterdir() if p.is_dir()}

        response = self.client.get(f"/api/resources/{resource_id}/page-title")

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {"title": "页面上的标题"})
        self.assertEqual(
            dict(self.db.execute("SELECT * FROM resources WHERE id = ?", (resource_id,)).fetchone()),
            before_resource,
        )
        self.assertEqual(
            dict(self.db.execute("SELECT * FROM resource_versions WHERE resource_id = ?", (resource_id,)).fetchone()),
            before_version,
        )
        self.assertEqual(Path(before_version["ppt_path"]).read_bytes(), before_ppt)
        self.assertEqual({p.name for p in imports.iterdir() if p.is_dir()}, before_sessions)

    def test_page_title_endpoint_returns_inferred_title_and_empty_for_blank_page(self):
        inferred = self.insert_resource(title="左上角标题", placeholder=False)
        response = self.client.get(f"/api/resources/{inferred}/page-title")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {"title": "左上角标题"})

        blank = self.insert_resource(title="", placeholder=False)
        response = self.client.get(f"/api/resources/{blank}/page-title")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {"title": ""})

    def test_page_title_endpoint_requires_management_permission(self):
        resource_id = self.insert_resource()
        self.current_user = self.other
        response = self.client.get(f"/api/resources/{resource_id}/page-title")
        self.assertEqual(response.status_code, 403, response.text)
        self.assertNotIn("页面上的标题", response.text)

        self.current_user = self.owner
        missing = self.client.get("/api/resources/999999/page-title")
        self.assertEqual(missing.status_code, 404, missing.text)

    def test_page_title_endpoint_reports_missing_ppt_source(self):
        resource_id = self.insert_resource()
        ppt_path = Path(
            self.db.execute(
                "SELECT ppt_path FROM resource_versions WHERE resource_id = ?",
                (resource_id,),
            ).fetchone()["ppt_path"]
        )
        ppt_path.unlink()
        response = self.client.get(f"/api/resources/{resource_id}/page-title")
        self.assertEqual(response.status_code, 404, response.text)
        self.assertIn("找不到当前版本的 PPT 源文件", response.json()["detail"])

    def test_preview_endpoint_returns_supported_session(self):
        resource_id = self.insert_resource()
        response = self.client.post(
            f"/api/resources/{resource_id}/title-sync/preview",
            json={"name": "接口新标题"},
        )
        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertTrue(body["supported"])
        self.assertEqual(body["new_title"], "接口新标题")
        self.assertTrue((_resource_import_root() / body["session_id"] / "session.json").is_file())

    def test_preview_endpoint_accepts_template_fallback_id(self):
        resource_id = self.insert_resource(title="左上角标题", placeholder=False)
        template_id = self.insert_template()
        response = self.client.post(
            f"/api/resources/{resource_id}/title-sync/preview",
            json={"name": "模板接口标题", "template_id": template_id},
        )
        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertTrue(body["supported"], body)
        self.assertEqual(body["template_id"], template_id)
        self.assertEqual(body["template_name"], "标准标题模板")

    def test_commit_applies_metadata_and_creates_version_atomically(self):
        resource_id = self.insert_resource()
        timestamp = now_iso()
        self.db.execute(
            "INSERT INTO resource_fingerprints (resource_id, version_no, dhash, hash_version, updated_at) VALUES (?, 1, 'abc', 1, ?)",
            (resource_id, timestamp),
        )
        self.db.execute(
            "INSERT INTO resource_text_fingerprints (resource_id, version_no, text, extractor_version, updated_at) VALUES (?, 1, 'text', 1, ?)",
            (resource_id, timestamp),
        )
        self.db.commit()
        session_id, session = self.make_ready_session(resource_id, "新标题")
        payload = self.metadata("新标题")
        payload["subject"] = "新主体"

        response = self.client.post(
            f"/api/resources/{resource_id}/title-sync/{session_id}/commit",
            json=payload,
        )

        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertEqual(body["version_no"], 2)
        resource = self.db.execute("SELECT * FROM resources WHERE id = ?", (resource_id,)).fetchone()
        self.assertEqual(resource["name"], "新标题")
        self.assertEqual(resource["subject"], "新主体")
        self.assertEqual(resource["current_version"], 2)
        versions = self.db.execute(
            "SELECT * FROM resource_versions WHERE resource_id = ? ORDER BY version_no", (resource_id,)
        ).fetchall()
        self.assertEqual([row["version_no"] for row in versions], [1, 2])
        self.assertEqual(versions[0]["change_note"], "v1")
        self.assertEqual(versions[1]["change_note"], "标题改名：旧标题 → 新标题")
        self.assertEqual(versions[1]["common_remark_html"], "<p>keep</p>")
        stored_ppt = settings.abs_path(versions[1]["ppt_path"])
        self.assertIsNotNone(stored_ppt)
        self.assertTrue(stored_ppt.is_file())
        self.assertEqual(extract_pptx_titles(stored_ppt), ["新标题"])
        remarks = self.db.execute(
            "SELECT version_id, content_html FROM personal_remarks WHERE resource_id = ? ORDER BY version_id",
            (resource_id,),
        ).fetchall()
        self.assertEqual([row["content_html"] for row in remarks], ["<p>mine</p>", "<p>mine</p>"])
        self.assertIsNone(
            self.db.execute("SELECT 1 FROM resource_fingerprints WHERE resource_id = ?", (resource_id,)).fetchone()
        )
        self.assertIsNone(
            self.db.execute("SELECT 1 FROM resource_text_fingerprints WHERE resource_id = ?", (resource_id,)).fetchone()
        )
        self.assertFalse((_resource_import_root() / session_id).exists())

        replay = self.client.post(
            f"/api/resources/{resource_id}/title-sync/{session_id}/commit",
            json=payload,
        )
        self.assertEqual(replay.status_code, 200, replay.text)
        self.assertEqual(replay.json()["version_no"], 2)
        self.assertEqual(
            self.db.execute("SELECT COUNT(*) FROM resource_versions WHERE resource_id = ?", (resource_id,)).fetchone()[0],
            2,
        )

    def test_commit_rejects_stale_version_target_mismatch_and_wrong_purpose(self):
        resource_id = self.insert_resource()
        session_id, session = self.make_ready_session(resource_id, "新标题")
        mismatch = self.client.post(
            f"/api/resources/{resource_id}/title-sync/{session_id}/commit",
            json=self.metadata("另一个名字"),
        )
        self.assertEqual(mismatch.status_code, 409)
        self.assertEqual(
            self.db.execute("SELECT name, current_version FROM resources WHERE id = ?", (resource_id,)).fetchone()["current_version"],
            1,
        )

        timestamp = now_iso()
        self.db.execute(
            """
            INSERT INTO resource_versions (
                resource_id, version_no, ppt_path, font_names, missing_fonts,
                common_remark_html, change_note, created_by, created_at
            ) VALUES (?, 2, ?, '[]', '[]', '', 'manual v2', ?, ?)
            """,
            (resource_id, session["split_paths"][0], int(self.owner["id"]), timestamp),
        )
        self.db.execute("UPDATE resources SET current_version = 2 WHERE id = ?", (resource_id,))
        self.db.commit()
        stale = self.client.post(
            f"/api/resources/{resource_id}/title-sync/{session_id}/commit",
            json=self.metadata("新标题"),
        )
        self.assertEqual(stale.status_code, 409)
        self.assertEqual(
            self.db.execute("SELECT name FROM resources WHERE id = ?", (resource_id,)).fetchone()["name"],
            "旧标题",
        )
        with self.assertRaises(HTTPException) as guarded:
            _commit_resource_iteration_sync(
                session_id,
                resource_id,
                {"change_note": "x"},
                self.owner,
                self.db,
                session,
            )
        self.assertEqual(guarded.exception.status_code, 400)

    def test_commit_rolls_back_metadata_when_preview_integrity_fails(self):
        resource_id = self.insert_resource()
        timestamp = now_iso()
        self.db.execute(
            "INSERT INTO resource_fingerprints (resource_id, version_no, dhash, hash_version, updated_at) VALUES (?, 1, 'abc', 1, ?)",
            (resource_id, timestamp),
        )
        self.db.commit()
        session_id, session = self.make_ready_session(resource_id, "新标题")
        session["preview_hashes"] = ["0" * 64]
        (_resource_import_root() / session_id / "session.json").write_text(json.dumps(session), encoding="utf-8")
        payload = self.metadata("新标题")
        payload["subject"] = "不应写入的新主体"
        response = self.client.post(
            f"/api/resources/{resource_id}/title-sync/{session_id}/commit",
            json=payload,
        )
        self.assertIn(response.status_code, (400, 409), response.text)
        resource = self.db.execute("SELECT * FROM resources WHERE id = ?", (resource_id,)).fetchone()
        self.assertEqual(resource["name"], "旧标题")
        self.assertEqual(resource["subject"], "产品")
        self.assertEqual(resource["current_version"], 1)
        self.assertEqual(
            self.db.execute("SELECT COUNT(*) FROM resource_versions WHERE resource_id = ?", (resource_id,)).fetchone()[0],
            1,
        )
        self.assertIsNotNone(
            self.db.execute("SELECT 1 FROM resource_fingerprints WHERE resource_id = ?", (resource_id,)).fetchone()
        )

    def test_commit_requires_management_permission(self):
        resource_id = self.insert_resource()
        session_id, session = self.make_ready_session(resource_id, "新标题")
        self.current_user = self.other
        response = self.client.post(
            f"/api/resources/{resource_id}/title-sync/{session_id}/commit",
            json=self.metadata("新标题"),
        )
        self.assertEqual(response.status_code, 404)
        from app.schemas.resources import MetadataPayload

        with self.assertRaises(HTTPException) as forbidden:
            commit_title_sync_sync(
                session_id,
                resource_id,
                MetadataPayload(**self.metadata("新标题")),
                self.other,
                self.db,
                session,
            )
        self.assertEqual(forbidden.exception.status_code, 403)
        self.assertEqual(
            self.db.execute("SELECT name, current_version FROM resources WHERE id = ?", (resource_id,)).fetchone()["current_version"],
            1,
        )

    def test_commit_rejects_preview_after_in_place_overwrite(self):
        resource_id = self.insert_resource()
        session_id, _ = self.make_ready_session(resource_id, "新标题")
        overwritten_ppt = self.make_pptx("overwritten-title.pptx", "被覆盖的新内容")
        overwritten_png = overwritten_ppt.with_suffix(".png")
        Image.new("RGB", (320, 180), "blue").save(overwritten_png)
        # Mirrors the batch-import overwrite path: same version row/id/number,
        # but different stored files.
        self.db.execute(
            "UPDATE resource_versions SET ppt_path = ?, png_path = ? "
            "WHERE resource_id = ? AND version_no = 1",
            (str(overwritten_ppt), str(overwritten_png), resource_id),
        )
        self.db.commit()

        response = self.client.post(
            f"/api/resources/{resource_id}/title-sync/{session_id}/commit",
            json=self.metadata("新标题"),
        )

        self.assertEqual(response.status_code, 409, response.text)
        self.assertIn("内容已更新", response.json()["detail"])
        resource = self.db.execute(
            "SELECT name, current_version FROM resources WHERE id = ?", (resource_id,)
        ).fetchone()
        self.assertEqual(resource["name"], "旧标题")
        self.assertEqual(resource["current_version"], 1)
        self.assertEqual(
            self.db.execute(
                "SELECT COUNT(*) FROM resource_versions WHERE resource_id = ?", (resource_id,)
            ).fetchone()[0],
            1,
        )

    def test_commit_uploads_outside_write_transaction(self):
        resource_id = self.insert_resource()
        session_id, _ = self.make_ready_session(resource_id, "新标题")
        original_persist = resource_import_commit.persist_asset
        transaction_states: list[bool] = []

        def observed_persist(source, category):
            transaction_states.append(self.db.in_transaction)
            return original_persist(source, category)

        with patch.object(resource_import_commit, "persist_asset", side_effect=observed_persist):
            response = self.client.post(
                f"/api/resources/{resource_id}/title-sync/{session_id}/commit",
                json=self.metadata("新标题"),
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(transaction_states, [False, False])
        self.assertFalse(self.db.in_transaction)

    def test_commit_cleans_uploaded_assets_when_base_changes_during_upload(self):
        resource_id = self.insert_resource()
        session_id, _ = self.make_ready_session(resource_id, "新标题")
        resources_before = set(settings.resources_dir.iterdir())
        original_persist = resource_import_commit.persist_asset
        calls = 0

        def racing_persist(source, category):
            nonlocal calls
            ref = original_persist(source, category)
            calls += 1
            if calls == 2:
                # Simulate an overwrite landing after preflight but before the
                # short write transaction acquires the writer lock.
                self.db.execute(
                    "UPDATE resource_versions SET ppt_path = ppt_path || '-raced' "
                    "WHERE resource_id = ? AND version_no = 1",
                    (resource_id,),
                )
                self.db.commit()
            return ref

        with patch.object(resource_import_commit, "persist_asset", side_effect=racing_persist):
            response = self.client.post(
                f"/api/resources/{resource_id}/title-sync/{session_id}/commit",
                json=self.metadata("新标题"),
            )

        self.assertEqual(response.status_code, 409, response.text)
        self.assertEqual(calls, 2)
        self.assertEqual(set(settings.resources_dir.iterdir()), resources_before)
        resource = self.db.execute(
            "SELECT name, current_version FROM resources WHERE id = ?", (resource_id,)
        ).fetchone()
        self.assertEqual(resource["name"], "旧标题")
        self.assertEqual(resource["current_version"], 1)


if __name__ == "__main__":
    unittest.main()
