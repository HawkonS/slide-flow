from __future__ import annotations

import asyncio
import json
import sqlite3
import tempfile
import threading
import time
import unittest
import io
from pathlib import Path
from unittest.mock import AsyncMock, patch

from PIL import Image

from app.services import ai_tagging as ai_tagging_module
from app.services.ai_tagging import (
    TaggingConflictError,
    apply_tagging_result,
    claim_next_tagging_task,
    create_tagging_tasks,
)


class AiTaggingApplyTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        self.addCleanup(self.db.close)
        self.db.executescript(
            """
            CREATE TABLE resources (id INTEGER PRIMARY KEY, owner_id INTEGER, tags TEXT);
            INSERT INTO resources VALUES (10, 1, 'keep,remove');
            CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT UNIQUE, category TEXT, label TEXT, sort_order INTEGER, created_by INTEGER, created_at TEXT);
            INSERT INTO tags (id, name) VALUES (1, 'keep'), (2, 'remove'), (3, 'suggested'), (4, 'manual');
            CREATE TABLE resource_tags (resource_id INTEGER, tag_id INTEGER, position INTEGER);
            INSERT INTO resource_tags VALUES (10, 1, 0), (10, 2, 1);
            CREATE TABLE tasks (
                id INTEGER PRIMARY KEY,
                task_type TEXT,
                status TEXT,
                owner_id INTEGER,
                params TEXT DEFAULT '{}',
                progress INTEGER DEFAULT 0,
                total INTEGER DEFAULT 0,
                message TEXT,
                result_data TEXT,
                updated_at TEXT
            );
            INSERT INTO tasks (id, task_type, status, owner_id, result_data, updated_at)
            VALUES (20, 'ai_tagging', 'completed', 1, '{"target_type":"resource","target_id":10,"suggested_tags":["suggested"]}', '');
            """
        )
        self.user = {"id": 1, "role": "user"}

    def current_tags(self) -> list[str]:
        return [
            str(row["name"])
            for row in self.db.execute(
                "SELECT tags.name FROM resource_tags JOIN tags ON tags.id = resource_tags.tag_id WHERE resource_id = 10 ORDER BY position"
            )
        ]

    def test_final_tag_set_supports_removing_existing_and_adding_manual_tags(self):
        response = apply_tagging_result(
            self.db,
            self.user,
            20,
            ["suggested"],
            ["keep", "suggested", "manual"],
        )
        self.assertEqual(self.current_tags(), ["keep", "suggested", "manual"])
        self.assertEqual(response["tags"], ["keep", "suggested", "manual"])
        result = json.loads(self.db.execute("SELECT result_data FROM tasks WHERE id = 20").fetchone()[0])
        self.assertEqual(result["final_tags"], ["keep", "suggested", "manual"])

    def test_unknown_tag_in_final_set_is_rejected_without_changing_tags(self):
        with self.assertRaisesRegex(ValueError, "标签定义不存在"):
            apply_tagging_result(self.db, self.user, 20, [], ["keep", "unknown"])
        self.assertEqual(self.current_tags(), ["keep", "remove"])

    def test_legacy_request_still_appends_selected_suggestions(self):
        response = apply_tagging_result(self.db, self.user, 20, ["suggested"])
        self.assertEqual(response["tags"], ["keep", "remove", "suggested"])

    def test_final_tags_are_rejected_when_concurrent_tags_changed_baseline(self):
        self.db.execute(
            "UPDATE tasks SET result_data=? WHERE id=20",
            (
                json.dumps({
                    "target_type": "resource",
                    "target_id": 10,
                    "suggested_tags": ["suggested"],
                    "existing_tags": ["keep", "remove"],
                }),
            ),
        )
        self.db.execute("INSERT INTO resource_tags VALUES (10, 4, 2)")
        self.db.commit()

        with self.assertRaises(TaggingConflictError):
            apply_tagging_result(
                self.db, self.user, 20, ["suggested"], ["keep", "suggested"]
            )

        self.assertEqual(self.current_tags(), ["keep", "remove", "manual"])
        result = json.loads(self.db.execute("SELECT result_data FROM tasks WHERE id = 20").fetchone()[0])
        self.assertNotIn("tags_applied", result)

    def test_final_tags_are_allowed_when_baseline_is_unchanged(self):
        self.db.execute(
            "UPDATE tasks SET result_data=? WHERE id=20",
            (
                json.dumps({
                    "target_type": "resource",
                    "target_id": 10,
                    "suggested_tags": ["suggested"],
                    "existing_tags": ["keep", "remove"],
                }),
            ),
        )
        self.db.commit()

        response = apply_tagging_result(
            self.db, self.user, 20, ["suggested"], ["keep", "suggested"]
        )

        self.assertEqual(response["tags"], ["keep", "suggested"])
        self.assertEqual(self.current_tags(), ["keep", "suggested"])

    def test_tags_only_request_merges_against_current_not_stale_baseline(self):
        self.db.execute(
            "UPDATE tasks SET result_data=? WHERE id=20",
            (
                json.dumps({
                    "target_type": "resource",
                    "target_id": 10,
                    "suggested_tags": ["suggested"],
                    "existing_tags": ["keep", "remove"],
                }),
            ),
        )
        self.db.execute("INSERT INTO resource_tags VALUES (10, 4, 2)")
        self.db.commit()

        response = apply_tagging_result(self.db, self.user, 20, ["suggested"])

        self.assertEqual(response["tags"], ["keep", "remove", "manual", "suggested"])
        self.assertEqual(self.current_tags(), ["keep", "remove", "manual", "suggested"])

    def test_tagging_conflict_is_mapped_to_http_409(self):
        from app.routers.ai_tagging import _start_error

        self.assertEqual(
            _start_error(TaggingConflictError("标签已变化")).status_code, 409
        )

    def test_batch_start_creates_and_schedules_all_tasks_in_one_transaction(self):
        self.db.execute("INSERT INTO resources VALUES (11, 1, '')")
        connection = {"id": 7, "name": "默认连接", "model": "vision-model"}
        with (
            patch("app.services.ai_tagging.validate_resource_for_start") as validate,
            patch("app.services.ai_tagging.default_connection_row", return_value=connection),
            patch("app.services.ai_tagging.schedule_tagging_task") as schedule,
        ):
            items = create_tagging_tasks(self.db, self.user, [10, 11, 10])

        self.assertEqual([item["resource_id"] for item in items], [10, 11])
        self.assertEqual(validate.call_count, 2)
        self.assertEqual(schedule.call_count, 2)
        self.assertEqual(
            self.db.execute("SELECT COUNT(*) FROM tasks WHERE task_type = 'ai_tagging'").fetchone()[0],
            3,
        )

    def test_batch_apply_skips_applied_and_reports_other_failures(self):
        from app.services.ai_tagging import batch_apply_tagging_results

        self.db.execute("INSERT INTO resources VALUES (11, 1, '')")
        self.db.executemany(
            "INSERT INTO tasks (id, task_type, status, owner_id, result_data, updated_at) VALUES (?, ?, ?, ?, ?, '')",
            [
                (
                    21,
                    "ai_tagging",
                    "completed",
                    1,
                    '{"target_type":"resource","target_id":10,"suggested_tags":["suggested"],"tags_applied":true}',
                ),
                (
                    22,
                    "ai_tagging",
                    "pending",
                    1,
                    '{"target_type":"resource","target_id":11,"suggested_tags":["suggested"]}',
                ),
                (
                    23,
                    "ai_tagging",
                    "completed",
                    2,
                    '{"target_type":"resource","target_id":11,"suggested_tags":["suggested"]}',
                ),
            ],
        )
        self.db.commit()

        response = batch_apply_tagging_results(self.db, self.user, [20, 21, 22, 23, 99])

        self.assertEqual(response["applied"], 1)
        self.assertEqual(response["skipped"], 1)
        self.assertEqual(response["failed"], 3)
        self.assertEqual(self.current_tags(), ["keep", "remove", "suggested"])
        applied_result = json.loads(
            self.db.execute("SELECT result_data FROM tasks WHERE id = 20").fetchone()[0]
        )
        self.assertTrue(applied_result["tags_applied"])

    def test_batch_apply_does_not_expose_unexpected_error_text(self):
        from app.services.ai_tagging import batch_apply_tagging_results

        with patch(
            "app.services.ai_tagging.apply_tagging_result",
            side_effect=RuntimeError("sqlite failed at /srv/private/secret.db"),
        ):
            response = batch_apply_tagging_results(self.db, self.user, [20])

        self.assertEqual(response["applied"], 0)
        self.assertEqual(response["failed"], 1)
        self.assertEqual(
            response["errors"],
            [{"task_id": 20, "message": "写入标签失败，请稍后重试"}],
        )
        self.assertNotIn("secret", json.dumps(response, ensure_ascii=False))

    def test_apply_pending_only_targets_completed_unapplied_tasks(self):
        from app.services.ai_tagging import apply_pending_tagging_results

        self.db.executemany(
            "INSERT INTO tasks (id, task_type, status, owner_id, result_data, updated_at) VALUES (?, 'ai_tagging', ?, ?, ?, '')",
            [
                (21, "completed", 1, '{"target_type":"resource","target_id":10,"suggested_tags":["suggested"],"tags_applied":true}'),
                (22, "pending", 1, '{"target_type":"resource","target_id":10,"suggested_tags":["suggested"]}'),
            ],
        )
        self.db.commit()

        response = apply_pending_tagging_results(self.db, self.user)

        self.assertEqual(response["matched"], 1)
        self.assertEqual(response["applied"], 1)
        self.assertEqual(self.current_tags(), ["keep", "remove", "suggested"])


