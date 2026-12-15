"""OpenAI-compatible model discovery and chat completion behavior."""

import sqlite3
import unittest
from unittest.mock import patch

import httpx

from app.services.model_connections import (
    ModelConnectionError,
    call_chat_completion,
    list_remote_models,
    serialize_connection,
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
    def response(self, payload, status_code=200):
        return httpx.Response(status_code, json=payload, request=httpx.Request("POST", "https://models.example/v1/chat/completions"))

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


if __name__ == "__main__":
    unittest.main()
