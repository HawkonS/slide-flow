"""应用配置：标准放映分类展示的配置项与公开读取。"""

from __future__ import annotations

import unittest
from pathlib import Path
from unittest.mock import patch

from app import config as app_config
from app.config import CONFIG_META, DEFAULT_PROPERTIES, _render_default_properties
from app.core.permissions import require_system_admin
from app.routers import config as config_router
from tests import test_resource_share_management as share_fixtures


class StandardShowCategoryConfigTests(unittest.TestCase):
    setUp = share_fixtures.ResourceShareManagementTests.setUp
    tearDown = share_fixtures.ResourceShareManagementTests.tearDown
    insert_user = share_fixtures.ResourceShareManagementTests.insert_user
    insert_resource = share_fixtures.ResourceShareManagementTests.insert_resource

    def setUp(self):
        share_fixtures.ResourceShareManagementTests.setUp(self)
        self.client.app.include_router(config_router.router, prefix="/api")
        self.client.app.dependency_overrides[require_system_admin] = lambda: self.admin
        self.properties_path = Path(self.temporary.name) / "slide_flow.properties"
        self.properties_path.write_text(_render_default_properties(), encoding="utf-8")
        for module in (app_config, config_router):
            patcher = patch.object(module, "PROPERTIES_FILE", self.properties_path)
            patcher.start()
            self.addCleanup(patcher.stop)
        reload_patcher = patch.object(config_router, "reload_settings")
        self.reload_mock = reload_patcher.start()
        self.addCleanup(reload_patcher.stop)

    def test_schema_declares_empty_default_in_app_group(self):
        meta = CONFIG_META["app.standard_show_category"]
        self.assertEqual(meta["label"], "标准放映分类展示")
        self.assertEqual(meta["group"], "app")
        self.assertEqual(meta["type"], "str")
        self.assertEqual(meta["default"], "")
        self.assertTrue(meta["hot_reload"])
        self.assertEqual(DEFAULT_PROPERTIES["app.standard_show_category"], "")

    def test_admin_and_public_config_roundtrip(self):
        admin_list = self.client.get("/api/admin/config")
        self.assertEqual(admin_list.status_code, 200, admin_list.text)
        item = admin_list.json()["config"]["app.standard_show_category"]
        self.assertEqual(item["value"], "")
        self.assertEqual(item["label"], "标准放映分类展示")
        self.assertEqual(item["desc"], CONFIG_META["app.standard_show_category"]["desc"])

        public = self.client.get("/api/config")
        self.assertEqual(public.status_code, 200, public.text)
        self.assertEqual(public.json()["standard_show_category"], "")

        saved = self.client.put(
            "/api/admin/config",
            json={"items": {"app.standard_show_category": " 场景 "}},
        )
        self.assertEqual(saved.status_code, 200, saved.text)
        self.assertEqual(saved.json()["applied"], ["app.standard_show_category"])
        self.assertEqual(saved.json()["pending_restart"], [])
        self.reload_mock.assert_called_once()

        refreshed = self.client.get("/api/admin/config").json()
        self.assertEqual(refreshed["config"]["app.standard_show_category"]["value"], "场景")
        self.assertEqual(
            self.client.get("/api/config").json()["standard_show_category"], "场景"
        )

        cleared = self.client.put(
            "/api/admin/config",
            json={"items": {"app.standard_show_category": "   "}},
        )
        self.assertEqual(cleared.status_code, 200, cleared.text)
        self.assertEqual(self.client.get("/api/config").json()["standard_show_category"], "")

    def test_invalid_category_name_is_rejected_without_persisting(self):
        self.assertEqual(
            self.client.put(
                "/api/admin/config",
                json={"items": {"app.standard_show_category": "场景"}},
            ).status_code,
            200,
        )
        self.reload_mock.reset_mock()
        for bad in ["场景-子分类", "场 景", "场景,子分类", "x" * 65, "场景\n子分类"]:
            with self.subTest(value=bad):
                response = self.client.put(
                    "/api/admin/config",
                    json={"items": {"app.standard_show_category": bad}},
                )
                self.assertEqual(response.status_code, 400, response.text)
                self.assertEqual(
                    self.client.get("/api/config").json()["standard_show_category"], "场景"
                )
        self.reload_mock.assert_not_called()


if __name__ == "__main__":
    unittest.main()
