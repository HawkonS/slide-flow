"""OpenAI-compatible model discovery and chat completion behavior."""

import asyncio
import sqlite3
import time
import unittest
from unittest.mock import patch

import httpx

from app.config import CONFIG_META, DEFAULT_PROPERTIES, settings
from app.services import model_connections as model_connections_module
from app.services.model_connections import (
    ModelCallCancelled,
    ModelConnectionError,
    call_chat_completion,
    call_chat_completion_async,
    close_model_clients,
    is_aliyun_model_host,
    list_remote_models,
    model_defaults_to_thinking,
    serialize_connection,
    should_disable_thinking_by_default,
    upsert_connection,
)


class ModelDiscoveryTests(unittest.TestCase):
    def response(self, payload, status_code=200):
        return httpx.Response(status_code, json=payload, request=httpx.Request("GET", "https://models.example/v1/models"))

    @patch("app.services.model_connections.httpx.get")
    def test_accepts_openai_data_and_deduplicates_models(self, get):
        get.return_value = self.response({"data": [{"id": "vision-a", "owned_by": "one"}, {"id": "vision-a"}, "vision-b"]})

        models = list_remote_models("https://models.example/v1", "secret")

        self.assertEqual(models, [
            {"id": "vision-a", "owned_by": "one"},
            {"id": "vision-b", "owned_by": ""},
        ])
        get.assert_called_once()

    @patch("app.services.model_connections.httpx.get")
    def test_accepts_compatible_models_shapes(self, get):
        get.return_value = self.response({"models": [{"model": "vision-a"}]})
        self.assertEqual(list_remote_models("https://models.example/v1/models", "secret")[0]["id"], "vision-a")

        get.return_value = self.response(["vision-b"])
        self.assertEqual(list_remote_models("https://models.example/v1/chat/completions", "secret")[0]["id"], "vision-b")

    @patch("app.services.model_connections.httpx.get")
    def test_reports_authentication_failure_without_remote_body(self, get):
        get.return_value = self.response({"error": "bad key"}, 401)

        with self.assertRaisesRegex(ModelConnectionError, "鉴权失败"):
            list_remote_models("https://models.example/v1", "secret")


