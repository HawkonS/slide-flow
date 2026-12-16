"""Encrypted OpenAI-compatible model connection storage and HTTP helpers."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import logging
import re
import sqlite3
import time
import weakref
from collections import OrderedDict
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Any
from urllib.parse import urlsplit, urlunsplit

import httpx
from cryptography.fernet import Fernet, InvalidToken

from app.config import settings
from app.db import now_iso

logger = logging.getLogger(__name__)

API_KEY_MASK = "********"
_MODEL_NAME_RE = re.compile(r"^[^\x00\r\n]{1,200}$")
_CHAT_MAX_TOKENS = 4096
_CHAT_MAX_TOKENS_RETRY = 8192
_TRANSIENT_MAX_RETRIES = 2
_TRANSIENT_RETRY_BASE_DELAY = 0.5
_ASYNC_CLIENT_CACHE_LIMIT = 8
_ALIYUN_DEFAULT_THINKING_RE = re.compile(
    r"^qwen(?:3[.-](?:[5-9]|\d{2,})(?:[.-]|$)|4(?:[.-]|$))"
)


class ModelConnectionError(RuntimeError):
    """A safe, user-facing model connection failure."""


class ModelCallCancelled(RuntimeError):
    """The caller cancelled an in-flight model request."""


class _RetryableModelResponseError(ModelConnectionError):
    """A bounded retry may succeed for this upstream HTTP failure."""

    def __init__(self, message: str, *, retry_after: float | None = None) -> None:
        super().__init__(message)
        self.retry_after = retry_after


def _cipher() -> Fernet:
    digest = hashlib.sha256(
        f"slide-flow-model-connection:{settings.secret_key}".encode("utf-8")
    ).digest()
    return Fernet(base64.urlsafe_b64encode(digest))


def encrypt_api_key(value: str) -> str:
    return _cipher().encrypt(value.encode("utf-8")).decode("ascii")


def decrypt_api_key(value: str) -> str:
    try:
        return _cipher().decrypt(value.encode("ascii")).decode("utf-8")
    except (InvalidToken, UnicodeDecodeError, ValueError) as exc:
        raise ModelConnectionError("模型连接密钥无法解密，请重新保存该连接") from exc


def normalize_base_url(value: str) -> str:
    raw = value.strip().rstrip("/")
    parts = urlsplit(raw)
    if parts.scheme not in {"http", "https"} or not parts.netloc:
        raise ModelConnectionError("模型地址必须是完整的 http 或 https 地址")
    if parts.username or parts.password:
        raise ModelConnectionError("模型地址不能包含用户名或密码")
    path = parts.path.rstrip("/")
    if path.endswith("/chat/completions"):
        path = path[: -len("/chat/completions")].rstrip("/")
    elif path.endswith("/models"):
        path = path[: -len("/models")].rstrip("/")
    return urlunsplit((parts.scheme, parts.netloc, path, "", ""))


def is_aliyun_model_host(base_url: str) -> bool:
    """Return whether an endpoint is an Alibaba Bailian/DashScope model host."""
    try:
        host = (urlsplit(base_url).hostname or "").lower()
    except ValueError:
        return False
    if not host.endswith(".aliyuncs.com"):
        return False
    return (
        "dashscope" in host
        or "bailian" in host
        or ".maas." in host
        or host.startswith("maas.")
    )


def model_defaults_to_thinking(model: str) -> bool:
    """Known Alibaba vision/text families that default to thinking mode."""
    return bool(_ALIYUN_DEFAULT_THINKING_RE.match(model.strip().lower()))


def should_disable_thinking_by_default(base_url: str, model: str) -> bool:
    """Avoid paying for default-off reasoning on Bailian's tagging path."""
    return is_aliyun_model_host(base_url) and model_defaults_to_thinking(model)


def _endpoint(base_url: str, suffix: str) -> str:
    return f"{normalize_base_url(base_url)}{suffix}"


