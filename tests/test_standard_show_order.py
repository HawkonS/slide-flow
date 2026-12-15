"""Manual ordering for standard-show tag groups and cards."""

from __future__ import annotations

import unittest
import uuid

from app.core.permissions import require_admin
from app.db import now_iso
from app.routers.shows import catalog
from tests import test_resource_share_management as share_fixtures


class StandardShowOrderTests(unittest.TestCase):
    setUp = share_fixtures.ResourceShareManagementTests.setUp
    tearDown = share_fixtures.ResourceShareManagementTests.tearDown
    insert_user = share_fixtures.ResourceShareManagementTests.insert_user

    def setUp(self):
        share_fixtures.ResourceShareManagementTests.setUp(self)
        self.client.app.include_router(catalog.router)
        self.client.app.dependency_overrides[require_admin] = lambda: self.admin
        self.first = self.insert_show("汇报一", "测试-产品")
        self.second = self.insert_show("汇报二", "测试-产品,测试-公司")
        self.third = self.insert_show("培训一", "测试-公司")
        self.other = self.insert_show("其他", "行业-制造")

    def insert_show(self, name: str, tags: str, *, is_standard: int = 1) -> int:
        timestamp = now_iso()
        show_id = self.db.execute(
            """
            INSERT INTO shows (
                name, owner_id, subject, tags, status, visibility_scope,
                management_scope, is_standard, series_id, version_no,
                change_note, updated_by, created_at, updated_at
            ) VALUES (?, ?, '', ?, 'active', 'public', 'private', ?, ?, 1, '', ?, ?, ?)
            """,
            (
                name, self.admin["id"], tags, is_standard,
                f"order-{uuid.uuid4().hex}", self.admin["id"], timestamp, timestamp,
            ),
        ).lastrowid
        self.db.commit()
        return int(show_id)

    def list_ids(self, sort: str) -> list[int]:
        response = self.client.get(
            "/api/shows",
            params={"standard_only": "true", "sort": sort, "page_size": 200},
        )
        self.assertEqual(response.status_code, 200, response.text)
        return [int(item["id"]) for item in response.json()["items"]]

    def test_custom_order_is_default_accessible_and_saved_per_tag_group(self):
        state = self.client.get("/api/shows/standard-order")
        self.assertEqual(state.status_code, 200, state.text)
        self.assertEqual(state.json(), {"category": "", "groups": []})
        # Unordered rows use creation order, not modified-time order.
        self.assertEqual(
            self.list_ids("custom_asc"),
            [self.first, self.second, self.third, self.other],
        )

        payload = {
            "category": "测试",
            "groups": [
                {"label": "公司", "show_ids": [self.second, self.third]},
                {"label": "产品", "show_ids": [self.first, self.second]},
                {"label": "未分类", "show_ids": [self.other]},
            ],
        }
        saved = self.client.put("/api/admin/shows/standard-order", json=payload)
        self.assertEqual(saved.status_code, 200, saved.text)
        self.assertEqual(saved.json()["ordered"], 4)

        state = self.client.get("/api/shows/standard-order").json()
        self.assertEqual(state, payload)
        flat_order = [self.second, self.third, self.first, self.other]
        self.assertEqual(self.list_ids("custom_asc"), flat_order)
        self.assertEqual(self.list_ids("custom_desc"), list(reversed(flat_order)))

        # Rows missing from a saved group are appended in their current order.
        self.assertNotIn("行业", [group["label"] for group in state["groups"]])

    def test_invalid_order_payload_does_not_change_saved_order(self):
        valid = {
            "category": "测试",
            "groups": [{"label": "产品", "show_ids": [self.first, self.second]}],
        }
        self.assertEqual(
            self.client.put("/api/admin/shows/standard-order", json=valid).status_code,
            200,
        )
        before = self.client.get("/api/shows/standard-order").json()
        nonstandard = self.insert_show("非标准", "测试-产品", is_standard=0)

        invalid_payloads = [
            {"category": "测试", "groups": [{"label": "产品", "show_ids": [nonstandard]}]},
            {"category": "测试", "groups": [{"label": "产品", "show_ids": [999999]}]},
            {"category": "测试", "groups": [{"label": "产品", "show_ids": [self.first]}, {"label": "产品", "show_ids": [self.second]}]},
            {"category": "测试", "groups": [{"label": "产品", "show_ids": [self.first, self.first]}]},
            {"category": "测试", "groups": [{"label": "产品", "show_ids": []}]},
        ]
        for payload in invalid_payloads:
            with self.subTest(payload=payload):
                response = self.client.put("/api/admin/shows/standard-order", json=payload)
                self.assertIn(response.status_code, (400, 404), response.text)
                self.assertEqual(self.client.get("/api/shows/standard-order").json(), before)


if __name__ == "__main__":
    unittest.main()