class ChatCompletionTests(unittest.TestCase):
    def response(self, payload, status_code=200, headers=None):
        return httpx.Response(
            status_code,
            json=payload,
            headers=headers,
            request=httpx.Request("POST", "https://models.example/v1/chat/completions"),
        )

    def completion(self, content, finish_reason="stop", **message_fields):
        return {
            "choices": [{
                "message": {"role": "assistant", "content": content, **message_fields},
                "finish_reason": finish_reason,
            }],
        }

    @patch("app.services.model_connections.httpx.post")
    def test_single_call_returns_content_with_reasoning_headroom(self, post):
        post.return_value = self.response(self.completion('{"tags":["A"]}'))

        content = call_chat_completion(
            "https://models.example/v1", "secret", "gpt-model", "data:image/jpeg;base64,AA", "prompt"
        )

        self.assertEqual(content, '{"tags":["A"]}')
        self.assertEqual(post.call_count, 1)
        self.assertEqual(post.call_args.kwargs["json"]["max_tokens"], 4096)
        self.assertEqual(post.call_args.kwargs["timeout"].read, 300.0)

    @patch("app.services.model_connections.httpx.post")
    def test_retries_with_larger_budget_when_reasoning_exhausts_tokens(self, post):
        post.side_effect = [
            self.response(self.completion("", finish_reason="length", reasoning_content="thinking...")),
            self.response(self.completion('{"tags":["A"]}')),
        ]

        content = call_chat_completion(
            "https://models.example/v1", "secret", "reasoning-model", "data:image/jpeg;base64,AA", "prompt"
        )

        self.assertEqual(content, '{"tags":["A"]}')
        self.assertEqual(post.call_count, 2)
        budgets = [call.kwargs["json"]["max_tokens"] for call in post.call_args_list]
        self.assertEqual(budgets, [4096, 8192])

    @patch("app.services.model_connections.httpx.post")
    def test_empty_content_without_length_truncation_raises_without_retry(self, post):
        post.return_value = self.response(self.completion("", finish_reason="stop"))

        with self.assertRaisesRegex(ModelConnectionError, "空结果"):
            call_chat_completion(
                "https://models.example/v1", "secret", "vision-model", "data:image/jpeg;base64,AA", "prompt"
            )
        self.assertEqual(post.call_count, 1)

    @patch("app.services.model_connections.httpx.post")
    def test_still_empty_after_retry_raises(self, post):
        post.return_value = self.response(self.completion("", finish_reason="length"))

        with self.assertRaisesRegex(ModelConnectionError, "空结果"):
            call_chat_completion(
                "https://models.example/v1", "secret", "reasoning-model", "data:image/jpeg;base64,AA", "prompt"
            )
        self.assertEqual(post.call_count, 2)

    @patch("app.services.model_connections.httpx.post")
    def test_can_disable_thinking_for_fast_vision_completion(self, post):
        post.return_value = self.response(self.completion('{"tags":["A"]}'))

        content = call_chat_completion(
            "https://bailian.example.com/compatible-mode/v1",
            "secret",
            "reasoning-model",
            "data:image/jpeg;base64,AA",
            "prompt",
            disable_thinking=True,
        )

        self.assertEqual(content, '{"tags":["A"]}')
        self.assertIs(post.call_args.kwargs["json"]["enable_thinking"], False)

    @patch("app.services.model_connections.httpx.post")
    def test_thinking_is_not_sent_by_default(self, post):
        post.return_value = self.response(self.completion('{"tags":["A"]}'))

        call_chat_completion(
            "https://models.example/v1", "secret", "gpt-model", "data:image/jpeg;base64,AA", "prompt"
        )

        self.assertNotIn("enable_thinking", post.call_args.kwargs["json"])

    @patch("app.services.model_connections.httpx.post")
    def test_nonempty_length_content_is_retried_before_returning(self, post):
        post.side_effect = [
            self.response(self.completion('{"tags":["A"', finish_reason="length")),
            self.response(self.completion('{"tags":["A"]}', finish_reason="stop")),
        ]

        content = call_chat_completion(
            "https://models.example/v1", "secret", "vision-model", "data:image/jpeg;base64,AA", "prompt"
        )

        self.assertEqual(content, '{"tags":["A"]}')
        self.assertEqual(post.call_count, 2)
        self.assertEqual(
            [call.kwargs["json"]["max_tokens"] for call in post.call_args_list],
            [4096, 8192],
        )

    @patch("app.services.model_connections.httpx.post")
    def test_nonempty_length_at_final_budget_is_a_truncation_error(self, post):
        post.return_value = self.response(
            self.completion('{"tags":["A"', finish_reason="length")
        )

        with self.assertRaisesRegex(ModelConnectionError, "截断"):
            call_chat_completion(
                "https://models.example/v1", "secret", "vision-model",
                "data:image/jpeg;base64,AA", "prompt",
            )
        self.assertEqual(post.call_count, 2)

    @patch("app.services.model_connections.time.sleep")
    @patch("app.services.model_connections.httpx.post")
    def test_transient_429_is_retried_with_retry_after(self, post, sleep):
        post.side_effect = [
            self.response({"error": {"code": "Throttling"}}, 429, {"Retry-After": "0"}),
            self.response(self.completion('{"tags":["A"]}'), 200),
        ]

        content = call_chat_completion(
            "https://models.example/v1", "secret", "vision-model",
            "data:image/jpeg;base64,AA", "prompt",
        )

        self.assertEqual(content, '{"tags":["A"]}')
        self.assertEqual(post.call_count, 2)
        sleep.assert_not_called()

    @patch("app.services.model_connections.time.sleep")
    @patch("app.services.model_connections.httpx.post")
    def test_persistent_429_keeps_safe_error_code_and_request_id(self, post, _sleep):
        post.return_value = self.response(
            {
                "error": {"code": "Throttling.AllocationQuota", "message": "slow down secret"},
                "request_id": "req-1234",
            },
            429,
            {"Retry-After": "0"},
        )

        with self.assertRaises(ModelConnectionError) as raised:
            call_chat_completion(
                "https://models.example/v1", "secret", "vision-model",
                "data:image/jpeg;base64,AA", "prompt",
            )
        self.assertEqual(post.call_count, 3)
        message = str(raised.exception)
        self.assertIn("HTTP 429", message)
        self.assertIn("Throttling.AllocationQuota", message)
        self.assertIn("req-1234", message)
        self.assertNotIn("secret", message)


