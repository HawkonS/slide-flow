"""Administrator material-library browsing scope and its persisted preference."""

from __future__ import annotations

import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.config import settings
from app.core.permissions import (
    LIBRARY_VISIBILITY_ALL,
    LIBRARY_VISIBILITY_PREF_KEY,
    LIBRARY_VISIBILITY_SELF,
    can_manage_resource,
    can_manage_show,
    can_view_resource,
    can_view_show,
    require_user,
)
from app.db import init_db, new_resource_detail_token, now_iso
from app.routers import auth
from app.routers.dependencies import db_dep, db_read_dep
from app.routers.resources import mutations as resource_mutations
from app.routers.resources import queries as resource_queries
from app.routers.shows import catalog as show_catalog


class AdminLibraryVisibilityTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="slideflow-library-scope-")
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
        self.admin = self.db.execute(
            "SELECT * FROM users WHERE role = 'system_admin' ORDER BY id LIMIT 1"
        ).fetchone()
        assert self.admin is not None
        self.alice = self.insert_user("alice")
        self.operations = self.insert_user("operations", role="admin")
        self.current_user = self.admin

        app = FastAPI()
        app.include_router(auth.router, prefix="/api")
        app.include_router(resource_queries.router)
        app.include_router(resource_mutations.router)
        app.include_router(show_catalog.router)

        app.dependency_overrides[require_user] = lambda: self.current_user

        def override_db():
            yield self.db

        app.dependency_overrides[db_dep] = override_db
        app.dependency_overrides[db_read_dep] = override_db
        self.app = app
        self.client = TestClient(app)

    def tearDown(self):
        self.client.close()
        self.db.close()
        for patcher in reversed(self.patchers):
            patcher.stop()
        self.temporary.cleanup()

    def insert_user(self, username: str, *, role: str = "user") -> sqlite3.Row:
        timestamp = now_iso()
        user_id = int(
            self.db.execute(
                """
                INSERT INTO users (
                    name, username, username_key, password_hash, role, created_at, updated_at
                ) VALUES (?, ?, ?, 'not-used', ?, ?, ?)
                """,
                (username.title(), username, username, role, timestamp, timestamp),
            ).lastrowid
        )
        self.db.commit()
        row = self.db.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        assert row is not None
        return row

    def insert_resource(
        self,
        *,
        owner: sqlite3.Row,
        name: str,
        visibility: str = "private",
    ) -> int:
        timestamp = now_iso()
        resource_id = int(
            self.db.execute(
                """
                INSERT INTO resources (
                    detail_token, name, owner_id, subject, tags, status,
                    visibility_scope, management_scope, secrecy_level,
                    current_version, updated_by, created_at, updated_at
                ) VALUES (?, ?, ?, '测试', '', 'active', ?, 'private', 'public', 1, ?, ?, ?)
                """,
                (
                    new_resource_detail_token(),
                    name,
                    int(owner["id"]),
                    visibility,
                    int(owner["id"]),
                    timestamp,
                    timestamp,
                ),
            ).lastrowid
        )
        self.db.execute(
            """
            INSERT INTO resource_versions (
                resource_id, version_no, ppt_path, png_path, change_note,
                common_remark_html, created_by, created_at
            ) VALUES (?, 1, 'resource.pptx', 'preview.png', '初始版本', '', ?, ?)
            """,
            (resource_id, int(owner["id"]), timestamp),
        )
        self.db.commit()
        return resource_id

    def insert_show(
        self,
        *,
        owner: sqlite3.Row,
        name: str,
        visibility: str = "private",
        series_id: str = "",
        version_no: int = 1,
    ) -> int:
        timestamp = now_iso()
        show_id = int(
            self.db.execute(
                """
                INSERT INTO shows (
                    name, owner_id, subject, tags, status, visibility_scope,
                    management_scope, secrecy_level, is_standard,
                    created_at, series_id, version_no, change_note, updated_by, updated_at
                ) VALUES (?, ?, '测试', '', 'active', ?, 'private', 'public', 0, ?, ?, ?, '', ?, ?)
                """,
                (
                    name,
                    int(owner["id"]),
                    visibility,
                    timestamp,
                    series_id,
                    version_no,
                    int(owner["id"]),
                    timestamp,
                ),
            ).lastrowid
        )
        self.db.commit()
        return show_id

    def grant_visibility_tag(self, table: str, entity_id: int, *, grant: bool) -> None:
        self.db.execute(
            """
            INSERT OR IGNORE INTO user_tag_definitions (name, label, created_at)
            VALUES ('reviewer', 'reviewer', ?)
            """,
            (now_iso(),),
        )
        tag_row = self.db.execute(
            "SELECT id, name FROM user_tag_definitions WHERE name = 'reviewer'"
        ).fetchone()
        assert tag_row is not None
        if grant:
            self.db.execute(
                "INSERT OR IGNORE INTO user_tags (user_id, tag_name, tag_id) VALUES (?, ?, ?)",
                (int(self.admin["id"]), tag_row["name"], tag_row["id"]),
            )
        if table == "resource_visibility_tags":
            self.db.execute(
                f"INSERT INTO {table} (resource_id, tag_name, tag_id) VALUES (?, ?, ?)",
                (entity_id, tag_row["name"], tag_row["id"]),
            )
        else:
            self.db.execute(
                f"INSERT INTO {table} (show_id, tag_name, tag_id) VALUES (?, ?, ?)",
                (entity_id, tag_row["name"], tag_row["id"]),
            )
        self.db.commit()

    def set_preference(self, mode: str) -> None:
        response = self.client.put("/api/user/library-visibility", json={"mode": mode})
        self.assertEqual(response.status_code, 200, response.text)

    def ids(self, path: str, **params) -> list[int]:
        response = self.client.get(path, params=params)
        self.assertEqual(response.status_code, 200, response.text)
        return sorted(int(item["id"]) for item in response.json()["items"])

    def test_preference_defaults_to_self_persists_for_both_admin_roles(self):
        response = self.client.get("/api/user/library-visibility")
        self.assertEqual(response.json(), {"mode": "self"})

        self.set_preference("all")
        self.assertEqual(
            self.client.get("/api/user/library-visibility").json(),
            {"mode": "all"},
        )
        self.assertEqual(
            self.db.execute(
                "SELECT pref_value FROM user_preferences WHERE user_id = ? AND pref_key = ?",
                (int(self.admin["id"]), LIBRARY_VISIBILITY_PREF_KEY),
            ).fetchone()["pref_value"],
            "all",
        )
        # A fresh client still reads the account value stored on the server.
        with TestClient(self.app) as second_session:
            self.assertEqual(
                second_session.get("/api/user/library-visibility").json(),
                {"mode": "all"},
            )

        invalid = self.client.put("/api/user/library-visibility", json={"mode": "everything"})
        self.assertEqual(invalid.status_code, 422)
        self.assertEqual(
            self.client.get("/api/user/library-visibility").json(),
            {"mode": "all"},
        )

        bypass = self.client.put(
            "/api/user/preferences",
            json={"preferences": {LIBRARY_VISIBILITY_PREF_KEY: "all"}},
        )
        self.assertEqual(bypass.status_code, 400)

        self.current_user = self.operations
        self.assertEqual(
            self.client.get("/api/user/library-visibility").json(),
            {"mode": "self"},
        )
        self.set_preference("all")

        alice_resource = self.insert_resource(
            owner=self.alice, name="运营不可见的私有素材"
        )
        self.assertIn(
            alice_resource,
            self.ids("/api/resources", library="true"),
        )

        self.db.execute(
            "DELETE FROM user_preferences WHERE user_id = ? AND pref_key = ?",
            (int(self.admin["id"]), LIBRARY_VISIBILITY_PREF_KEY),
        )
        self.db.commit()
        self.current_user = self.admin
        self.assertEqual(
            self.client.get("/api/user/library-visibility").json(),
            {"mode": "self"},
        )

    def test_operations_admin_has_same_material_management_rights_as_system_admin(self):
        private_resource = self.insert_resource(owner=self.alice, name="private-resource")
        private_show = self.insert_show(owner=self.alice, name="private-show")
        self.current_user = self.operations

        self.assertNotIn(private_resource, self.ids("/api/resources", library="true"))
        resource_row = self.db.execute(
            "SELECT * FROM resources WHERE id = ?", (private_resource,)
        ).fetchone()
        show_row = self.db.execute(
            "SELECT * FROM shows WHERE id = ?", (private_show,)
        ).fetchone()
        for admin in (self.admin, self.operations):
            self.assertTrue(can_view_resource(self.db, resource_row, admin))
            self.assertTrue(can_manage_resource(self.db, resource_row, admin))
            self.assertTrue(can_view_show(self.db, show_row, admin))
            self.assertTrue(can_manage_show(self.db, show_row, admin))
        # The library filter narrows lists only; direct management still works.
        self.assertEqual(self.client.get(f"/api/resources/{private_resource}").status_code, 200)
        self.assertEqual(self.client.get(f"/api/shows/{private_show}").status_code, 200)
        self.assertIn(private_resource, self.ids("/api/resources"))
        self.assertIn(private_show, self.ids("/api/shows"))

        self.set_preference("all")
        self.assertIn(private_resource, self.ids("/api/resources", library="true"))
        self.assertIn(private_show, self.ids("/api/shows", library="true"))
        self.assertEqual(self.client.get(f"/api/resources/{private_resource}").status_code, 200)
        self.assertEqual(self.client.get(f"/api/shows/{private_show}").status_code, 200)

        self.set_preference("self")
        self.assertNotIn(private_resource, self.ids("/api/resources", library="true"))
        self.assertNotIn(private_show, self.ids("/api/shows", library="true"))
        self.assertIn(private_resource, self.ids("/api/resources"))
        self.assertIn(private_show, self.ids("/api/shows"))

    def test_resource_library_uses_self_visibility_unless_all_is_saved(self):
        own = self.insert_resource(owner=self.admin, name="own")
        public = self.insert_resource(owner=self.alice, name="public", visibility="public")
        private = self.insert_resource(owner=self.alice, name="private")
        direct = self.insert_resource(owner=self.alice, name="direct", visibility="partial")
        tagged = self.insert_resource(owner=self.alice, name="tagged", visibility="partial")
        self.db.execute(
            "INSERT INTO resource_visibility (resource_id, user_id) VALUES (?, ?)",
            (direct, int(self.admin["id"])),
        )
        self.db.commit()
        self.grant_visibility_tag("resource_visibility_tags", tagged, grant=True)
        expected_self = sorted([own, public, direct, tagged])

        self.assertEqual(self.ids("/api/resources", library="true"), expected_self)
        ids_response = self.client.get(
            "/api/resources/ids", params={"library": "true"}
        )
        self.assertEqual(ids_response.status_code, 200, ids_response.text)
        self.assertEqual(sorted(ids_response.json()["ids"]), expected_self)
        listed = self.client.get("/api/resources", params={"library": "true"}).json()
        self.assertEqual(listed["total"], len(expected_self))
        self.assertEqual(
            self.ids("/api/resources", library="true", search="private"),
            [],
        )
        self.assertNotIn(
            private,
            self.ids("/api/resources", library="true", permission="managed"),
        )

        # The detail permission and other administrative surfaces are unchanged.
        hidden_row = self.db.execute("SELECT * FROM resources WHERE id = ?", (private,)).fetchone()
        self.assertTrue(can_view_resource(self.db, hidden_row, self.admin))
        detail = self.client.get(f"/api/resources/{private}")
        self.assertEqual(detail.status_code, 200, detail.text)
        picker = self.client.get("/api/resources/pick", params={"library": "true"})
        self.assertEqual(picker.status_code, 200, picker.text)
        self.assertIn(private, [int(item["id"]) for item in picker.json()["items"]])
        self.assertIn(private, self.ids("/api/resources"))

        neighbors = self.client.get(
            f"/api/resources/{direct}/neighbors", params={"library": "true"}
        )
        self.assertEqual(neighbors.status_code, 200, neighbors.text)
        self.assertEqual(neighbors.json()["total"], len(expected_self))

        self.set_preference("all")
        expected_all = sorted([own, public, private, direct, tagged])
        self.assertEqual(self.ids("/api/resources", library="true"), expected_all)
        self.assertEqual(
            self.client.get("/api/resources", params={"library": "true"}).json()["total"],
            len(expected_all),
        )

        # Clearing the saved value restores ordinary visibility, not "all".
        self.db.execute("DELETE FROM user_preferences")
        self.db.commit()
        self.assertEqual(self.ids("/api/resources", library="true"), expected_self)

    def test_show_library_filters_before_series_deduplication(self):
        own = self.insert_show(owner=self.admin, name="own")
        public = self.insert_show(owner=self.alice, name="public", visibility="public")
        private = self.insert_show(owner=self.alice, name="private")
        self.db.execute("UPDATE shows SET is_standard = 1 WHERE id = ?", (private,))
        self.db.commit()
        direct = self.insert_show(owner=self.alice, name="direct", visibility="partial")
        tagged = self.insert_show(owner=self.alice, name="tagged", visibility="partial")
        self.db.execute(
            "INSERT INTO show_visibility (show_id, user_id) VALUES (?, ?)",
            (direct, int(self.admin["id"])),
        )
        self.db.commit()
        self.grant_visibility_tag("show_visibility_tags", tagged, grant=True)
        visible_old = self.insert_show(
            owner=self.alice,
            name="series-visible-old",
            visibility="public",
            series_id="series-one",
            version_no=1,
        )
        hidden_new = self.insert_show(
            owner=self.alice,
            name="series-hidden-new",
            visibility="private",
            series_id="series-one",
            version_no=2,
        )
        expected_self = sorted([own, public, direct, tagged, visible_old])

        response = self.client.get("/api/shows", params={"library": "true"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(sorted(int(item["id"]) for item in response.json()["items"]), expected_self)
        self.assertEqual(response.json()["total"], len(expected_self))

        # Other callers and the standard-show catalogue retain admin-all behavior.
        self.assertIn(private, self.ids("/api/shows"))
        self.assertIn(
            private,
            self.ids("/api/shows", standard_only="true", library="true"),
        )
        hidden_row = self.db.execute("SELECT * FROM shows WHERE id = ?", (private,)).fetchone()
        self.assertTrue(can_view_show(self.db, hidden_row, self.admin))

        self.set_preference("all")
        expected_all = sorted([own, public, private, direct, tagged, hidden_new])
        response = self.client.get("/api/shows", params={"library": "true"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(sorted(int(item["id"]) for item in response.json()["items"]), expected_all)
        self.assertNotIn(
            visible_old,
            [int(item["id"]) for item in response.json()["items"]],
        )

    def test_mode_constants_are_stable(self):
        self.assertEqual(
            {LIBRARY_VISIBILITY_SELF, LIBRARY_VISIBILITY_ALL},
            {"self", "all"},
        )


if __name__ == "__main__":
    unittest.main()
