"""Show-series merge: append another show's latest pages and absorb it."""

from __future__ import annotations

import hashlib
import unittest
from datetime import datetime, timedelta

from app.db import now_iso
from app.routers.dependencies import db_dep
from app.routers.shows import catalog, versions
from tests import test_resource_share_management as share_fixtures


class ShowMergeTests(unittest.TestCase):
    insert_user = share_fixtures.ResourceShareManagementTests.insert_user
    insert_resource = share_fixtures.ResourceShareManagementTests.insert_resource
    tearDown = share_fixtures.ResourceShareManagementTests.tearDown

    def setUp(self):
        share_fixtures.ResourceShareManagementTests.setUp(self)
        self.client.app.include_router(catalog.router)
        self.client.app.include_router(versions.router)

        def transactional_db():
            try:
                yield self.db
            finally:
                if self.db.in_transaction:
                    self.db.rollback()

        self.client.app.dependency_overrides[db_dep] = transactional_db
        self.r1, _ = self.insert_resource(owner=self.alice, name="目标页 1")
        self.r2, _ = self.insert_resource(owner=self.alice, name="目标页 2")
        self.r3, _ = self.insert_resource(owner=self.alice, name="来源页 1")
        self.r4, _ = self.insert_resource(owner=self.alice, name="来源页 2")

    def insert_show(
        self,
        owner,
        resource_ids,
        *,
        name="放映",
        series_id="",
        version_no=1,
        visibility_scope="public",
        management_scope="private",
        is_standard=0,
        page_versions=None,
        page_hidden=None,
    ):
        ts = now_iso()
        show_id = int(self.db.execute(
            """INSERT INTO shows (name, owner_id, subject, tags, status, visibility_scope,
               management_scope, is_standard, series_id, version_no, change_note,
               updated_by, created_at, updated_at)
               VALUES (?, ?, '主体', '', 'active', ?, ?, ?, ?, ?, '', ?, ?, ?)""",
            (name, int(owner["id"]), visibility_scope, management_scope, is_standard,
             series_id, version_no, int(owner["id"]), ts, ts),
        ).lastrowid)
        versions_map = page_versions or {}
        hidden = page_hidden or {}
        self.db.executemany(
            "INSERT INTO show_resources (show_id, resource_id, version_no, sort_order, is_hidden) VALUES (?, ?, ?, ?, ?)",
            [(show_id, rid, versions_map.get(rid, 1), index, 1 if hidden.get(rid) else 0)
             for index, rid in enumerate(resource_ids)],
        )
        self.db.commit()
        return show_id

    def add_resource_version(self, resource_id, version_no, *, owner=None, png="v2.png"):
        ts = now_iso()
        self.db.execute(
            """INSERT INTO resource_versions (resource_id, version_no, ppt_path, png_path,
               change_note, common_remark_html, created_by, created_at)
               VALUES (?, ?, 'v2.pptx', ?, '', '', ?, ?)""",
            (resource_id, version_no, png, int((owner or self.alice)["id"]), ts),
        )
        self.db.execute(
            "UPDATE resources SET current_version = MAX(current_version, ?) WHERE id = ?",
            (version_no, resource_id),
        )
        self.db.commit()

    def add_share(self, show_id, resource_id, *, version_no=1, active=True, suffix="a"):
        version_id = int(self.db.execute(
            "SELECT id FROM resource_versions WHERE resource_id = ? AND version_no = ?",
            (resource_id, version_no),
        ).fetchone()[0])
        token = f"token-{show_id}-{resource_id}-{version_no}-{suffix}"
        expires_at = (
            (datetime.utcnow() + timedelta(days=7)).isoformat(timespec="seconds") + "Z"
            if active else
            (datetime.utcnow() - timedelta(days=1)).isoformat(timespec="seconds") + "Z"
        )
        share_id = int(self.db.execute(
            """INSERT INTO show_share_tokens (show_id, token_hash, token_ciphertext,
               created_by, expires_at, created_at) VALUES (?, ?, NULL, ?, ?, ?)""",
            (show_id, hashlib.sha256(token.encode()).hexdigest(), int(self.alice["id"]), expires_at, now_iso()),
        ).lastrowid)
        self.db.execute(
            "INSERT INTO show_share_pages (share_id, version_id, sort_order) VALUES (?, ?, 0)",
            (share_id, version_id),
        )
        self.db.commit()
        return share_id

    def add_remark(self, show_id, resource_id, user, html):
        self.db.execute(
            "INSERT INTO show_remarks (show_id, resource_id, user_id, content_html, updated_at) VALUES (?, ?, ?, ?, ?)",
            (show_id, resource_id, int(user["id"]), html, now_iso()),
        )
        self.db.commit()

    def merge(self, target_id, source_id, **payload):
        body = {"source_show_id": source_id, "confirm_source_deletion": True, **payload}
        return self.client.post(f"/api/shows/{target_id}/merge", json=body)

    def test_merge_appends_source_pages_and_absorbs_the_source_series(self):
        target = self.insert_show(
            self.alice, [self.r1, self.r2], name="目标放映", series_id="target-series",
            visibility_scope="partial", management_scope="partial",
        )
        self.db.execute("INSERT INTO show_visibility (show_id, user_id) VALUES (?, ?)", (target, self.bob["id"]))
        self.db.execute("INSERT INTO show_management (show_id, user_id) VALUES (?, ?)", (target, self.bob["id"]))
        source = self.insert_show(
            self.alice, [self.r3, self.r4], name="来源放映", series_id="source-series",
            is_standard=1, page_versions={self.r4: 2}, page_hidden={self.r3: True},
        )
        self.add_resource_version(self.r4, 2)
        self.db.execute("UPDATE show_resources SET version_no = 2 WHERE show_id = ? AND resource_id = ?",
                        (source, self.r4))
        self.db.execute("UPDATE show_resources SET is_hidden = 1 WHERE show_id = ? AND resource_id = ?",
                        (source, self.r3))
        self.db.commit()
        self.add_remark(source, self.r3, self.alice, "<p>来源 r3</p>")
        self.add_remark(source, self.r4, self.bob, "<p>来源 r4</p>")
        self.add_remark(target, self.r1, self.alice, "<p>旧目标备注</p>")
        self.add_share(source, self.r3, suffix="source")
        self.add_share(target, self.r1, suffix="target")
        self.db.execute(
            "INSERT INTO user_pinned_shows (user_id, show_id, pinned_at) VALUES (?, ?, ?)",
            (int(self.alice["id"]), source, now_iso()),
        )
        self.db.commit()

        response = self.merge(target, source)
        self.assertEqual(response.status_code, 200, response.text)
        payload = response.json()
        new_show = payload["show"]
        self.assertEqual(new_show["series_id"], "target-series")
        self.assertEqual(new_show["version_no"], 2)
        self.assertEqual(new_show["name"], "目标放映")
        self.assertEqual(new_show["owner_id"], self.alice["id"])
        self.assertFalse(new_show["is_standard"])
        self.assertEqual([page["id"] for page in new_show["resources"]], [self.r3, self.r4])
        self.assertEqual([page["version_no"] for page in new_show["resources"]], [1, 2])
        self.assertEqual([page["hidden"] for page in new_show["resources"]], [True, False])
        self.assertEqual(payload["merge"]["source_version_count"], 1)
        self.assertEqual(payload["merge"]["source_page_count"], 2)
        self.assertEqual(payload["merge"]["source_share_count"], 1)
        self.assertEqual(payload["merge"]["source_active_share_count"], 1)
        self.assertTrue(payload["merge"]["source_was_standard"])
        self.assertEqual(payload["merge"]["pins_transferred"], 1)

        # Target series is preserved; old target pages and their remarks remain.
        old_target_page = self.db.execute(
            "SELECT version_no, sort_order FROM show_resources WHERE show_id = ? AND resource_id = ?",
            (target, self.r1),
        ).fetchone()
        self.assertEqual((old_target_page["version_no"], old_target_page["sort_order"]), (1, 0))
        old_remark = self.db.execute(
            "SELECT content_html FROM show_remarks WHERE show_id = ? AND resource_id = ? AND user_id = ?",
            (target, self.r1, self.alice["id"]),
        ).fetchone()
        self.assertEqual(old_remark["content_html"], "<p>旧目标备注</p>")

        # Permission grants are copied from the target, not the source.
        self.assertEqual(
            [int(row["user_id"]) for row in self.db.execute(
                "SELECT user_id FROM show_visibility WHERE show_id = ?", (new_show["id"],)
            )],
            [self.bob["id"]],
        )
        self.assertEqual(
            [int(row["user_id"]) for row in self.db.execute(
                "SELECT user_id FROM show_management WHERE show_id = ?", (new_show["id"],)
            )],
            [self.bob["id"]],
        )

        # Source pages and their show remarks moved to the target version.
        new_remarks = {
            (int(row["resource_id"]), int(row["user_id"])): row["content_html"]
            for row in self.db.execute("SELECT * FROM show_remarks WHERE show_id = ?", (new_show["id"],))
        }
        self.assertEqual(new_remarks[(self.r3, self.alice["id"])], "<p>来源 r3</p>")
        self.assertEqual(new_remarks[(self.r4, self.bob["id"])], "<p>来源 r4</p>")
        self.assertNotIn((self.r1, self.alice["id"]), new_remarks)

        # Source series and share links are gone; target's old share link remains.
        self.assertIsNone(self.db.execute("SELECT 1 FROM shows WHERE series_id = 'source-series'").fetchone())
        self.assertIsNone(self.db.execute("SELECT 1 FROM shows WHERE id = ?", (source,)).fetchone())
        self.assertEqual(
            self.db.execute("SELECT COUNT(*) FROM show_share_tokens WHERE show_id = ?", (source,)).fetchone()[0],
            0,
        )
        self.assertEqual(
            self.db.execute("SELECT COUNT(*) FROM show_share_tokens WHERE show_id = ?", (target,)).fetchone()[0],
            1,
        )
        pinned = self.db.execute(
            "SELECT show_id FROM user_pinned_shows WHERE user_id = ?", (int(self.alice["id"]),)
        ).fetchall()
        self.assertEqual([int(row["show_id"]) for row in pinned], [new_show["id"]])

        self.assertEqual(self.client.get(f"/api/shows/{source}").status_code, 404)

    def test_merge_uses_source_latest_version_when_an_old_version_is_named(self):
        target = self.insert_show(self.alice, [self.r1], series_id="target-latest")
        source_v1 = self.insert_show(self.alice, [self.r3], series_id="source-latest", version_no=1, name="来源 v1")
        source_v2 = self.insert_show(
            self.alice, [self.r4], series_id="source-latest", version_no=2, name="来源 v2",
        )
        response = self.merge(target, source_v1)
        self.assertEqual(response.status_code, 200, response.text)
        payload = response.json()
        self.assertEqual(payload["merge"]["source_show_id"], source_v2)
        self.assertEqual(payload["merge"]["source_version_no"], 2)
        self.assertEqual(payload["merge"]["source_version_count"], 2)
        self.assertEqual([page["id"] for page in payload["show"]["resources"]], [self.r4])
        self.assertEqual(
            self.db.execute("SELECT COUNT(*) FROM shows WHERE series_id = 'source-latest'").fetchone()[0],
            0,
        )

    def test_merge_requires_target_to_be_the_latest_version(self):
        target_v1 = self.insert_show(self.alice, [self.r1], series_id="old-target", version_no=1)
        target_v2 = self.insert_show(self.alice, [self.r2], series_id="old-target", version_no=2)
        source = self.insert_show(self.alice, [self.r3], series_id="source-for-old-target")
        response = self.merge(target_v1, source)
        self.assertEqual(response.status_code, 409, response.text)
        self.assertEqual(
            self.db.execute("SELECT COUNT(*) FROM shows WHERE series_id = 'old-target'").fetchone()[0],
            2,
        )
        self.assertIsNotNone(self.db.execute("SELECT 1 FROM shows WHERE id = ?", (target_v2,)).fetchone())
        self.assertIsNotNone(self.db.execute("SELECT 1 FROM shows WHERE id = ?", (source,)).fetchone())

    def test_merge_guards_confirmation_permissions_and_series(self):
        target = self.insert_show(self.alice, [self.r1], series_id="guard-target")
        source = self.insert_show(self.alice, [self.r3], series_id="guard-source")
        denied = self.client.post(
            f"/api/shows/{target}/merge",
            json={"source_show_id": source, "confirm_source_deletion": False},
        )
        self.assertEqual(denied.status_code, 409, denied.text)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM shows WHERE series_id = 'guard-target'").fetchone()[0], 1)

        bob_target = self.insert_show(self.bob, [self.r3], series_id="bob-target")
        self.assertEqual(self.merge(bob_target, source).status_code, 403)
        bob_source = self.insert_show(self.bob, [self.r3], series_id="bob-source")
        self.assertEqual(self.merge(target, bob_source).status_code, 403)
        self.assertEqual(self.merge(target, target).status_code, 400)

    def test_merge_rejects_empty_missing_or_invisible_source_pages(self):
        target = self.insert_show(self.alice, [self.r1], series_id="invalid-target")
        empty = self.insert_show(self.alice, [], series_id="empty-source")
        self.assertEqual(self.merge(target, empty).status_code, 400)

        missing = self.insert_show(self.alice, [self.r3], series_id="missing-source")
        self.db.execute("UPDATE show_resources SET version_no = 9 WHERE show_id = ?", (missing,))
        self.db.commit()
        self.assertEqual(self.merge(target, missing).status_code, 409)

        deleted = self.insert_show(self.alice, [self.r3], series_id="deleted-source")
        self.db.execute("UPDATE resources SET deleted_at = ? WHERE id = ?", (now_iso(), self.r3))
        self.db.commit()
        self.assertEqual(self.merge(target, deleted).status_code, 409)

        private_page = self.insert_resource(owner=self.bob, name="Bob 私有页")[0]
        invisible = self.insert_show(self.alice, [private_page], series_id="invisible-source")
        self.assertEqual(self.merge(target, invisible).status_code, 403)

        # A failed merge must not add a target version or remove the source.
        self.assertEqual(
            self.db.execute("SELECT COUNT(*) FROM shows WHERE series_id = 'invalid-target'").fetchone()[0],
            1,
        )
        self.assertIsNotNone(self.db.execute("SELECT 1 FROM shows WHERE id = ?", (missing,)).fetchone())

    def test_merge_isolates_legacy_rows_without_series_id(self):
        target = self.insert_show(self.alice, [self.r1], series_id="")
        source = self.insert_show(self.alice, [self.r3], series_id="")
        untouched = self.insert_show(self.alice, [self.r2], series_id="")
        response = self.merge(target, source)
        self.assertEqual(response.status_code, 200, response.text)
        target_row = self.db.execute("SELECT series_id FROM shows WHERE id = ?", (target,)).fetchone()
        self.assertTrue(target_row["series_id"])
        self.assertIsNotNone(self.db.execute("SELECT 1 FROM shows WHERE id = ?", (untouched,)).fetchone())
        self.assertIsNone(self.db.execute("SELECT 1 FROM shows WHERE id = ?", (source,)).fetchone())

    def test_merge_reports_expired_share_links_separately(self):
        target = self.insert_show(self.alice, [self.r1], series_id="share-target")
        source = self.insert_show(self.alice, [self.r3], series_id="share-source")
        self.add_share(source, self.r3, active=True, suffix="active")
        self.add_share(source, self.r3, active=False, suffix="expired")
        response = self.merge(target, source)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["merge"]["source_share_count"], 2)
        self.assertEqual(response.json()["merge"]["source_active_share_count"], 1)

    def test_versions_endpoint_keeps_legacy_rows_without_series_id_isolated(self):
        first = self.insert_show(self.alice, [self.r1], name="旧放映 A", series_id="")
        second = self.insert_show(self.alice, [self.r3], name="旧放映 B", series_id="")
        series_v1 = self.insert_show(
            self.alice, [self.r1], name="系列放映 v1", series_id="real-series", version_no=1
        )
        series_v2 = self.insert_show(
            self.alice, [self.r2], name="系列放映 v2", series_id="real-series", version_no=2
        )

        first_response = self.client.get(f"/api/shows/{first}/versions")
        self.assertEqual(first_response.status_code, 200, first_response.text)
        self.assertEqual(
            [(item["id"], item["name"]) for item in first_response.json()["versions"]],
            [(first, "旧放映 A")],
        )
        second_response = self.client.get(f"/api/shows/{second}/versions")
        self.assertEqual(second_response.status_code, 200, second_response.text)
        self.assertEqual(
            [item["id"] for item in second_response.json()["versions"]], [second]
        )
        # Real series members must continue to be grouped by series_id, newest first.
        series_response = self.client.get(f"/api/shows/{series_v1}/versions")
        self.assertEqual(series_response.status_code, 200, series_response.text)
        self.assertEqual(
            [item["id"] for item in series_response.json()["versions"]],
            [series_v2, series_v1],
        )


if __name__ == "__main__":
    unittest.main()
