"""API and worker tests for productized resource title governance."""

import sqlite3
import threading
import time
import unittest
from unittest.mock import patch

from app.routers import resource_governance
from app.services import resource_title_governance as service
from app.config import settings
from tests import test_resource_share_management as share_fixtures


class ResourceTitleGovernanceTests(unittest.TestCase):
    setUp = share_fixtures.ResourceShareManagementTests.setUp
    tearDown = share_fixtures.ResourceShareManagementTests.tearDown
    insert_user = share_fixtures.ResourceShareManagementTests.insert_user
    insert_resource = share_fixtures.ResourceShareManagementTests.insert_resource

    def setUp(self):
        share_fixtures.ResourceShareManagementTests.setUp(self)
        self.client.app.include_router(resource_governance.router)
        self.alice = self.insert_user("governance_owner")
        self.bob = self.insert_user("governance_other")
        self.first, _ = self.insert_resource(owner=self.alice, name="测试_01")
        self.second, _ = self.insert_resource(owner=self.alice, name="已有标题B")
        self.foreign, _ = self.insert_resource(owner=self.bob, name="别人的素材")
        self.db.execute(
            "UPDATE resource_versions SET ppt_path = ? WHERE resource_id = ?",
            ("oss://test/first.pptx", self.first),
        )
        self.db.execute(
            "UPDATE resource_versions SET ppt_path = ? WHERE resource_id = ?",
            ("oss://test/second.pptx", self.second),
        )
        self.db.commit()
        self.current_user = self.alice

    def fake_extract(self, ppt_ref):
        return {
            "oss://test/first.pptx": ["新提取标题"],
            "oss://test/second.pptx": ["谢谢聆听"],
        }[ppt_ref]

    def run_preview(self):
        with patch.object(service, "extract_titles_for_ref", side_effect=self.fake_extract):
            started = self.client.post("/api/resource-governance/title-runs")
            self.assertEqual(started.status_code, 202, started.text)
            run_id = started.json()["run"]["id"]
            deadline = time.time() + 5
            while time.time() < deadline:
                result = self.client.get(f"/api/resource-governance/title-runs/{run_id}")
                self.assertEqual(result.status_code, 200, result.text)
                run = result.json()["run"]
                if run["status"] == "ready":
                    return run
                time.sleep(0.02)
        self.fail("governance preview did not finish")

    def test_preview_scans_only_manageable_resources_and_applies_selected_name(self):
        run = self.run_preview()
        self.assertEqual(run["total"], 2)
        self.assertEqual({item["resource_id"] for item in run["items"]}, {self.first, self.second})
        candidate = next(item for item in run["items"] if item["resource_id"] == self.first)
        self.assertEqual(candidate["status"], "would_rename")
        self.assertEqual(candidate["extracted_title"], "新提取标题")
        self.assertEqual(candidate["decision"], "pending")
        self.assertIn("/api/resources/", candidate["preview_url"])
        self.assertIn("version_id=", candidate["original_preview_url"])
        review = next(item for item in run["items"] if item["resource_id"] == self.second)
        self.assertEqual(review["decision"], "pending")
        self.assertIn("generic_title", review["flags"])
        self.assertEqual(self.client.post(f"/api/resource-governance/title-runs/{run['id']}/apply", json={"resource_ids": [self.first]}).status_code, 409)
        bulk = self.client.post(f"/api/resource-governance/title-runs/{run['id']}/confirm-unflagged")
        self.assertEqual(bulk.status_code, 200, bulk.text)
        self.assertEqual(
            {row["resource_id"]: row["decision"] for row in bulk.json()["run"]["items"]},
            {self.first: "confirmed", self.second: "pending"},
        )

        before = self.db.execute(
            "SELECT subject, tags, status, visibility_scope, current_version FROM resources WHERE id = ?",
            (self.first,),
        ).fetchone()
        applied = self.client.post(f"/api/resource-governance/title-runs/{run['id']}/apply", json={"resource_ids": [self.first]})
        self.assertEqual(applied.status_code, 200, applied.text)
        self.assertEqual(applied.json()["applied"], [self.first])
        after = self.db.execute(
            "SELECT name, subject, tags, status, visibility_scope, current_version FROM resources WHERE id = ?",
            (self.first,),
        ).fetchone()
        self.assertEqual(after["name"], "新提取标题")
        self.assertEqual(
            (after["subject"], after["tags"], after["status"], after["visibility_scope"], after["current_version"]),
            (before["subject"], before["tags"], before["status"], before["visibility_scope"], before["current_version"]),
        )
        self.assertEqual(
            self.db.execute("SELECT name FROM resources WHERE id = ?", (self.second,)).fetchone()[0],
            "已有标题B",
        )
        again = self.client.post(f"/api/resource-governance/title-runs/{run['id']}/apply", json={"resource_ids": [self.first]})
        self.assertEqual(again.status_code, 409, again.text)

    def test_review_item_can_be_edited_confirmed_ignored_or_restored(self):
        run = self.run_preview()
        item = next(item for item in run["items"] if item["resource_id"] == self.second)
        url = f"/api/resource-governance/title-runs/{run['id']}/items/{self.second}"
        invisible = self.client.patch(url, json={"action": "confirm", "name": "\u200b"})
        self.assertEqual(invisible.status_code, 400, invisible.text)
        for hidden_only in ("\u2060", "\u00ad", "\x07"):
            rejected = self.client.patch(url, json={"action": "confirm", "name": hidden_only})
            self.assertEqual(rejected.status_code, 400, repr(hidden_only))
        ignored = self.client.patch(url, json={"action": "ignore"})
        self.assertEqual(ignored.status_code, 200, ignored.text)
        self.assertEqual(next(row for row in ignored.json()["run"]["items"] if row["resource_id"] == self.second)["decision"], "ignored")
        self.assertEqual(self.client.post(f"/api/resource-governance/title-runs/{run['id']}/confirm-unflagged").status_code, 200)
        self.assertEqual(self.client.post(f"/api/resource-governance/title-runs/{run['id']}/apply", json={"resource_ids": [self.first]}).json()["applied"], [self.first])
        self.assertEqual(self.db.execute("SELECT name FROM resources WHERE id = ?", (self.second,)).fetchone()[0], "已有标题B")

        # A second preview starts a fresh audit round; edit its flagged title and confirm it.
        with patch.object(service, "extract_titles_for_ref", side_effect=self.fake_extract):
            fresh = self.client.post("/api/resource-governance/title-runs")
            self.assertEqual(fresh.status_code, 202, fresh.text)
            fresh_id = fresh.json()["run"]["id"]
            deadline = time.time() + 5
            while time.time() < deadline:
                current = self.client.get(f"/api/resource-governance/title-runs/{fresh_id}").json()["run"]
                if current["status"] == "ready":
                    break
                time.sleep(0.02)
            else:
                self.fail("fresh preview did not finish")
        edited_url = f"/api/resource-governance/title-runs/{fresh_id}/items/{self.second}"
        restored = self.client.patch(edited_url, json={"action": "reset"})
        self.assertEqual(restored.status_code, 200, restored.text)
        confirmed = self.client.patch(edited_url, json={"action": "confirm", "name": "人工修改后的标题"})
        self.assertEqual(confirmed.status_code, 200, confirmed.text)
        saved = next(row for row in confirmed.json()["run"]["items"] if row["resource_id"] == self.second)
        self.assertEqual(saved["confirmed_name"], "人工修改后的标题")
        self.assertEqual(self.client.post(f"/api/resource-governance/title-runs/{fresh_id}/apply", json={"resource_ids": [self.second]}).status_code, 200)
        self.assertEqual(self.db.execute("SELECT name FROM resources WHERE id = ?", (self.second,)).fetchone()[0], "人工修改后的标题")

    def test_changed_name_aborts_the_whole_apply_selection(self):
        run = self.run_preview()
        self.assertEqual(self.client.post(f"/api/resource-governance/title-runs/{run['id']}/confirm-unflagged").status_code, 200)
        self.db.execute("UPDATE resources SET name = '人工改名' WHERE id = ?", (self.first,))
        self.db.commit()
        result = self.client.post(f"/api/resource-governance/title-runs/{run['id']}/apply", json={"resource_ids": [self.first]})
        self.assertEqual(result.status_code, 409, result.text)
        self.assertEqual(self.db.execute("SELECT name FROM resources WHERE id = ?", (self.first,)).fetchone()[0], "人工改名")

    def test_bulk_confirmation_and_ignore_only_touch_pending_items(self):
        run = self.run_preview()
        bulk_url = f"/api/resource-governance/title-runs/{run['id']}/items/bulk"
        ignored = self.client.post(bulk_url, json={
            "action": "ignore",
            "items": [{"resource_id": self.first}, {"resource_id": self.second}],
        })
        self.assertEqual(ignored.status_code, 200, ignored.text)
        self.assertEqual({row["decision"] for row in ignored.json()["run"]["items"]}, {"ignored"})
        self.assertEqual(self.client.post(f"/api/resource-governance/title-runs/{run['id']}/apply", json={"resource_ids": [self.first, self.second]}).status_code, 409)

        with patch.object(service, "extract_titles_for_ref", side_effect=self.fake_extract):
            fresh = self.client.post("/api/resource-governance/title-runs")
            self.assertEqual(fresh.status_code, 202, fresh.text)
            fresh_id = fresh.json()["run"]["id"]
            deadline = time.time() + 5
            while time.time() < deadline:
                state = self.client.get(f"/api/resource-governance/title-runs/{fresh_id}").json()["run"]
                if state["status"] == "ready":
                    break
                time.sleep(0.02)
            else:
                self.fail("fresh bulk preview did not finish")
        edited = {
            self.first: "批量确认的标题一",
            self.second: "批量确认并修改的标题二",
        }
        confirmed = self.client.post(
            f"/api/resource-governance/title-runs/{fresh_id}/items/bulk",
            json={
                "action": "confirm",
                "items": [{"resource_id": rid, "name": name} for rid, name in edited.items()],
            },
        )
        self.assertEqual(confirmed.status_code, 200, confirmed.text)
        self.assertEqual(
            {row["resource_id"]: row["confirmed_name"] for row in confirmed.json()["run"]["items"]},
            edited,
        )
        applied = self.client.post(f"/api/resource-governance/title-runs/{fresh_id}/apply", json={"resource_ids": [self.first, self.second]})
        self.assertEqual(applied.status_code, 200, applied.text)
        self.assertEqual(set(applied.json()["applied"]), {self.first, self.second})
        self.assertEqual(
            {row["id"]: row["name"] for row in self.db.execute("SELECT id, name FROM resources WHERE id IN (?, ?)", (self.first, self.second))},
            edited,
        )

    def test_preview_scan_excludes_manageable_but_invisible_resources(self):
        managed_only, _ = self.insert_resource(
            owner=self.alice, name="仅管理不可见", management_scope="public",
        )
        self.db.execute(
            "UPDATE resource_versions SET ppt_path = ? WHERE resource_id = ?",
            ("oss://test/managed-only.pptx", managed_only),
        )
        self.db.execute(
            "UPDATE resource_versions SET ppt_path = ? WHERE resource_id = ?",
            ("oss://test/foreign.pptx", self.foreign),
        )
        self.db.commit()
        self.current_user = self.bob

        def extract(ref):
            return {
                "oss://test/foreign.pptx": ["别人的素材"],
                "oss://test/managed-only.pptx": ["仅管理提取标题"],
            }[ref]

        with patch.object(service, "extract_titles_for_ref", side_effect=extract):
            started = self.client.post("/api/resource-governance/title-runs")
            self.assertEqual(started.status_code, 202, started.text)
            run_id = started.json()["run"]["id"]
            deadline = time.time() + 5
            while time.time() < deadline:
                run = self.client.get(f"/api/resource-governance/title-runs/{run_id}").json()["run"]
                if run["status"] == "ready":
                    break
                time.sleep(0.02)
        self.assertNotIn(managed_only, {row["resource_id"] for row in run["items"]})
        self.assertIn(self.foreign, {row["resource_id"] for row in run["items"]})

    def test_slow_extraction_releases_sqlite_writer_between_results(self):
        gate = threading.Event()
        original = self.fake_extract

        def slow_extract(ref):
            if ref == "oss://test/second.pptx":
                gate.wait(5)
            return original(ref)

        try:
            with patch.object(service, "extract_titles_for_ref", side_effect=slow_extract):
                started = self.client.post("/api/resource-governance/title-runs")
                self.assertEqual(started.status_code, 202, started.text)
                run_id = started.json()["run"]["id"]
                deadline = time.time() + 5
                while time.time() < deadline:
                    completed = self.db.execute(
                        "SELECT completed FROM resource_title_governance_runs WHERE id = ?", (run_id,),
                    ).fetchone()[0]
                    if completed >= 1:
                        break
                    time.sleep(0.02)
                self.assertGreaterEqual(completed, 1)
                other = sqlite3.connect(str(settings.db_path), timeout=1)
                try:
                    other.execute("PRAGMA busy_timeout = 500")
                    other.execute("UPDATE resources SET tags = tags WHERE id = ?", (self.first,))
                    other.commit()
                finally:
                    other.close()
                gate.set()
                deadline = time.time() + 5
                while time.time() < deadline:
                    state = self.client.get(f"/api/resource-governance/title-runs/{run_id}").json()["run"]
                    if state["status"] == "ready":
                        break
                    time.sleep(0.02)
                self.assertEqual(state["status"], "ready")
        finally:
            gate.set()

    def test_cannot_apply_another_users_run(self):
        run = self.run_preview()
        self.current_user = self.bob
        denied = self.client.post(f"/api/resource-governance/title-runs/{run['id']}/apply", json={"resource_ids": [self.first]})
        self.assertEqual(denied.status_code, 404, denied.text)
        self.assertEqual(self.client.get(f"/api/resource-governance/title-runs/{run['id']}").status_code, 404)

    def test_expired_worker_run_is_visible_as_failed_without_waiting_for_another_post(self):
        run = self.run_preview()
        run_id = run["id"]
        self.db.execute(
            """UPDATE resource_title_governance_runs
               SET status = 'running', worker_token = 'dead-worker', lease_until = '2000-01-01T00:00:00Z'
               WHERE id = ?""",
            (run_id,),
        )
        self.db.commit()
        latest = self.client.get("/api/resource-governance/title-runs/latest")
        self.assertEqual(latest.status_code, 200, latest.text)
        self.assertEqual(latest.json()["run"]["status"], "failed")
        self.assertIn("中断", latest.json()["run"]["error_message"])

    def test_queued_run_without_a_worker_is_rescheduled_when_polled(self):
        run = self.run_preview()
        run_id = run["id"]
        self.db.execute(
            "UPDATE resource_title_governance_runs SET status = 'queued', updated_at = ? WHERE id = ?",
            (service.now_iso(), run_id),
        )
        self.db.commit()
        with patch.object(service, "schedule_title_governance_run") as schedule:
            response = self.client.get("/api/resource-governance/title-runs/latest")
        self.assertEqual(response.status_code, 200, response.text)
        schedule.assert_called_once_with(run_id)

    def test_revoked_view_permission_redacts_a_previous_governance_result(self):
        run = self.run_preview()
        self.db.execute(
            "UPDATE resources SET owner_id = ?, visibility_scope = 'private' WHERE id = ?",
            (int(self.bob["id"]), self.first),
        )
        self.db.commit()
        reloaded = self.client.get(f"/api/resource-governance/title-runs/{run['id']}").json()["run"]
        item = next(row for row in reloaded["items"] if row["resource_id"] == self.first)
        self.assertEqual(item["status"], "permission_revoked")
        self.assertEqual(item["current_name"], "")
        self.assertEqual(item["extracted_title"], "")
        self.assertIsNone(item["preview_url"])


class TitleClassificationTests(unittest.TestCase):
    def test_review_flags_are_shared_with_the_cli_classifier(self):
        self.assertIn("sentence_like", service.title_flags("团队参与课题，发现管理瓶颈。"))
        self.assertIn("generic_title", service.title_flags("THANK YOU"))
        candidate = service.inspect_resource(
            {"resource_id": 1, "name": "旧名", "current_version": 1, "version_id": 2, "ppt_path": "p"},
            lambda ref: ["谢谢聆听"],
        )
        self.assertEqual(candidate["status"], service.READY)
        self.assertTrue(candidate["flags"])


if __name__ == "__main__":
    unittest.main()