def _headers(api_key: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {api_key}", "Accept": "application/json"}


def _clean_provider_text(value: Any, api_key: str) -> str:
    if value is None:
        return ""
    text = str(value)
    if api_key:
        text = text.replace(api_key, "***")
    text = "".join(char if char.isprintable() else " " for char in text)
    return " ".join(text.split())[:120]


def _provider_error_details(
    response: httpx.Response, api_key: str
) -> tuple[str, str, str]:
    raw_code: Any = None
    raw_message: Any = None
    raw_request_id: Any = None
    try:
        payload = response.json()
    except Exception:
        payload = None
    if isinstance(payload, dict):
        error = payload.get("error")
        if isinstance(error, dict):
            raw_code = error.get("code") or error.get("type")
            raw_message = error.get("message") or error.get("msg")
        elif isinstance(error, str):
            raw_message = error
        else:
            raw_code = payload.get("code") or payload.get("error_code")
            raw_message = payload.get("message") or payload.get("msg")
        raw_request_id = payload.get("request_id") or payload.get("requestId")
    request_id = _clean_provider_text(raw_request_id, api_key)
    if not request_id:
        for header in ("x-request-id", "x-dashscope-request-id", "request-id"):
            value = response.headers.get(header)
            if value:
                request_id = _clean_provider_text(value, api_key)
                break
    return (
        _clean_provider_text(raw_code, api_key)[:48],
        request_id[:64],
        _clean_provider_text(raw_message, api_key)[:64],
    )


def _retry_after_seconds(response: httpx.Response) -> float | None:
    raw = response.headers.get("retry-after")
    if not raw:
        return None
    try:
        seconds = float(raw.strip())
    except (TypeError, ValueError):
        try:
            when = parsedate_to_datetime(raw)
        except (TypeError, ValueError, OverflowError):
            return None
        if when.tzinfo is None:
            when = when.replace(tzinfo=timezone.utc)
        seconds = (when - datetime.now(timezone.utc)).total_seconds()
    if seconds != seconds:  # NaN
        return None
    return max(0.0, min(3600.0, seconds))


def _raise_for_http_status(response: httpx.Response, api_key: str) -> None:
    status = response.status_code
    if status < 400:
        return
    if status in {401, 403}:
        raise ModelConnectionError("模型服务鉴权失败，请检查 API Key")
    if status == 404:
        raise ModelConnectionError("模型服务不支持视觉对话接口或模型不存在")
    code, request_id, message = _provider_error_details(response, api_key)
    detail_parts: list[str] = []
    if code:
        detail_parts.append(f"错误码 {code}")
    if request_id:
        detail_parts.append(f"请求 ID {request_id}")
    if message:
        detail_parts.append(f"信息 {message}")
    detail = f"，{'，'.join(detail_parts)}" if detail_parts else ""
    error_message = f"模型标注请求失败（HTTP {status}{detail}）"
    if len(error_message) > 198:
        error_message = error_message[:197] + "…"
    if status in {408, 425, 429} or status >= 500:
        raise _RetryableModelResponseError(
            error_message, retry_after=_retry_after_seconds(response)
        )
    raise ModelConnectionError(error_message)


def _response_payload(response: httpx.Response) -> dict[str, Any]:
    try:
        payload = response.json()
        choices = payload["choices"]
    except (KeyError, TypeError, ValueError) as exc:
        raise ModelConnectionError("模型服务返回中缺少有效结果") from exc
    if not isinstance(choices, list) or not choices:
        raise ModelConnectionError("模型服务返回中缺少有效结果")
    return payload


def _httpx_timeout(seconds: float) -> httpx.Timeout:
    value = max(0.1, float(seconds))
    return httpx.Timeout(value, connect=max(0.1, min(10.0, value)))


def _retry_delay(retry_index: int, retry_after: float | None) -> float:
    if retry_after is not None:
        return max(0.0, retry_after)
    return min(8.0, _TRANSIENT_RETRY_BASE_DELAY * (2 ** retry_index))


def _build_completion_body(
    model: str,
    image_data_url: str,
    prompt: str,
    max_tokens: int,
    disable_thinking: bool,
) -> dict[str, Any]:
    body: dict[str, Any] = {
        "model": model,
        "temperature": 0,
        "max_tokens": max_tokens,
        "messages": [{
            "role": "user",
            "content": [
                {"type": "text", "text": prompt},
                {"type": "image_url", "image_url": {"url": image_data_url}},
            ],
        }],
    }
    if disable_thinking:
        # Alibaba Bailian compatible models accept enable_thinking=false
        # and then return the answer without hidden reasoning_content.
        body["enable_thinking"] = False
    return body


def list_remote_models(base_url: str, api_key: str) -> list[dict[str, Any]]:
    try:
        response = httpx.get(
            _endpoint(base_url, "/models"),
            headers=_headers(api_key),
            timeout=httpx.Timeout(15.0, connect=5.0),
            follow_redirects=False,
        )
    except httpx.TimeoutException as exc:
        raise ModelConnectionError("连接模型服务超时") from exc
    except httpx.HTTPError as exc:
        raise ModelConnectionError("无法连接模型服务") from exc
    if response.status_code in {401, 403}:
        raise ModelConnectionError("模型服务鉴权失败，请检查 API Key")
    if response.status_code >= 400:
        raise ModelConnectionError(f"模型服务返回错误（HTTP {response.status_code}）")
    try:
        payload = response.json()
    except ValueError as exc:
        raise ModelConnectionError("模型服务返回的数据格式不正确") from exc
    if isinstance(payload, list):
        raw_models = payload
    elif isinstance(payload, dict):
        raw_models = payload.get("data")
        if raw_models is None:
            raw_models = payload.get("models")
        if isinstance(raw_models, dict):
            raw_models = raw_models.get("data") or raw_models.get("models")
    else:
        raw_models = None
    if not isinstance(raw_models, list):
        raise ModelConnectionError("模型服务返回中缺少模型列表")
    models: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in raw_models:
        if isinstance(item, str):
            model_id = item.strip()
            record = {"id": model_id, "owned_by": ""}
        elif isinstance(item, dict):
            model_id = str(item.get("id") or item.get("model") or "").strip()
            record = {"id": model_id, "owned_by": str(item.get("owned_by") or "")}
        else:
            continue
        if model_id and model_id not in seen and _MODEL_NAME_RE.fullmatch(model_id):
            seen.add(model_id)
            models.append(record)
    return models


def _post_chat_completion(
    base_url: str,
    api_key: str,
    body: dict[str, Any],
    *,
    timeout_seconds: float,
) -> dict[str, Any]:
    try:
        response = httpx.post(
            _endpoint(base_url, "/chat/completions"),
            headers={**_headers(api_key), "Content-Type": "application/json"},
            json=body,
            timeout=_httpx_timeout(timeout_seconds),
            follow_redirects=False,
        )
    except httpx.TimeoutException as exc:
        raise ModelConnectionError("模型标注请求超时") from exc
    except httpx.HTTPError as exc:
        raise ModelConnectionError("无法连接模型服务") from exc
    _raise_for_http_status(response, api_key)
    return _response_payload(response)


# A process has one asyncio loop in production.  Keeping a cache per loop
# makes tests/reloads safe while still sharing keep-alive connections for the
# whole life of the worker.  The credential itself is part of the in-process
# key: rotating a key or changing a base URL can never reuse a client
# authenticated with the previous credential.  It is never persisted or logged.
_async_clients: weakref.WeakKeyDictionary = weakref.WeakKeyDictionary()


async def _get_async_client(base_url: str, api_key: str) -> httpx.AsyncClient:
    loop = asyncio.get_running_loop()
    cache = _async_clients.get(loop)
    if cache is None:
        cache = OrderedDict()
        _async_clients[loop] = cache
    key = (
        normalize_base_url(base_url),
        api_key,
    )
    client = cache.get(key)
    if client is not None and not client.is_closed:
        cache.move_to_end(key)
        return client
    if client is not None:
        cache.pop(key, None)
    while len(cache) >= _ASYNC_CLIENT_CACHE_LIMIT:
        _, stale_client = cache.popitem(last=False)
        try:
            await stale_client.aclose()
        except Exception:
            logger.warning("关闭旧模型 HTTP 连接池失败", exc_info=True)
    concurrency = max(1, int(settings.ai_tagging_concurrency))
    timeout_seconds = max(300.0, float(settings.ai_tagging_timeout_seconds))
    client = httpx.AsyncClient(
        follow_redirects=False,
        limits=httpx.Limits(
            max_connections=max(4, concurrency * 3),
            max_keepalive_connections=max(2, concurrency * 2),
            keepalive_expiry=60.0,
        ),
        timeout=_httpx_timeout(timeout_seconds),
    )
    cache[key] = client
    return client


async def close_model_clients() -> None:
    """Close pooled clients for the current worker event loop."""
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    cache = _async_clients.pop(loop, None)
    if not cache:
        return
    for client in cache.values():
        try:
            await client.aclose()
        except Exception:
            logger.warning("关闭模型 HTTP 连接池失败", exc_info=True)


async def _post_chat_completion_async(
    base_url: str,
    api_key: str,
    body: dict[str, Any],
    *,
    timeout_seconds: float,
    client: httpx.AsyncClient,
) -> dict[str, Any]:
    try:
        response = await client.post(
            _endpoint(base_url, "/chat/completions"),
            headers={**_headers(api_key), "Content-Type": "application/json"},
            json=body,
            timeout=_httpx_timeout(timeout_seconds),
            follow_redirects=False,
        )
    except httpx.TimeoutException as exc:
        raise ModelConnectionError("模型标注请求超时") from exc
    except httpx.HTTPError as exc:
        raise ModelConnectionError("无法连接模型服务") from exc
    _raise_for_http_status(response, api_key)
    return _response_payload(response)


async def _await_request(
    coroutine: Any,
    *,
    cancel_event: asyncio.Event | None,
    deadline: float,
) -> Any:
    """Await one HTTP request, periodically checking cancellation/deadline."""
    task = asyncio.ensure_future(coroutine)
    try:
        while True:
            if cancel_event is not None and cancel_event.is_set():
                raise ModelCallCancelled("任务已取消")
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise ModelConnectionError("模型标注请求超时")
            done, _ = await asyncio.wait({task}, timeout=min(0.25, remaining))
            if task in done:
                return task.result()
    except BaseException:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        raise


async def _sleep_for_retry(
    delay: float,
    *,
    cancel_event: asyncio.Event | None,
    deadline: float,
) -> None:
    target = time.monotonic() + max(0.0, delay)
    while True:
        if cancel_event is not None and cancel_event.is_set():
            raise ModelCallCancelled("任务已取消")
        now = time.monotonic()
        if now >= target:
            return
        if now >= deadline:
            raise ModelConnectionError("模型标注请求超时")
        wait = min(target - now, deadline - now, 0.25)
        try:
            if cancel_event is None:
                await asyncio.sleep(wait)
            else:
                await asyncio.wait_for(cancel_event.wait(), timeout=wait)
        except asyncio.TimeoutError:
            continue
        else:
            raise ModelCallCancelled("任务已取消")


def _chat_completion_content(payload: dict[str, Any]) -> tuple[str, str | None]:
    try:
        choice = payload["choices"][0]
        content = choice["message"]["content"]
    except (KeyError, IndexError, TypeError) as exc:
        raise ModelConnectionError("模型服务返回中缺少有效结果") from exc
    finish_reason = choice.get("finish_reason") if isinstance(choice, dict) else None
    if isinstance(content, list):
        content = "".join(
            str(item.get("text") or "") for item in content if isinstance(item, dict)
        )
    if not isinstance(content, str) or not content.strip():
        return "", finish_reason
    return content.strip(), finish_reason


def call_chat_completion(
    base_url: str,
    api_key: str,
    model: str,
    image_data_url: str,
    prompt: str,
    *,
    disable_thinking: bool = False,
    timeout_seconds: float | None = None,
    deadline: float | None = None,
) -> str:
    """Synchronous compatibility API. Production AI tagging uses the async one."""
    max_tokens = _CHAT_MAX_TOKENS
    transient_retries_left = _TRANSIENT_MAX_RETRIES
    request_timeout = (
        float(timeout_seconds)
        if timeout_seconds is not None
        else max(300.0, float(settings.ai_tagging_timeout_seconds))
    )
    if deadline is None:
        deadline = time.monotonic() + max(1.0, float(settings.ai_tagging_deadline_seconds))
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise ModelConnectionError("模型标注请求超时")
        body = _build_completion_body(
            model, image_data_url, prompt, max_tokens, disable_thinking
        )
        try:
            payload = _post_chat_completion(
                base_url,
                api_key,
                body,
                timeout_seconds=min(request_timeout, remaining),
            )
        except _RetryableModelResponseError as exc:
            if transient_retries_left <= 0:
                raise
            used_retries = _TRANSIENT_MAX_RETRIES - transient_retries_left
            delay = _retry_delay(used_retries, exc.retry_after)
            if time.monotonic() + delay >= deadline:
                raise
            if delay:
                time.sleep(delay)
            transient_retries_left -= 1
            continue
        content, finish_reason = _chat_completion_content(payload)
        if finish_reason == "length" and max_tokens < _CHAT_MAX_TOKENS_RETRY:
            # Reasoning models can spend the whole completion budget on
            # reasoning_content and finish with no answer text at all, or cut
            # an answer off mid-JSON.  Either way the first response is not a
            # usable result; retry once with the larger budget.
            logger.info(
                "Vision model %s hit max_tokens=%s with finish_reason=length; retrying with %s",
                model,
                max_tokens,
                _CHAT_MAX_TOKENS_RETRY,
            )
            max_tokens = _CHAT_MAX_TOKENS_RETRY
            continue
        if finish_reason == "length":
            if not content:
                raise ModelConnectionError("模型服务返回了空结果")
            raise ModelConnectionError("模型标注结果被截断，模型未返回完整回答")
        if content:
            return content
        raise ModelConnectionError("模型服务返回了空结果")


async def call_chat_completion_async(
    base_url: str,
    api_key: str,
    model: str,
    image_data_url: str,
    prompt: str,
    *,
    disable_thinking: bool = False,
    timeout_seconds: float | None = None,
    deadline: float | None = None,
    cancel_event: asyncio.Event | None = None,
    client: httpx.AsyncClient | None = None,
) -> str:
    """Async vision call with pooled connections and cooperative cancellation."""
    max_tokens = _CHAT_MAX_TOKENS
    transient_retries_left = _TRANSIENT_MAX_RETRIES
    request_timeout = (
        float(timeout_seconds)
        if timeout_seconds is not None
        else max(300.0, float(settings.ai_tagging_timeout_seconds))
    )
    if deadline is None:
        deadline = time.monotonic() + max(1.0, float(settings.ai_tagging_deadline_seconds))
    if client is None:
        client = await _get_async_client(base_url, api_key)
    while True:
        if cancel_event is not None and cancel_event.is_set():
            raise ModelCallCancelled("任务已取消")
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise ModelConnectionError("模型标注请求超时")
        body = _build_completion_body(
            model, image_data_url, prompt, max_tokens, disable_thinking
        )
        try:
            payload = await _await_request(
                _post_chat_completion_async(
                    base_url,
                    api_key,
                    body,
                    timeout_seconds=min(request_timeout, remaining),
                    client=client,
                ),
                cancel_event=cancel_event,
                deadline=deadline,
            )
        except _RetryableModelResponseError as exc:
            if transient_retries_left <= 0:
                raise
            used_retries = _TRANSIENT_MAX_RETRIES - transient_retries_left
            delay = _retry_delay(used_retries, exc.retry_after)
            if time.monotonic() + delay >= deadline:
                raise
            await _sleep_for_retry(
                delay, cancel_event=cancel_event, deadline=deadline
            )
            transient_retries_left -= 1
            continue
        content, finish_reason = _chat_completion_content(payload)
        if finish_reason == "length" and max_tokens < _CHAT_MAX_TOKENS_RETRY:
            logger.info(
                "Vision model %s hit max_tokens=%s with finish_reason=length; retrying with %s",
                model,
                max_tokens,
                _CHAT_MAX_TOKENS_RETRY,
            )
            max_tokens = _CHAT_MAX_TOKENS_RETRY
            continue
        if finish_reason == "length":
            if not content:
                raise ModelConnectionError("模型服务返回了空结果")
            raise ModelConnectionError("模型标注结果被截断，模型未返回完整回答")
        if content:
            return content
        raise ModelConnectionError("模型服务返回了空结果")


def connection_row(db: sqlite3.Connection, connection_id: int) -> sqlite3.Row:
    row = db.execute(
        "SELECT * FROM model_connections WHERE id = ?", (connection_id,)
    ).fetchone()
    if row is None:
        raise ModelConnectionError("模型连接不存在")
    return row


def default_connection_row(db: sqlite3.Connection) -> sqlite3.Row:
    row = db.execute(
        "SELECT * FROM model_connections ORDER BY is_default DESC, id LIMIT 1"
    ).fetchone()
    if row is None:
        raise ModelConnectionError("尚未配置可用的模型连接")
    if not row["model"]:
        raise ModelConnectionError("默认模型连接尚未选择模型")
    return row


def serialize_connection(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": int(row["id"]),
        "name": str(row["name"]),
        "base_url": str(row["base_url"]),
        "model": str(row["model"] or ""),
        "is_default": bool(row["is_default"]),
        "disable_thinking": bool(row["disable_thinking"]),
        "api_key_set": bool(row["api_key_ciphertext"]),
        "api_key": API_KEY_MASK if row["api_key_ciphertext"] else "",
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def set_default_connection(db: sqlite3.Connection, connection_id: int) -> None:
    db.execute("UPDATE model_connections SET is_default = 0")
    db.execute(
        "UPDATE model_connections SET is_default = 1 WHERE id = ?", (connection_id,)
    )


def upsert_connection(
    db: sqlite3.Connection,
    *,
    name: str,
    base_url: str,
    api_key: str | None,
    model: str,
    created_by: int,
    connection_id: int | None = None,
    is_default: bool = False,
    disable_thinking: bool = False,
) -> sqlite3.Row:
    clean_name = name.strip()
    if not clean_name or len(clean_name) > 100:
        raise ModelConnectionError("连接名称不能为空且不能超过 100 个字符")
    normalized_url = normalize_base_url(base_url)
    clean_model = model.strip()
    if len(clean_model) > 200 or (clean_model and not _MODEL_NAME_RE.fullmatch(clean_model)):
        raise ModelConnectionError("模型名称不合法")
    encrypted: str | None = None
    if api_key is not None and api_key.strip():
        if len(api_key) > 4000:
            raise ModelConnectionError("API Key 过长")
        encrypted = encrypt_api_key(api_key.strip())
    now = now_iso()
    is_new = connection_id is None
    if is_new:
        # New Bailian vision connections that default to thinking are created
        # with the fast tagging mode already selected.  This is only a create
        # default: a later admin PATCH can explicitly turn thinking back on.
        stored_disable_thinking = int(
            bool(disable_thinking)
            or should_disable_thinking_by_default(normalized_url, clean_model)
        )
        if encrypted is None:
            raise ModelConnectionError("新连接必须填写 API Key")
        try:
            cursor = db.execute(
                "INSERT INTO model_connections (name, base_url, api_key_ciphertext, model, is_default, disable_thinking, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (clean_name, normalized_url, encrypted, clean_model, int(is_default), stored_disable_thinking, created_by, now, now),
            )
        except sqlite3.IntegrityError as exc:
            raise ModelConnectionError("连接名称已存在") from exc
        connection_id = int(cursor.lastrowid)
    else:
        existing = connection_row(db, connection_id)
        try:
            db.execute(
                "UPDATE model_connections SET name=?, base_url=?, api_key_ciphertext=?, model=?, is_default=?, disable_thinking=?, updated_at=? WHERE id=?",
                (
                    clean_name,
                    normalized_url,
                    encrypted or existing["api_key_ciphertext"],
                    clean_model,
                    int(is_default),
                    int(disable_thinking),
                    now,
                    connection_id,
                ),
            )
        except sqlite3.IntegrityError as exc:
            raise ModelConnectionError("连接名称已存在") from exc
    if is_default:
        set_default_connection(db, connection_id)
    elif connection_id is not None and db.execute(
        "SELECT COUNT(*) FROM model_connections WHERE is_default = 1"
    ).fetchone()[0] == 0:
        set_default_connection(db, connection_id)
    return connection_row(db, connection_id)


def connection_credentials(row: sqlite3.Row) -> tuple[str, str, str]:
    return str(row["base_url"]), decrypt_api_key(str(row["api_key_ciphertext"])), str(row["model"] or "")
