"""Merge a resource's entire version series into another resource."""

from __future__ import annotations

import hashlib
import unittest
from datetime import datetime, timedelta

from app.db import now_iso
from app.routers.dependencies import db_dep
from app.routers.resources import mutations
from app.routers.shows import catalog
from tests import test_resource_share_management as share_fixtures


class ResourceMergeTests(unittest.TestCase):
    insert_user = share_fixtures.ResourceShareManagementTests.insert_user
    insert_resource = share_fixtures.ResourceShareManagementTests.insert_resource
    tearDown = share_fixtures.ResourceShareManagementTests.tearDown

    def setUp(self):
        share_fixtures.ResourceShareManagementTests.setUp(self)
        self.client.app.include_router(mutations.router)
        self.client.app.include_router(catalog.router)
        # The base fixture already overrides require_user/db_dep/db_read_dep.
        self.target, _ = self.insert_resource(owner=self.alice, name="目标素材")
        self.source, _ = self.insert_resource(owner=self.alice, name="来源素材")
        self.other, _ = self.insert_resource(owner=self.alice, name="其它素材")
        self.db.execute(
            "UPDATE resources SET subject = '目标主体', tags = 'target' WHERE id = ?",
            (self.target,),
        )
        self.db.execute(
            "UPDATE resources SET subject = '来源主体', tags = 'source' WHERE id = ?",
            (self.source,),
        )
        self.db.commit()
        self.add_version(self.target, 2, note="目标 v2")
        self.add_version(self.source, 2, note="来源 v2", deleted=True)
        self.add_version(self.source, 3, note="来源 v3")
        self.db.execute("UPDATE resources SET current_version = 2 WHERE id = ?", (self.target,))
        self.db.execute("UPDATE resources SET current_version = 3 WHERE id = ?", (self.source,))
        self.db.commit()

    def add_version(self, resource_id, version_no, *, note="", deleted=False):
        ts = now_iso()
        self.db.execute(
            """INSERT INTO resource_versions (resource_id, version_no, ppt_path, png_path,
               font_names, missing_fonts, common_remark_html, change_note, created_by, created_at, deleted_at)
               VALUES (?, ?, ?, ?, '[]', '[]', '', ?, ?, ?, ?)""",
            (
                resource_id, version_no, f"r{resource_id}-v{version_no}.pptx",
                f"r{resource_id}-v{version_no}.png", note, int(self.alice["id"]), ts,
                ts if deleted else None,
            ),
        )
        self.db.commit()

    def add_show(self, resource_id, *, version_no=1, name="放映", series_id=""):
        ts = now_iso()
        show_id = int(self.db.execute(
            """INSERT INTO shows (name, owner_id, subject, tags, status, visibility_scope,
               management_scope, is_standard, series_id, version_no, change_note,
               updated_by, created_at, updated_at)
               VALUES (?, ?, '', '', 'active', 'public', 'private', 0, ?, 1, '', ?, ?, ?)""",
            (name, int(self.alice["id"]), series_id, int(self.alice["id"]), ts, ts),
        ).lastrowid)
        self.db.execute(
            "INSERT INTO show_resources (show_id, resource_id, version_no, sort_order, is_hidden) VALUES (?, ?, ?, 0, 0)",
            (show_id, resource_id, version_no),
        )
        self.db.commit()
        return show_id

    def add_show_share(self, show_id, version_id):
        token = f"show-token-{show_id}-{version_id}"
        share_id = int(self.db.execute(
            """INSERT INTO show_share_tokens (show_id, token_hash, token_ciphertext,
               created_by, expires_at, created_at) VALUES (?, ?, NULL, ?, ?, ?)""",
            (show_id, hashlib.sha256(token.encode()).hexdigest(), int(self.alice["id"]),
             (datetime.utcnow() + timedelta(days=7)).isoformat(timespec="seconds") + "Z", now_iso()),
        ).lastrowid)
        self.db.execute(
            "INSERT INTO show_share_pages (share_id, version_id, sort_order) VALUES (?, ?, 0)",
            (share_id, version_id),
        )
        self.db.commit()
        return share_id

    def add_resource_share(self, resource_id):
        token = f"resource-token-{resource_id}"
        link_id = int(self.db.execute(
            """INSERT INTO resource_share_tokens (resource_id, token_hash, token_ciphertext,
               created_by, expires_at, created_at) VALUES (?, ?, NULL, ?, ?, ?)""",
            (resource_id, hashlib.sha256(token.encode()).hexdigest(), int(self.alice["id"]),
             (datetime.utcnow() + timedelta(days=7)).isoformat(timespec="seconds") + "Z", now_iso()),
        ).lastrowid)
        self.db.commit()
        return link_id

    def version_id(self, resource_id, version_no):
        return int(self.db.execute(
            "SELECT id FROM resource_versions WHERE resource_id = ? AND version_no = ?",
            (resource_id, version_no),
        ).fetchone()[0])

    def merge(self, target_id, source_id, **payload):
        body = {"source_resource_id": source_id, "confirm_source_deletion": True, **payload}
        return self.client.post(f"/api/resources/{target_id}/merge", json=body)

    def test_merge_moves_every_version_and_remaps_all_references(self):
        target_v1 = self.version_id(self.target, 1)
        source_v1 = self.version_id(self.source, 1)
        source_v2 = self.version_id(self.source, 2)
        show_a = self.add_show(self.source, version_no=1, name="来源页放映 A")
        show_b = self.add_show(self.source, version_no=3, name="来源页放映 B")
        show_share_id = self.add_show_share(show_a, source_v1)
        self.add_resource_share(self.source)
        self.db.execute(
            "INSERT INTO user_pinned_resources (user_id, resource_id, pinned_at) VALUES (?, ?, ?)",
            (int(self.alice["id"]), self.source, now_iso()),
        )
        self.db.execute(
            "INSERT INTO personal_remarks (resource_id, version_id, user_id, content_html, updated_at) VALUES (?, ?, ?, ?, ?)",
            (self.source, source_v2, int(self.alice["id"]), "<p>来源个人备注</p>", now_iso()),
        )
        self.db.execute(
            "INSERT INTO personal_remarks (resource_id, version_id, user_id, content_html, updated_at) VALUES (?, ?, ?, ?, ?)",
            (self.target, target_v1, int(self.alice["id"]), "<p>目标个人备注</p>", now_iso()),
        )
        self.db.execute(
            "INSERT INTO show_remarks (show_id, resource_id, user_id, content_html, updated_at) VALUES (?, ?, ?, ?, ?)",
            (show_a, self.source, int(self.alice["id"]), "<p>来源放映备注</p>", now_iso()),
        )
        self.db.commit()

        response = self.merge(self.target, self.source)
        self.assertEqual(response.status_code, 200, response.text)
        payload = response.json()
        merged = payload["merge"]
        self.assertEqual(merged["source_version_count"], 3)
        self.assertEqual(merged["target_version_count_before"], 2)
        self.assertEqual(merged["target_version_count_after"], 5)
        self.assertEqual(merged["new_current_version"], 5)
        self.assertEqual(merged["new_next_version_no"], 6)
        self.assertEqual(merged["show_pages_moved"], 2)
        self.assertEqual(merged["shares_moved"], 1)
        self.assertEqual(merged["pins_moved"], 1)

        self.assertIsNone(self.db.execute("SELECT 1 FROM resources WHERE id = ?", (self.source,)).fetchone())
        self.assertEqual(
            [int(row["version_no"]) for row in self.db.execute(
                "SELECT version_no FROM resource_versions WHERE resource_id = ? ORDER BY version_no",
                (self.target,),
            )],
            [1, 2, 3, 4, 5],
        )
        moved = self.db.execute(
            "SELECT * FROM resource_versions WHERE resource_id = ? AND version_no = ?",
            (self.target, 4),
        ).fetchone()
        self.assertEqual(moved["change_note"], "来源 v2")
        self.assertIsNotNone(moved["deleted_at"])
        current = self.db.execute("SELECT * FROM resource_versions WHERE resource_id = ? AND version_no = 5", (self.target,)).fetchone()
        self.assertEqual(current["change_note"], "来源 v3")
        self.assertEqual(
            int(self.db.execute("SELECT current_version FROM resources WHERE id = ?", (self.target,)).fetchone()[0]),
            5,
        )
        self.assertEqual(
            int(self.db.execute("SELECT next_version_no FROM resources WHERE id = ?", (self.target,)).fetchone()[0]),
            6,
        )
        # Target metadata wins; source tags/subject disappear with its row.
        target_row = self.db.execute("SELECT * FROM resources WHERE id = ?", (self.target,)).fetchone()
        self.assertEqual((target_row["subject"], target_row["tags"]), ("目标主体", "target"))

        # Show pages now point at the target and the mapped version numbers.
        shows = {
            int(row["show_id"]): (int(row["resource_id"]), int(row["version_no"]))
            for row in self.db.execute(
                "SELECT show_id, resource_id, version_no FROM show_resources WHERE resource_id = ? ORDER BY show_id",
                (self.target,),
            )
        }
        self.assertEqual(shows[show_a], (self.target, 3))
        self.assertEqual(shows[show_b], (self.target, 5))
        remark = self.db.execute(
            "SELECT resource_id FROM show_remarks WHERE show_id = ? AND user_id = ?",
            (show_a, int(self.alice["id"])),
        ).fetchone()
        self.assertEqual(int(remark["resource_id"]), self.target)

        # Version IDs stay stable for show-share snapshots.
        share_page = self.db.execute(
            "SELECT p.version_id, v.resource_id FROM show_share_pages p "
            "JOIN resource_versions v ON v.id = p.version_id WHERE p.share_id = ?",
            (show_share_id,),
        ).fetchone()
        self.assertEqual(int(share_page["resource_id"]), self.target)

        resource_share = self.db.execute(
            "SELECT resource_id FROM resource_share_tokens WHERE resource_id = ?", (self.target,)
        ).fetchone()
        self.assertIsNotNone(resource_share)
        pin = self.db.execute(
            "SELECT resource_id FROM user_pinned_resources WHERE user_id = ?", (int(self.alice["id"]),)
        ).fetchone()
        self.assertEqual(int(pin["resource_id"]), self.target)

        # Personal remarks for both source versions moved; the target's own note remains.
        remarks = {
            (int(row["resource_id"]), int(row["version_id"])): row["content_html"]
            for row in self.db.execute("SELECT * FROM personal_remarks")
        }
        self.assertEqual(remarks[(self.target, target_v1)], "<p>目标个人备注</p>")
        self.assertEqual(remarks[(self.target, source_v2)], "<p>来源个人备注</p>")
        self.assertEqual(self.client.get(f"/api/resources/{self.source}").status_code, 404)

    def test_merge_refuses_a_show_that_contains_both_resources(self):
        show_id = self.add_show(self.target, version_no=1)
        self.db.execute(
            "INSERT INTO show_resources (show_id, resource_id, version_no, sort_order, is_hidden) VALUES (?, ?, 1, 1, 0)",
            (show_id, self.source),
        )
        self.db.commit()
        response = self.merge(self.target, self.source)
        self.assertEqual(response.status_code, 409, response.text)
        self.assertIn("同时包含", response.text)
        self.assertIsNotNone(self.db.execute("SELECT 1 FROM resources WHERE id = ?", (self.source,)).fetchone())
        self.assertEqual(
            self.db.execute("SELECT COUNT(*) FROM resource_versions WHERE resource_id = ?", (self.target,)).fetchone()[0],
            2,
        )

    def test_merge_requires_permission_target_current_version_and_mapped_pages(self):
        denied = self.client.post(
            f"/api/resources/{self.target}/merge",
            json={"source_resource_id": self.source, "confirm_source_deletion": False},
        )
        self.assertEqual(denied.status_code, 409, denied.text)
        self.assertEqual(self.merge(self.target, self.target).status_code, 400)

        self.current_user = self.bob
        self.assertEqual(self.merge(self.target, self.source).status_code, 403)
        self.current_user = self.alice
        bob_source, _ = self.insert_resource(owner=self.bob, name="Bob 素材")
        self.assertEqual(self.merge(self.target, bob_source).status_code, 403)

        no_versions, _ = self.insert_resource(owner=self.alice, name="空素材")
        self.db.execute("DELETE FROM resource_versions WHERE resource_id = ?", (no_versions,))
        self.db.commit()
        self.assertEqual(self.merge(self.target, no_versions).status_code, 409)

        broken_show = self.add_show(self.source, version_no=99)
        response = self.merge(self.target, self.source)
        self.assertEqual(response.status_code, 409, response.text)
        self.assertIsNotNone(self.db.execute("SELECT 1 FROM shows WHERE id = ?", (broken_show,)).fetchone())
        self.assertIsNotNone(self.db.execute("SELECT 1 FROM resources WHERE id = ?", (self.source,)).fetchone())

    def test_merge_preserves_archived_source_versions_and_numbering_after_high_next(self):
        self.db.execute("UPDATE resources SET next_version_no = 10 WHERE id = ?", (self.target,))
        self.db.commit()
        response = self.merge(self.target, self.source)
        self.assertEqual(response.status_code, 200, response.text)
        versions = self.db.execute(
            "SELECT version_no, deleted_at FROM resource_versions WHERE resource_id = ? ORDER BY version_no",
            (self.target,),
        ).fetchall()
        self.assertEqual([int(row["version_no"]) for row in versions], [1, 2, 10, 11, 12])
        self.assertIsNotNone(versions[3]["deleted_at"])
        self.assertEqual(response.json()["merge"]["new_current_version"], 12)
        self.assertEqual(response.json()["merge"]["new_next_version_no"], 13)


if __name__ == "__main__":
    unittest.main()