class ModelTagParserTests(unittest.TestCase):
    def test_parser_accepts_think_blocks_and_prose_around_json(self):
        self.assertEqual(
            ai_tagging_module._parse_model_tags(
                "<think>先判断图片内容</think>结果：{\"tags\":[\"A\"]}",
                {"A", "B"},
            ),
            ["A"],
        )
        self.assertEqual(
            ai_tagging_module._parse_model_tags(
                "```json\n{\"tags\":[\"A\"]}\n```", {"A", "B"}
            ),
            ["A"],
        )


class AiImageInputTests(unittest.TestCase):
    def test_data_url_is_bounded_to_the_tagging_edge(self):
        import base64

        image = Image.new("RGB", (2400, 1350), "white")
        data_url = ai_tagging_module._image_data_url(image)
        encoded = data_url.removeprefix("data:image/jpeg;base64,")
        with Image.open(io.BytesIO(base64.b64decode(encoded))) as decoded:
            self.assertLessEqual(max(decoded.size), ai_tagging_module._AI_IMAGE_MAX_EDGE)
            self.assertEqual(decoded.format, "JPEG")

    def test_oss_preview_requests_a_rendered_taggable_jpeg(self):
        source = io.BytesIO()
        Image.new("RGB", (1600, 900), "white").save(source, format="JPEG")
        with patch.object(
            ai_tagging_module.oss_storage,
            "read_bytes",
            return_value=source.getvalue(),
        ) as read_bytes:
            image = ai_tagging_module._load_oss_preview(
                "oss://bucket/resources/png/a.png"
            )

        self.assertEqual(image.size, (1600, 900))
        args, kwargs = read_bytes.call_args
        self.assertEqual(args[0], "oss://bucket/resources/png/a.png")
        self.assertIn("w_1568", kwargs["process"])
        self.assertIn("format,jpg", kwargs["process"])