class BailianThinkingDefaultsTests(unittest.TestCase):
    def test_bailian_hosts_and_default_thinking_models_are_detected(self):
        for base_url in (
            "https://dashscope.aliyuncs.com/compatible-mode/v1",
            "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
            "https://ws.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
            "https://ws-vpc.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
            "https://vpc-cn-beijing.dashscope.aliyuncs.com/compatible-mode/v1",
        ):
            with self.subTest(base_url=base_url):
                self.assertTrue(is_aliyun_model_host(base_url))
        for base_url in (
            "https://api.openai.com/v1",
            "https://bailian.example.com/compatible-mode/v1",
            "https://oss-cn-beijing.aliyuncs.com",
        ):
            with self.subTest(base_url=base_url):
                self.assertFalse(is_aliyun_model_host(base_url))
        for model in ("qwen3.5-plus", "qwen3.6-plus-2026-04-16", "qwen3.7-max", "qwen3.8-max-0902", "qwen4-max"):
            self.assertTrue(model_defaults_to_thinking(model))
        for model in ("qwen3-vl-plus", "qwen-plus", "gpt-model"):
            self.assertFalse(model_defaults_to_thinking(model))
        self.assertTrue(
            should_disable_thinking_by_default(
                "https://ws.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
                "qwen3.6-plus",
            )
        )
        self.assertFalse(
            should_disable_thinking_by_default(
                "https://api.openai.com/v1", "qwen3.6-plus"
            )
        )


class AiTaggingConfigTests(unittest.TestCase):
    def test_queue_and_timeout_config_are_wired_into_schema_and_settings(self):
        for key in (
            "app.ai_tagging_concurrency",
            "app.ai_tagging_timeout_seconds",
            "app.ai_tagging_deadline_seconds",
            "app.ai_tagging_lease_seconds",
        ):
            self.assertIn(key, CONFIG_META)
            self.assertIn(key, DEFAULT_PROPERTIES)
        self.assertEqual(DEFAULT_PROPERTIES["app.ai_tagging_concurrency"], "2")
        self.assertGreaterEqual(settings.ai_tagging_timeout_seconds, 300)
        self.assertGreaterEqual(
            settings.ai_tagging_deadline_seconds,
            settings.ai_tagging_timeout_seconds,
        )
        self.assertGreaterEqual(settings.ai_tagging_lease_seconds, 10)


class AsyncChatCompletionTests(unittest.IsolatedAsyncioTestCase):
    def completion(self, content, finish_reason="stop"):
        return {
            "choices": [{
                "message": {"role": "assistant", "content": content},
                "finish_reason": finish_reason,
            }],
        }

    async def asyncTearDown(self):
        await close_model_clients()

    async def test_async_client_is_cached_per_credentials(self):
        first = await model_connections_module._get_async_client(
            "https://ws.cn-beijing.maas.aliyuncs.com/compatible-mode/v1", "key-one"
        )
        again = await model_connections_module._get_async_client(
            "https://ws.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/", "key-one"
        )
        rotated = await model_connections_module._get_async_client(
            "https://ws.cn-beijing.maas.aliyuncs.com/compatible-mode/v1", "key-two"
        )
        self.assertIs(first, again)
        self.assertIsNot(first, rotated)

    async def test_async_client_reuses_connection_and_retries_429(self):
        calls = []
        request_id = "req-async-1"

        async def handler(request):
            calls.append(request)
            if len(calls) == 1:
                return httpx.Response(
                    429,
                    headers={"Retry-After": "0"},
                    json={
                        "error": {"code": "Throttling", "message": "slow down"},
                        "request_id": request_id,
                    },
                )
            return httpx.Response(200, json=self.completion('{"tags":["A"]}'))

        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        self.addAsyncCleanup(client.aclose)
        content = await call_chat_completion_async(
            "https://ws.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
            "key-one",
            "qwen3.6-plus",
            "data:image/jpeg;base64,AA",
            "prompt",
            client=client,
        )
        self.assertEqual(content, '{"tags":["A"]}')
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0].headers["authorization"], "Bearer key-one")

    async def test_async_client_reports_error_summary_after_retries_exhausted(self):
        calls = []

        async def handler(request):
            calls.append(request)
            return httpx.Response(
                503,
                headers={"Retry-After": "0", "x-request-id": "header-req-1"},
                json={"error": {"code": "ServiceUnavailable", "message": "busy"}},
            )

        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        self.addAsyncCleanup(client.aclose)
        with self.assertRaises(ModelConnectionError) as raised:
            await call_chat_completion_async(
                "https://ws.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
                "key-one",
                "qwen3.6-plus",
                "data:image/jpeg;base64,AA",
                "prompt",
                client=client,
            )
        self.assertEqual(len(calls), 3)
        self.assertIn("HTTP 503", str(raised.exception))
        self.assertIn("ServiceUnavailable", str(raised.exception))
        self.assertIn("header-req-1", str(raised.exception))

    async def test_async_cancel_aborts_inflight_request_and_client_stays_usable(self):
        started = asyncio.Event()
        calls = []

        async def handler(request):
            calls.append(request)
            if len(calls) == 1:
                started.set()
                await asyncio.sleep(30)
            return httpx.Response(200, json=self.completion('{"tags":["A"]}'))

        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        self.addAsyncCleanup(client.aclose)
        cancel = asyncio.Event()
        running = asyncio.create_task(
            call_chat_completion_async(
                "https://ws.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
                "key-one",
                "qwen3.6-plus",
                "data:image/jpeg;base64,AA",
                "prompt",
                deadline=time.monotonic() + 30,
                cancel_event=cancel,
                client=client,
            )
        )
        await asyncio.wait_for(started.wait(), timeout=1)
        before_cancel = time.monotonic()
        cancel.set()
        with self.assertRaises(ModelCallCancelled):
            await asyncio.wait_for(running, timeout=1)
        self.assertLess(time.monotonic() - before_cancel, 1)

        content = await call_chat_completion_async(
            "https://ws.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
            "key-one",
            "qwen3.6-plus",
            "data:image/jpeg;base64,AA",
            "prompt",
            deadline=time.monotonic() + 5,
            client=client,
        )
        self.assertEqual(content, '{"tags":["A"]}')


class ConnectionSettingsTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        self.addCleanup(self.db.close)
        self.db.execute(
            """
            CREATE TABLE model_connections (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL UNIQUE,
                base_url TEXT NOT NULL,
                api_key_ciphertext TEXT NOT NULL,
                model TEXT NOT NULL DEFAULT '',
                is_default INTEGER NOT NULL DEFAULT 0,
                disable_thinking INTEGER NOT NULL DEFAULT 0,
                created_by INTEGER,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
            """
        )

    def test_disable_thinking_round_trips_through_upsert(self):
        row = upsert_connection(
            self.db,
            name="百炼",
            base_url="https://bailian.example.com/compatible-mode/v1",
            api_key="secret",
            model="vision-model",
            created_by=1,
            is_default=True,
            disable_thinking=True,
        )

        self.assertTrue(serialize_connection(row)["disable_thinking"])

        row = upsert_connection(
            self.db,
            name="百炼",
            base_url="https://bailian.example.com/compatible-mode/v1",
            api_key=None,
            model="vision-model",
            created_by=1,
            connection_id=int(row["id"]),
            is_default=True,
            disable_thinking=False,
        )
        self.assertFalse(serialize_connection(row)["disable_thinking"])

    def test_new_bailian_default_thinking_model_starts_with_fast_mode(self):
        row = upsert_connection(
            self.db,
            name="百炼-默认快速",
            base_url="https://ws.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
            api_key="secret",
            model="qwen3.6-plus",
            created_by=1,
            disable_thinking=False,
        )
        self.assertTrue(serialize_connection(row)["disable_thinking"])

        # A later explicit PATCH (false) means the admin deliberately wants
        # thinking mode; the create default must not be re-applied.
        row = upsert_connection(
            self.db,
            name="百炼-默认快速",
            base_url="https://ws.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
            api_key=None,
            model="qwen3.6-plus",
            created_by=1,
            connection_id=int(row["id"]),
            disable_thinking=False,
        )
        self.assertFalse(serialize_connection(row)["disable_thinking"])

    def test_thinking_default_does_not_touch_third_party_or_vl_plus(self):
        third_party = upsert_connection(
            self.db,
            name="第三方",
            base_url="https://api.example.com/v1",
            api_key="secret",
            model="qwen3.6-plus",
            created_by=1,
            disable_thinking=False,
        )
        self.assertFalse(serialize_connection(third_party)["disable_thinking"])

        vl_plus = upsert_connection(
            self.db,
            name="百炼-qwen3-vl-plus",
            base_url="https://dashscope.aliyuncs.com/compatible-mode/v1",
            api_key="secret",
            model="qwen3-vl-plus",
            created_by=1,
            disable_thinking=False,
        )
        self.assertFalse(serialize_connection(vl_plus)["disable_thinking"])


if __name__ == "__main__":
    unittest.main()
