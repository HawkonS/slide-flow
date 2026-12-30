from __future__ import annotations

from datetime import date, datetime
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.config import settings
from app.core.permissions import _auth_db_dep, require_user
from app.db import init_db, now_iso
from app.routers import year_in_review as year_in_review_router
from app.routers.dependencies import db_read_dep
from app.services.year_in_review import WORD_POOLS, _stable_index, build_year_in_review


AS_OF = datetime(2026, 12, 29, 20, 30)
REPORT_YEAR = 2026


class YearInReviewTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="year-in-review-")
        root = Path(self.temporary.name)
        paths = {
            "root_dir": root,
            "data_dir": root / "data",
            "db_dir": root / "data" / "db",
            "assets_dir": root / "data" / "assets",
            "resources_dir": root / "data" / "assets" / "resources",
            "templates_dir": root / "data" / "assets" / "templates",
            "fonts_dir": root / "data" / "assets" / "fonts",
            "thumbs_dir": root / "data" / "assets" / "thumbs",
            "downloads_dir": root / "data" / "assets" / "downloads",
            "log_dir": root / "data" / "logs",
            "db_path": root / "data" / "db" / "slide_flow.db",
        }
        self.patchers = [patch.object(settings, name, value) for name, value in paths.items()]
        self.patchers.append(patch.object(settings, "storage_backend", "local"))
        for patcher in self.patchers:
            patcher.start()

        init_db()
        self.db = sqlite3.connect(settings.db_path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA foreign_keys = ON")
        self.user_id = self._insert_user("回顾用户", "review-user", "2024-01-02T09:00:00")
        self.other_id = self._insert_user("其他用户", "other-user", "2025-02-03T09:00:00")
        self.db.commit()

    def tearDown(self):
        self.db.close()
        for patcher in reversed(self.patchers):
            patcher.stop()
        self.temporary.cleanup()

    def _insert_user(self, name: str, username: str, created_at: str) -> int:
        return int(
            self.db.execute(
                """INSERT INTO users (name, username, username_key, password_hash, role, created_at, updated_at)
                   VALUES (?, ?, ?, 'unused', 'user', ?, ?)""",
                (name, username, username, created_at, created_at),
            ).lastrowid
        )

    def _add_resource(
        self,
        name: str,
        creator_id: int,
        *,
        subject: str = "",
        versions: list[tuple[str, str, str | None]] | None = None,
        deleted_at: str | None = None,
    ) -> int:
        versions = versions or [(self.other_id, "2026-01-01T09:00:00", None)]
        created_at = versions[0][1]
        resource_id = int(
            self.db.execute(
                """INSERT INTO resources
                   (name, owner_id, subject, visibility_scope, management_scope, secrecy_level,
                    current_version, created_at, updated_at, deleted_at)
                   VALUES (?, ?, ?, 'public', 'public', '内部', ?, ?, ?, ?)""",
                (name, creator_id, subject, len(versions), created_at, created_at, deleted_at),
            ).lastrowid
        )
        for version_no, (created_by, timestamp, version_deleted_at) in enumerate(versions, start=1):
            self.db.execute(
                """INSERT INTO resource_versions
                   (resource_id, version_no, ppt_path, created_by, created_at, deleted_at)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                (resource_id, version_no, f"/tmp/{resource_id}-{version_no}.pptx", created_by, timestamp, version_deleted_at),
            )
        return resource_id

    def _add_show(
        self,
        owner_id: int,
        *,
        series_id: str,
        version_no: int,
        created_at: str,
        name: str = "放映",
    ) -> int:
        return int(
            self.db.execute(
                """INSERT INTO shows
                   (name, owner_id, visibility_scope, management_scope, secrecy_level,
                    created_at, updated_at, series_id, version_no)
                   VALUES (?, ?, 'public', 'public', '内部', ?, ?, ?, ?)""",
                (name, owner_id, created_at, created_at, series_id, version_no),
            ).lastrowid
        )

    def _add_page(self, show_id: int, resource_id: int, *, hidden: bool = False, version_no: int = 1) -> None:
        self.db.execute(
            """INSERT INTO show_resources (show_id, resource_id, version_no, is_hidden)
               VALUES (?, ?, ?, ?)""",
            (show_id, resource_id, version_no, 1 if hidden else 0),
        )

    def _add_task(
        self,
        *,
        owner_id: int,
        status: str,
        completed_at: str | None,
        params: str,
        task_type: str = "download",
    ) -> None:
        self.db.execute(
            """INSERT INTO tasks
               (task_type, status, owner_id, params, completed_at, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (
                task_type,
                status,
                owner_id,
                params,
                completed_at,
                completed_at or "2026-01-01T09:00:00",
                completed_at or "2026-01-01T09:00:00",
            ),
        )

    def _add_login(self, user_id: int, occurred_at: str) -> None:
        self.db.execute(
            "INSERT INTO user_login_events (user_id, occurred_at, method) VALUES (?, ?, 'password')",
            (user_id, occurred_at),
        )

    def _report(self, user_id: int | None = None) -> dict:
        return build_year_in_review(
            self.db,
            user_id=self.user_id if user_id is None else user_id,
            user_name="回顾用户",
            year=REPORT_YEAR,
            now=AS_OF,
        )

    def _seed_full_report(self) -> None:
        uid, other = self.user_id, self.other_id
        page_a = self._add_resource(
            "被采用的产品页",
            uid,
            subject="产品",
            versions=[
                (uid, "2026-01-10T09:00:00", None),
                (uid, "2026-02-01T10:00:00", None),
                (uid, "2026-03-01T11:00:00", None),
            ],
        )
        page_b = self._add_resource(
            "产品页 B",
            uid,
            subject="产品",
            versions=[(uid, "2026-04-01T12:00:00", None)],
        )
        page_c = self._add_resource(
            "运营页 C",
            uid,
            subject="运营",
            versions=[(uid, "2026-05-01T13:00:00", None)],
        )
        other_page = self._add_resource(
            "其他人的页",
            other,
            subject="用户",
            versions=[(other, "2026-06-01T14:00:00", None)],
        )
        self._add_resource(
            "已删除的页",
            uid,
            subject="产品",
            versions=[(uid, "2026-06-02T14:00:00", None)],
            deleted_at="2026-06-03T09:00:00",
        )

        old_show = self._add_show(
            other,
            series_id="series-one",
            version_no=1,
            created_at="2026-02-10T09:00:00",
            name="共享放映",
        )
        latest_show = self._add_show(
            other,
            series_id="series-one",
            version_no=2,
            created_at="2026-03-15T09:00:00",
            name="共享放映",
        )
        self._add_page(old_show, page_c)
        self._add_page(latest_show, page_a)
        self._add_page(latest_show, other_page)

        own_show = self._add_show(
            uid,
            series_id="own-series",
            version_no=1,
            created_at="2026-04-15T09:00:00",
            name="我的放映",
        )
        self._add_page(own_show, page_a)
        self._add_page(own_show, other_page)
        self._add_page(own_show, page_b, hidden=True)

        legacy_show = self._add_show(
            other,
            series_id="",
            version_no=1,
            created_at="2026-04-20T09:00:00",
            name="没有系列号的老放映",
        )
        self._add_page(legacy_show, page_b)

        hidden_old = self._add_show(
            other,
            series_id="hidden-series",
            version_no=1,
            created_at="2026-05-05T09:00:00",
        )
        hidden_latest = self._add_show(
            other,
            series_id="hidden-series",
            version_no=2,
            created_at="2026-05-10T09:00:00",
        )
        self._add_page(hidden_old, page_a)
        self._add_page(hidden_latest, page_a, hidden=True)

        self._add_task(
            owner_id=uid,
            status="completed",
            completed_at="2026-07-01T09:30:00",
            params='{"show_id": 101, "download_type": "pptx"}',
        )
        self._add_task(
            owner_id=uid,
            status="completed",
            completed_at="2026-07-02T10:30:00",
            params='{"show_id": 102, "download_type": "pdf"}',
        )
        self._add_task(
            owner_id=uid,
            status="completed",
            completed_at="2026-08-01T11:30:00",
            params='{"show_id": 101, "download_type": "pdf"}',
        )
        self._add_task(
            owner_id=uid,
            status="completed",
            completed_at="2026-08-02T11:30:00",
            params='{"show_id": 102, "download_type": "pptx", "embed_fonts": true}',
        )
        self._add_task(
            owner_id=uid,
            status="failed",
            completed_at=None,
            params='{"show_id": 103, "download_type": "zip"}',
        )
        self._add_task(
            owner_id=other,
            status="completed",
            completed_at="2026-09-02T09:00:00",
            params='{"show_id": 103, "download_type": "zip"}',
        )
        self._add_task(
            owner_id=uid,
            status="completed",
            completed_at="2026-12-30T09:00:00",
            params='{"show_id": 103, "download_type": "zip"}',
        )
        for timestamp in (
            "2026-11-15T08:30:00",
            "2026-11-15T08:40:00",
            "2026-11-21T21:10:00",
            "2026-12-05T09:00:00",
        ):
            self._add_login(uid, timestamp)
        self._add_login(other, "2026-11-16T09:00:00")
        self.db.commit()

    def test_empty_report_uses_real_zeroes_and_a_valid_fallback(self):
        report = self._report()

        self.assertEqual(report["user"], {"name": "回顾用户"})
        self.assertEqual(report["creation"]["pages"]["value"], 0)
        self.assertEqual(report["creation"]["pages"]["status"], "ok")
        self.assertEqual(report["echo"]["adopted_series"]["value"], 0)
        self.assertEqual(report["presence"]["active_days"]["value"], 0)
        self.assertIsNone(report["presence"]["weekend"]["percent"])
        self.assertIsNone(report["account"]["first_record_on"])
        self.assertEqual(report["copy"]["category"], "new")
        self.assertIn(report["copy"]["word"], WORD_POOLS["new"])
        self.assertGreaterEqual(len(report["copy"]["sentences"]), 3)
        for sentence in report["copy"]["sentences"]:
            self.assertTrue(sentence)
            self.assertNotIn("None", sentence)
        snapshot = next(item for item in report["memory"] if item["key"] == "adoption")
        self.assertEqual(snapshot["mode"], "snapshot")
        self.assertIsNone(snapshot["since"])

    def test_contribution_echo_exports_and_activity_use_current_evidence(self):
        self._seed_full_report()
        report = self._report()

        creation = report["creation"]
        self.assertEqual(creation["pages"]["value"], 3)
        self.assertEqual(creation["versions"]["value"], 5)
        self.assertEqual(creation["iterations"]["value"], 2)
        self.assertEqual(creation["shows"]["value"], 1)
        self.assertEqual(creation["top_subjects"]["items"], [{"label": "产品", "count": 2}])
        self.assertEqual(creation["top_subjects"]["tied_count"], 1)

        echo = report["echo"]
        self.assertEqual(echo["adopted_series"]["value"], 3)
        self.assertEqual(echo["adopted_by_others"]["value"], 2)
        self.assertEqual(echo["other_creators"]["value"], 1)
        self.assertEqual(
            echo["top_pages"]["items"],
            [{"name": "被采用的产品页", "count": 2}],
        )
        self.assertEqual(echo["adopted_series"]["window"]["mode"], "snapshot")

        exports = report["exports"]
        self.assertEqual(exports["completed"]["value"], 4)
        self.assertEqual(exports["distinct_shows"]["value"], 2)
        self.assertEqual(
            exports["formats"]["items"],
            [
                {"label": "PDF", "count": 2},
                {"label": "PPT", "count": 1},
                {"label": "PPT（内嵌字体）", "count": 1},
            ],
        )

        presence = report["presence"]
        self.assertEqual(presence["active_days"]["value"], 13)
        self.assertEqual(presence["active_months"]["value"], 9)
        self.assertEqual(presence["login_count"]["value"], 4)
        self.assertEqual(presence["weekend"], {"days": 8, "total_days": 13, "percent": 61.5})
        self.assertEqual(
            [item["label"] for item in presence["peak_months"]["items"]],
            ["2026年4月", "2026年7月", "2026年8月", "2026年11月"],
        )
        self.assertEqual(presence["peak_months"]["tied_count"], 4)
        self.assertEqual(presence["first_day"], "2026-01-10")
        self.assertEqual(presence["last_day"], "2026-12-05")

        account = report["account"]
        expected_days = (AS_OF.date() - date(2024, 1, 2)).days + 1
        self.assertEqual(account["days"], expected_days)
        self.assertEqual(account["created_on"], "2024-01-02")
        self.assertEqual(account["first_record_on"], "2026-01-10")
        self.assertEqual(
            [item["date"] for item in report["milestones"]],
            ["2026-01-10", "2026-04-15", "2026-07-01"],
        )

        memory = {item["key"]: item for item in report["memory"]}
        self.assertEqual(memory["material"]["since"], "2026-01-10")
        self.assertEqual(memory["shows"]["since"], "2026-02-10")
        self.assertEqual(memory["exports"]["since"], "2026-07-01")
        self.assertEqual(memory["logins"]["since"], "2026-11-15")
        self.assertEqual(memory["adoption"]["mode"], "snapshot")

        self.assertEqual(report["copy"]["category"], "echo")
        self.assertIn(report["copy"]["word"], WORD_POOLS["echo"])
        self.assertGreaterEqual(len(set(report["copy"]["sentences"])), 3)
        self.assertEqual(report["copy"], self._report()["copy"])

    def test_activity_counts_deduplicate_day_and_hour_and_keep_weekend_share(self):
        for timestamp in (
            "2026-03-02T09:10:00",
            "2026-03-02T09:50:00",
            "2026-03-02T10:05:00",
            "2026-03-02T20:00:00",
            "2026-03-07T09:05:00",
            "2026-03-07T10:00:00",
            "2026-03-08T23:30:00",
        ):
            self._add_login(self.user_id, timestamp)
        self.db.commit()

        presence = self._report()["presence"]
        self.assertEqual(presence["active_days"]["value"], 3)
        self.assertEqual(presence["login_count"]["value"], 7)
        self.assertEqual(presence["active_months"]["value"], 1)
        self.assertEqual(presence["weekend"], {"days": 2, "total_days": 3, "percent": 66.7})
        hours = {item["hour"]: item["count"] for item in presence["hours"]}
        self.assertEqual(hours[9], 2)
        self.assertEqual(hours[10], 2)
        self.assertEqual(hours[20], 1)
        self.assertEqual(hours[23], 1)
        self.assertEqual(
            [(item["label"], item["count"]) for item in presence["top_bands"]["items"]],
            [("08:00–09:59", 2), ("10:00–11:59", 2)],
        )
        self.assertEqual(presence["top_bands"]["tied_count"], 2)
        self.assertEqual(presence["peak_months"]["items"], [{"label": "2026年3月", "month": "2026-03", "count": 3}])
        self.assertEqual(
            [item["label"] for item in presence["peak_weekdays"]],
            ["周一", "周六", "周日"],
        )
        self.assertEqual(presence["first_day"], "2026-03-02")
        self.assertEqual(presence["last_day"], "2026-03-08")

        copy = self._report()["copy"]
        self.assertEqual(copy["category"], "presence")
        self.assertTrue(any("08:00–09:59" in sentence for sentence in copy["sentences"]))

    def test_report_year_filters_creation_exports_and_presence(self):
        page = self._add_resource(
            "跨年迭代的页面",
            self.user_id,
            subject="回顾",
            versions=[
                (self.user_id, "2025-01-10T09:00:00", None),
                (self.user_id, "2026-02-01T09:00:00", None),
            ],
        )
        self._add_show(
            self.user_id,
            series_id="cross-year-series",
            version_no=1,
            created_at="2025-04-15T09:00:00",
        )
        self._add_show(
            self.user_id,
            series_id="cross-year-series",
            version_no=2,
            created_at="2026-03-01T09:00:00",
        )
        self._add_task(
            owner_id=self.user_id,
            status="completed",
            completed_at="2025-07-01T09:00:00",
            params='{"show_id": 101, "download_type": "pdf"}',
        )
        self._add_task(
            owner_id=self.user_id,
            status="completed",
            completed_at="2026-04-01T09:00:00",
            params='{"show_id": 102, "download_type": "pptx"}',
        )
        self._add_login(self.user_id, "2025-11-15T09:00:00")
        self._add_login(self.user_id, "2026-05-01T09:00:00")
        self._add_resource(
            "截至时刻之后的页面",
            self.user_id,
            versions=[(self.user_id, "2026-12-30T09:00:00", None)],
        )
        self._add_task(
            owner_id=self.user_id,
            status="completed",
            completed_at="2026-12-30T09:00:00",
            params='{"show_id": 103, "download_type": "zip"}',
        )
        self._add_login(self.user_id, "2026-12-30T09:00:00")
        self.db.commit()

        def report(year: int) -> dict:
            return build_year_in_review(
                self.db,
                user_id=self.user_id,
                user_name="回顾用户",
                year=year,
                now=AS_OF,
            )

        prior = report(2025)
        self.assertEqual(prior["creation"]["pages"]["value"], 1)
        self.assertEqual(prior["creation"]["versions"]["value"], 1)
        self.assertEqual(prior["creation"]["iterations"]["value"], 0)
        self.assertEqual(prior["creation"]["shows"]["value"], 1)
        self.assertEqual(prior["exports"]["completed"]["value"], 1)
        self.assertEqual(prior["presence"]["active_days"]["value"], 4)
        self.assertEqual(prior["presence"]["login_count"]["value"], 1)
        self.assertEqual(prior["presence"]["active_days"]["window"]["from"], "2025-01-01")
        self.assertEqual(prior["presence"]["active_days"]["window"]["to"], "2025-12-31")

        current = report(2026)
        self.assertEqual(current["creation"]["pages"]["value"], 0)
        self.assertEqual(current["creation"]["versions"]["value"], 1)
        self.assertEqual(current["creation"]["iterations"]["value"], 1)
        self.assertEqual(current["creation"]["top_subjects"]["items"], [])
        self.assertEqual(current["creation"]["shows"]["value"], 1)
        self.assertEqual(current["exports"]["completed"]["value"], 1)
        self.assertEqual(current["presence"]["active_days"]["value"], 4)
        self.assertEqual(current["presence"]["login_count"]["value"], 1)
        self.assertEqual(current["presence"]["active_days"]["window"]["to"], "2026-12-29")
        self.assertNotEqual(current["creation"]["pages"]["value"], prior["creation"]["pages"]["value"])

    def test_word_library_is_varied_while_a_user_keeps_the_same_word(self):
        words = [word for pool in WORD_POOLS.values() for word in pool]
        self.assertGreaterEqual(len(words), 24)
        self.assertEqual(len(words), len(set(words)))
        self.assertTrue(all(len(pool) >= 4 for pool in WORD_POOLS.values()))

        # Same facts and same person must not reshuffle on refresh.
        first = self._report()["copy"]
        second = self._report()["copy"]
        self.assertEqual(first, second)

        # The seed picks tonal variants; more than one must be reachable.
        chosen = {
            WORD_POOLS["echo"][_stable_index(candidate, REPORT_YEAR, "word", len(WORD_POOLS["echo"]))]
            for candidate in range(1, 40)
        }
        self.assertGreater(len(chosen), 1)

    def test_api_is_personal_uncached_and_not_open_to_anonymous_callers(self):
        self._seed_full_report()
        app = FastAPI()
        app.include_router(year_in_review_router.router, prefix="/api")

        def override_user():
            return self.db.execute("SELECT * FROM users WHERE id = ?", (self.user_id,)).fetchone()

        def override_db():
            yield self.db

        app.dependency_overrides[require_user] = override_user
        app.dependency_overrides[db_read_dep] = override_db
        with TestClient(app) as client:
            response = client.get(
                f"/api/me/year-in-review/{REPORT_YEAR}",
                params={"user_id": self.other_id},
            )
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()["user"]["name"], "回顾用户")
            self.assertEqual(response.headers["cache-control"], "private, no-store")
            self.assertEqual(client.get("/api/me/year-in-review/1999").status_code, 400)
            self.assertEqual(client.get("/api/me/year-in-review/2100").status_code, 400)

        anonymous = FastAPI()
        anonymous.include_router(year_in_review_router.router, prefix="/api")
        anonymous.dependency_overrides[_auth_db_dep] = override_db
        anonymous.dependency_overrides[db_read_dep] = override_db
        with TestClient(anonymous) as client:
            self.assertEqual(
                client.get(f"/api/me/year-in-review/{REPORT_YEAR}").status_code,
                401,
            )


if __name__ == "__main__":
    unittest.main()