QUEUE_SCHEMA = """
CREATE TABLE tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    owner_id INTEGER NOT NULL,
    params TEXT NOT NULL DEFAULT '{}',
    progress INTEGER NOT NULL DEFAULT 0,
    total INTEGER NOT NULL DEFAULT 0,
    message TEXT,
    result_data TEXT,
    error_message TEXT,
    created_at TEXT DEFAULT '',
    updated_at TEXT DEFAULT '',
    completed_at TEXT,
    lease_token TEXT,
    lease_until REAL
);
CREATE TABLE task_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER NOT NULL,
    task_id INTEGER,
    event_type TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at TEXT DEFAULT ''
);
"""


class AiQueueLeaseTests(unittest.TestCase):
    def setUp(self):
        self._tempdir = tempfile.TemporaryDirectory(prefix="slideflow-ai-queue-")
        self.addCleanup(self._tempdir.cleanup)
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        self.addCleanup(self.db.close)
        self.db.executescript(QUEUE_SCHEMA)
        self.db.executemany(
            "INSERT INTO tasks (id,task_type,status,owner_id,params) VALUES (?,?,?,?,?)",
            [
                (1, "ai_tagging", "pending", 1, '{"target_id":10}'),
                (2, "ai_tagging", "pending", 1, '{"target_id":11}'),
                (3, "feishu_sync", "pending", 1, "{}"),
            ],
        )
        self.db.commit()

    def test_two_claims_take_distinct_tasks_and_leave_other_types_alone(self):
        first = claim_next_tagging_task(self.db, now=1000, lease_seconds=60)
        second = claim_next_tagging_task(self.db, now=1000, lease_seconds=60)
        self.assertEqual([first["task_id"], second["task_id"]], [1, 2])
        self.assertIsNone(claim_next_tagging_task(self.db, now=1000, lease_seconds=60))
        first_row = self.db.execute("SELECT * FROM tasks WHERE id=1").fetchone()
        self.assertEqual(first_row["status"], "processing")
        self.assertEqual(first_row["lease_token"], first["lease_token"])
        self.assertAlmostEqual(first_row["lease_until"], 1060)
        self.assertEqual(
            self.db.execute("SELECT status FROM tasks WHERE id=3").fetchone()[0], "pending"
        )

    def test_expired_lease_is_reclaimed_and_old_owner_cannot_write(self):
        first = claim_next_tagging_task(self.db, now=1000, lease_seconds=60)
        second = claim_next_tagging_task(self.db, now=1061, lease_seconds=60)
        self.assertEqual(second["task_id"], first["task_id"])
        self.assertNotEqual(second["lease_token"], first["lease_token"])

        self.assertFalse(
            ai_tagging_module._task_update(
                self.db,
                1,
                1,
                lease_token=first["lease_token"],
                status="completed",
                message="stale",
            )
        )
        self.assertEqual(
            self.db.execute("SELECT status FROM tasks WHERE id=1").fetchone()[0],
            "processing",
        )
        self.assertTrue(
            ai_tagging_module._task_update(
                self.db,
                1,
                1,
                lease_token=second["lease_token"],
                status="completed",
                message="完成",
            )
        )
        row = self.db.execute("SELECT * FROM tasks WHERE id=1").fetchone()
        self.assertEqual(row["status"], "completed")
        self.assertIsNone(row["lease_token"])
        self.assertIsNone(row["lease_until"])

    def test_cancelled_task_cannot_be_revived_by_an_old_worker_lease(self):
        claim = claim_next_tagging_task(self.db, now=1000, lease_seconds=60)
        self.db.execute(
            "UPDATE tasks SET status='cancelled', lease_token=NULL, lease_until=NULL WHERE id=1"
        )
        self.db.commit()

        self.assertFalse(
            ai_tagging_module._task_update(
                self.db,
                1,
                1,
                lease_token=claim["lease_token"],
                status="completed",
                message="完成",
            )
        )
        self.assertEqual(
            self.db.execute("SELECT status FROM tasks WHERE id=1").fetchone()[0],
            "cancelled",
        )

    def test_worker_exit_release_requeues_for_another_claim(self):
        claim = claim_next_tagging_task(self.db, now=1000, lease_seconds=60)
        self.assertTrue(
            ai_tagging_module._release_ai_lease(self.db, 1, claim["lease_token"])
        )
        row = self.db.execute("SELECT * FROM tasks WHERE id=1").fetchone()
        self.assertEqual(row["status"], "pending")
        self.assertIsNone(row["lease_token"])
        self.assertIsNone(row["lease_until"])
        next_claim = claim_next_tagging_task(self.db, now=1000, lease_seconds=60)
        self.assertEqual(next_claim["task_id"], 1)
        self.assertNotEqual(next_claim["lease_token"], claim["lease_token"])

    def test_cancel_endpoint_uses_durable_status_and_clears_lease(self):
        from app.routers import tasks as tasks_router

        claim_next_tagging_task(self.db, now=1000, lease_seconds=60)
        result = tasks_router.cancel_task(
            task_id=1,
            user={"id": 99, "role": "admin"},
            db=self.db,
        )
        self.assertEqual(result["status"], "cancelled")
        row = self.db.execute("SELECT * FROM tasks WHERE id=1").fetchone()
        self.assertEqual(row["status"], "cancelled")
        self.assertIsNone(row["lease_token"])
        self.assertIsNone(row["lease_until"])

    def test_multiple_connections_claim_each_row_once(self):
        path = Path(self._tempdir.name) / "queue.sqlite"
        setup = sqlite3.connect(path)
        setup.executescript(QUEUE_SCHEMA)
        setup.executemany(
            "INSERT INTO tasks (task_type,status,owner_id,params) VALUES ('ai_tagging','pending',1,?)",
            [("{}",)] * 20,
        )
        setup.commit()
        setup.close()

        claimed: list[int] = []
        failures: list[BaseException] = []
        lock = threading.Lock()

        def worker() -> None:
            conn = sqlite3.connect(path, timeout=10)
            conn.row_factory = sqlite3.Row
            try:
                while True:
                    claim = claim_next_tagging_task(conn, now=time.time(), lease_seconds=60)
                    if claim is None:
                        break
                    with lock:
                        claimed.append(claim["task_id"])
            except BaseException as exc:
                with lock:
                    failures.append(exc)
            finally:
                conn.close()

        threads = [threading.Thread(target=worker) for _ in range(4)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=20)
        self.assertEqual(failures, [])
        self.assertEqual(len(claimed), 20)
        self.assertEqual(len(set(claimed)), 20)
        self.assertFalse(any(thread.is_alive() for thread in threads))


class AiQueueLoopTests(unittest.IsolatedAsyncioTestCase):
    async def test_loop_obeys_per_worker_concurrency_and_cancels_children(self):
        claims = [
            {"task_id": 1, "owner_id": 1, "params": "{}", "lease_token": "lease-1"},
            {"task_id": 2, "owner_id": 1, "params": "{}", "lease_token": "lease-2"},
            {"task_id": 3, "owner_id": 1, "params": "{}", "lease_token": "lease-3"},
        ]
        started: list[int] = []
        never = asyncio.Event()

        def fake_claim():
            return claims.pop(0) if claims else None

        async def fake_run(claim):
            started.append(claim["task_id"])
            await never.wait()

        with (
            patch.object(ai_tagging_module, "_claim_next_for_worker", side_effect=fake_claim),
            patch.object(ai_tagging_module, "_run_claimed_tagging_task", side_effect=fake_run),
            patch.object(ai_tagging_module.settings, "ai_tagging_concurrency", 2),
        ):
            queue = asyncio.create_task(ai_tagging_module.ai_tagging_queue_loop())
            for _ in range(100):
                if len(started) == 2:
                    break
                await asyncio.sleep(0.01)
            await asyncio.sleep(0.05)
            self.assertEqual(started, [1, 2])
            self.assertEqual(len(claims), 1)
            queue.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await queue


AUTO_APPLY_SCHEMA = """
CREATE TABLE users (id INTEGER PRIMARY KEY, role TEXT);
INSERT INTO users VALUES (1, 'user');
CREATE TABLE resources (
    id INTEGER PRIMARY KEY,
    owner_id INTEGER,
    tags TEXT,
    management_scope TEXT DEFAULT 'private',
    deleted_at TEXT
);
INSERT INTO resources (id, owner_id, tags) VALUES (10, 1, 'keep');
CREATE TABLE tags (
    id INTEGER PRIMARY KEY,
    name TEXT UNIQUE,
    category TEXT,
    label TEXT,
    sort_order INTEGER,
    created_by INTEGER,
    created_at TEXT
);
INSERT INTO tags (id, name, sort_order) VALUES (1, 'keep', 0), (2, 'suggested', 1);
CREATE TABLE resource_tags (resource_id INTEGER, tag_id INTEGER, position INTEGER);
INSERT INTO resource_tags VALUES (10, 1, 0);
"""


class AiTaggingAutoApplyTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self._tempdir = tempfile.TemporaryDirectory(prefix="slideflow-ai-auto-")
        self.addCleanup(self._tempdir.cleanup)
        self.path = Path(self._tempdir.name) / "worker.sqlite"
        db = sqlite3.connect(self.path)
        db.executescript(QUEUE_SCHEMA + AUTO_APPLY_SCHEMA)
        db.execute(
            "INSERT INTO tasks "
            "(id, task_type, status, owner_id, params, progress, total, message, lease_token, lease_until) "
            "VALUES (1, 'ai_tagging', 'processing', 1, '{\"target_id\":10}', 0, 1, '', 'lease-1', ?)",
            (time.time() + 60,),
        )
        db.commit()
        db.close()

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.path)
        db.row_factory = sqlite3.Row
        return db

    def _prepared(self) -> dict:
        return {
            "base_url": "http://model.invalid",
            "api_key": "test",
            "model": "vision-model",
            "image_data_url": "data:image/jpeg;base64,AA==",
            "prompt": "prompt",
            "disable_thinking": True,
            "allowed": {"keep", "suggested"},
            "connection_id": 1,
            "connection_name": "默认模型",
            "existing_tags": ["keep"],
        }

    async def _run_worker(self, auto_apply: bool):
        claim = {
            "task_id": 1,
            "owner_id": 1,
            "lease_token": "lease-1",
            "params": '{"target_id":10}',
        }
        with (
            patch.object(ai_tagging_module, "get_db", side_effect=self._connect),
            patch.object(ai_tagging_module, "_prepare_tagging_payload", return_value=self._prepared()),
            patch.object(
                ai_tagging_module,
                "call_chat_completion_async",
                new=AsyncMock(return_value='{"tags":["suggested"]}'),
            ),
            patch.object(ai_tagging_module.settings, "ai_tagging_auto_apply", auto_apply),
        ):
            await ai_tagging_module._run_claimed_tagging_task(claim)

    async def test_worker_writes_suggestions_and_marks_task_applied(self):
        await self._run_worker(True)

        db = self._connect()
        self.addCleanup(db.close)
        task = db.execute("SELECT * FROM tasks WHERE id = 1").fetchone()
        result = json.loads(task["result_data"])
        self.assertEqual(task["status"], "completed")
        self.assertTrue(result["tags_applied"])
        self.assertTrue(result["auto_applied"])
        self.assertEqual(result["applied_tags"], ["suggested"])
        self.assertEqual(result["final_tags"], ["keep", "suggested"])
        self.assertIn("自动写入 1 个标签", task["message"])
        self.assertEqual(
            [row["name"] for row in db.execute(
                "SELECT tags.name FROM resource_tags JOIN tags ON tags.id = resource_tags.tag_id "
                "WHERE resource_id = 10 ORDER BY position"
            )],
            ["keep", "suggested"],
        )

    async def test_worker_keeps_manual_confirmation_when_auto_apply_is_disabled(self):
        await self._run_worker(False)

        db = self._connect()
        self.addCleanup(db.close)
        task = db.execute("SELECT * FROM tasks WHERE id = 1").fetchone()
        result = json.loads(task["result_data"])
        self.assertEqual(task["status"], "completed")
        self.assertFalse(result["tags_applied"])
        self.assertNotIn("auto_applied", result)
        self.assertEqual(task["message"], "已生成标签建议")
        self.assertEqual(
            db.execute("SELECT tags FROM resources WHERE id = 10").fetchone()[0],
            "keep",
        )

    async def test_worker_completes_with_a_retryable_error_when_target_was_deleted(self):
        db = self._connect()
        db.execute("UPDATE resources SET deleted_at = '2026-12-16T10:05:00' WHERE id = 10")
        db.commit()
        db.close()

        await self._run_worker(True)

        db = self._connect()
        self.addCleanup(db.close)
        task = db.execute("SELECT * FROM tasks WHERE id = 1").fetchone()
        result = json.loads(task["result_data"])
        self.assertEqual(task["status"], "completed")
        self.assertFalse(result["tags_applied"])
        self.assertIn("不存在或已删除", result["apply_error"])
        self.assertEqual(task["message"], "已识别，但标签未自动写入，请人工确认")
        self.assertEqual(
            db.execute("SELECT tags FROM resources WHERE id = 10").fetchone()[0],
            "keep",
        )


if __name__ == "__main__":
    unittest.main()
