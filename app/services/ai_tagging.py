"""Asynchronous image tagging with an OpenAI-compatible vision model."""

from __future__ import annotations

import asyncio
import base64
import io
import json
import logging
import re
import sqlite3
import time
import uuid
import weakref
from pathlib import Path
from typing import Any

from fastapi import HTTPException
from PIL import Image, UnidentifiedImageError

from app.config import settings
from app.core.oss import StorageConfigurationError, StorageUnavailableError, is_oss_ref
from app.core.oss import storage as oss_storage
from app.core.permissions import can_manage_resource
from app.core.task_events import append_task_event
from app.db import get_db, get_write_db, now_iso, release_db
from app.services.files import _resource_file_abs, materialization_scope
from app.services.model_connections import (
    ModelCallCancelled,
    ModelConnectionError,
    call_chat_completion_async,
    connection_credentials,
    default_connection_row,
)
from app.services.resources import _resource_row, _version_row
from app.services.tagging import entity_tag_names, parse_tag_names, set_entity_tags, validate_tag_names
from app.services.tasks.runtime import _ai_tagging_executor

logger = logging.getLogger(__name__)

_MODEL_RESPONSE_RE = re.compile(r"```(?:json)?\s*(.*?)\s*```", re.IGNORECASE | re.DOTALL)
_THINK_BLOCK_RE = re.compile(r"<think\b[^>]*>.*?</think\s*>", re.IGNORECASE | re.DOTALL)
_AI_QUEUE_WAKEUPS: weakref.WeakKeyDictionary = weakref.WeakKeyDictionary()
_AI_QUEUE_POLL_SECONDS = 0.5
_TASK_TERMINAL_STATUSES = {"completed", "failed", "cancelled"}
# One 32px visual token covers 1024 pixels for the current Qwen vision
# families. A 16:9 slide at 2200px needs about 2.7k image tokens; 1568px is
# still comfortably readable for tag classification and cuts that roughly in
# half. The OSS preview is produced by image processing so the server no
# longer downloads and decodes the full 4K PNG stored for normal previews.
_AI_IMAGE_MAX_EDGE = 1568
_AI_IMAGE_QUALITY = 86


class TaggingConflictError(RuntimeError):
    """The tags changed since the task captured its baseline."""


def _safe_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _task_update(
    db: sqlite3.Connection,
    task_id: int,
    owner_id: int,
    *,
    lease_token: str,
    status: str | None = None,
    message: str | None = None,
    progress: int | None = None,
    total: int | None = None,
    result_data: dict[str, Any] | None = None,
    params: dict[str, Any] | None = None,
    error_message: str | None = None,
) -> bool:
    """Update one claimed task; lost leases and cancellations cannot be overwritten."""
    fields = ["updated_at = strftime('%Y-%m-%dT%H:%M:%S','now','localtime')"]
    values: list[Any] = []
    if status is not None:
        fields.append("status = ?")
        values.append(status)
    if message is not None:
        fields.append("message = ?")
        values.append(message)
    if progress is not None:
        fields.append("progress = ?")
        values.append(progress)
    if total is not None:
        fields.append("total = ?")
        values.append(total)
    if result_data is not None:
        fields.append("result_data = ?")
        values.append(_safe_json(result_data))
    if params is not None:
        fields.append("params = ?")
        values.append(_safe_json(params))
    if error_message is not None:
        fields.append("error_message = ?")
        values.append(error_message)
    if status in _TASK_TERMINAL_STATUSES:
        fields.append("completed_at = strftime('%Y-%m-%dT%H:%M:%S','now','localtime')")
        fields.append("lease_token = NULL")
        fields.append("lease_until = NULL")
    values.extend([task_id, lease_token, owner_id])
    cursor = db.execute(
        f"UPDATE tasks SET {', '.join(fields)} "
        "WHERE id = ? AND lease_token = ? AND owner_id = ? AND status = 'processing'",
        values,
    )
    if cursor.rowcount != 1:
        # A cancellation/admin delete or another worker's reclaim won the race.
        # Never append an event for a write that did not happen.
        if db.in_transaction:
            db.rollback()
        return False
    payload: dict[str, Any] = {"type": "ai_tagging_progress", "task_id": task_id}
    if status is not None:
        payload["status"] = status
    if message is not None:
        payload["message"] = message
    if progress is not None:
        payload["progress"] = progress
    if total is not None:
        payload["total"] = total
    append_task_event(db, owner_id, payload)
    db.commit()
    return True


def _image_data_url(image: Image.Image, *, max_edge: int = _AI_IMAGE_MAX_EDGE) -> str:
    image = image.convert("RGB")
    if max(image.size) > max_edge:
        image.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)
    output = io.BytesIO()
    image.save(output, format="JPEG", quality=_AI_IMAGE_QUALITY, optimize=True)
    return "data:image/jpeg;base64," + base64.b64encode(output.getvalue()).decode("ascii")


def _load_image(path: Path) -> Image.Image:
    try:
        with Image.open(path) as image:
            image.load()
            return image.convert("RGB")
    except (FileNotFoundError, OSError, UnidentifiedImageError) as exc:
        raise ModelConnectionError("素材预览图不可用，请先确认该页面有有效预览图") from exc


def _load_oss_preview(ref: str, *, max_edge: int = _AI_IMAGE_MAX_EDGE) -> Image.Image:
    """Read an OSS-rendered JPEG preview instead of the full 4K PNG."""
    process = (
        f"image/resize,m_lfit,w_{max_edge},h_{max_edge}"
        f"/quality,q_90/format,jpg"
    )
    content = oss_storage.read_bytes(ref, process=process)
    try:
        with Image.open(io.BytesIO(content)) as image:
            image.load()
            return image.convert("RGB")
    except (OSError, UnidentifiedImageError) as exc:
        raise ModelConnectionError("素材预览图不可用，请先确认该页面有有效预览图") from exc


def _tag_prompt(db: sqlite3.Connection, *, context: str) -> str:
    rows = db.execute(
        "SELECT name, category, label FROM tags ORDER BY category, sort_order, id"
    ).fetchall()
    if not rows:
        raise ModelConnectionError("系统中尚未配置分类标签")
    options = [
        {"name": str(row["name"]), "category": str(row["category"]), "label": str(row["label"])}
        for row in rows
    ]
    return (
        "你是幻灯片素材标签助手。请根据图片内容，从给定的系统分类标签中选择最相关的标签。"
        "只能选择列表中的 name，不要创造新标签。最多返回 8 个标签；没有合适标签时返回空数组。"
        "只返回严格 JSON，格式为 {\"tags\":[\"标签name\"]}，不要 Markdown、解释或其他字段。\n"
        f"标注对象：{context}\n可选标签：{_safe_json(options)}"
    )


def _extract_model_json(content: str) -> Any:
    """Accept a fenced object, a leading <think> block, or prose around JSON."""
    cleaned = _THINK_BLOCK_RE.sub("", content).strip()
    candidates = [cleaned]
    fenced = _MODEL_RESPONSE_RE.search(cleaned)
    if fenced:
        candidates.insert(0, fenced.group(1).strip())
    for candidate in candidates:
        try:
            return json.loads(candidate)
        except (TypeError, ValueError):
            pass
    decoder = json.JSONDecoder()
    fallback: Any = None
    for candidate in candidates:
        for index, char in enumerate(candidate):
            if char not in "[{":
                continue
            try:
                value, _ = decoder.raw_decode(candidate, index)
            except (TypeError, ValueError):
                continue
            if isinstance(value, dict) and "tags" in value:
                return value
            if isinstance(value, list):
                return value
            if fallback is None:
                fallback = value
    if fallback is not None:
        return fallback
    raise ModelConnectionError("模型标注结果不是有效 JSON")


def _parse_model_tags(content: str, allowed: set[str]) -> list[str]:
    data = _extract_model_json(content)
    raw = data.get("tags") if isinstance(data, dict) else data
    if not isinstance(raw, list):
        raise ModelConnectionError("模型标注结果缺少 tags 数组")
    result: list[str] = []
    for item in raw:
        if not isinstance(item, str):
            continue
        tag = item.strip()
        if tag in allowed and tag not in result:
            result.append(tag)
        if len(result) >= 8:
            break
    return result


def _resource_input(db: sqlite3.Connection, resource_id: int, version_id: int | None) -> tuple[Image.Image, str, list[str]]:
    row = _resource_row(db, resource_id)
    version = _version_row(db, resource_id, version_id) if version_id else db.execute(
        "SELECT * FROM resource_versions WHERE resource_id = ? AND version_no = ?",
        (resource_id, row["current_version"]),
    ).fetchone()
    if version is None or not version["png_path"]:
        raise ModelConnectionError("素材当前版本没有预览图")
    stored_path = version["png_path"]
    image: Image.Image | None = None
    if is_oss_ref(stored_path):
        try:
            image = _load_oss_preview(stored_path)
        except (StorageConfigurationError, StorageUnavailableError):
            raise
        except Exception:
            # Older OSS buckets may not have image processing enabled. Keep
            # the original local representation as a compatible fallback.
            logger.warning(
                "AI 标注读取 OSS 缩略预览失败，回退下载原图: %s",
                stored_path,
                exc_info=True,
            )
    if image is None:
        path = _resource_file_abs(stored_path)
        if path is None or not path.exists():
            raise ModelConnectionError("素材预览图不存在")
        image = _load_image(path)
    return image, str(row["name"]), entity_tag_names(
        db, relation_table="resource_tags", entity_column="resource_id", entity_id=resource_id, fallback=row["tags"] or ""
    )


def _release_ai_lease(
    db: sqlite3.Connection,
    task_id: int,
    lease_token: str,
) -> bool:
    """Requeue a worker-interrupted task, or just clear its stale lease."""
    cursor = db.execute(
        "UPDATE tasks SET status = 'pending', message = '等待智能标注…', progress = 0, "
        "total = 1, error_message = NULL, result_data = NULL, completed_at = NULL, "
        "lease_token = NULL, lease_until = NULL, "
        "updated_at = strftime('%Y-%m-%dT%H:%M:%S','now','localtime') "
        "WHERE id = ? AND lease_token = ? AND status = 'processing'",
        (task_id, lease_token),
    )
    if cursor.rowcount == 1:
        db.commit()
        return True
    # The task may have been cancelled while this worker was exiting.  Clear
    # the old lease only if it is still ours; never touch a new owner's lease.
    cursor = db.execute(
        "UPDATE tasks SET lease_token = NULL, lease_until = NULL, "
        "updated_at = strftime('%Y-%m-%dT%H:%M:%S','now','localtime') "
        "WHERE id = ? AND lease_token = ? AND status IN ('pending','completed','failed','cancelled')",
        (task_id, lease_token),
    )
    if cursor.rowcount == 1:
        db.commit()
        return True
    if db.in_transaction:
        db.rollback()
    return False


def claim_next_tagging_task(
    db: sqlite3.Connection,
    *,
    now: float | None = None,
    lease_seconds: float | None = None,
) -> dict[str, Any] | None:
    """Atomically claim one pending or lease-expired AI task for this worker."""
    now_ts = time.time() if now is None else float(now)
    ttl = max(10.0, float(lease_seconds if lease_seconds is not None else settings.ai_tagging_lease_seconds))
    eligible = (
        "(status = 'pending' OR (status = 'processing' AND "
        "(lease_until IS NULL OR lease_until <= ?)))"
    )
    probe = db.execute(
        "SELECT id FROM tasks WHERE task_type = 'ai_tagging' AND " + eligible
        + " ORDER BY id LIMIT 1",
        (now_ts,),
    ).fetchone()
    if probe is None:
        return None
    db.execute("BEGIN IMMEDIATE")
    try:
        row = db.execute(
            "SELECT id, owner_id, params FROM tasks WHERE task_type = 'ai_tagging' AND "
            + eligible
            + " ORDER BY id LIMIT 1",
            (now_ts,),
        ).fetchone()
        if row is None:
            db.rollback()
            return None
        lease_token = f"ai-{uuid.uuid4().hex}"
        cursor = db.execute(
            "UPDATE tasks SET status = 'processing', lease_token = ?, lease_until = ?, "
            "message = '正在准备图片…', progress = 0, total = 1, error_message = NULL, "
            "result_data = NULL, completed_at = NULL, "
            "updated_at = strftime('%Y-%m-%dT%H:%M:%S','now','localtime') "
            "WHERE id = ? AND task_type = 'ai_tagging' AND " + eligible,
            (lease_token, now_ts + ttl, int(row["id"]), now_ts),
        )
        if cursor.rowcount != 1:
            db.rollback()
            return None
        db.commit()
        return {
            "task_id": int(row["id"]),
            "owner_id": int(row["owner_id"]),
            "params": row["params"],
            "lease_token": lease_token,
        }
    except Exception:
        if db.in_transaction:
            db.rollback()
        raise


def _claim_next_for_worker() -> dict[str, Any] | None:
    db = get_write_db()
    try:
        return claim_next_tagging_task(db)
    finally:
        release_db(db, readonly=False)


def _prepare_tagging_payload(
    task_id: int,
    lease_token: str,
    params: dict[str, Any],
) -> dict[str, Any]:
    """Load and encode one image outside the event loop."""
    db = get_db()
    try:
        current = db.execute(
            "SELECT status, lease_token FROM tasks WHERE id = ? AND task_type = 'ai_tagging'",
            (task_id,),
        ).fetchone()
        if (
            current is None
            or str(current["status"]) != "processing"
            or str(current["lease_token"] or "") != lease_token
        ):
            raise ModelCallCancelled("任务已取消或租约已失效")
        connection = db.execute(
            "SELECT * FROM model_connections WHERE id = ?", (params["connection_id"],)
        ).fetchone()
        if connection is None:
            raise ModelConnectionError("模型连接已被删除")
        base_url, api_key, model = connection_credentials(connection)
        with materialization_scope():
            image, context, existing_tags = _resource_input(
                db, int(params["target_id"]), params.get("version_id")
            )
            prompt = _tag_prompt(db, context=context)
            allowed = {
                str(item["name"])
                for item in db.execute("SELECT name FROM tags").fetchall()
            }
            image_data_url = _image_data_url(image)
        return {
            "base_url": base_url,
            "api_key": api_key,
            "model": model,
            "image_data_url": image_data_url,
            "prompt": prompt,
            "allowed": allowed,
            "existing_tags": existing_tags,
            "connection_id": int(connection["id"]),
            "connection_name": str(connection["name"]),
            "disable_thinking": bool(connection["disable_thinking"]),
        }
    finally:
        db.close()


async def _monitor_ai_lease(
    db: sqlite3.Connection,
    task_id: int,
    lease_token: str,
    abort_event: asyncio.Event,
) -> None:
    """Poll cancellation and keep the lease alive while the model is working."""
    ttl = max(10.0, float(settings.ai_tagging_lease_seconds))
    heartbeat_every = max(1.0, ttl / 3)
    now_mono = time.monotonic()
    next_heartbeat = now_mono + heartbeat_every
    lease_deadline = now_mono + ttl
    while not abort_event.is_set():
        try:
            await asyncio.wait_for(abort_event.wait(), timeout=0.5)
            return
        except asyncio.TimeoutError:
            pass
        if time.monotonic() > lease_deadline:
            abort_event.set()
            return
        try:
            row = db.execute(
                "SELECT status, lease_token FROM tasks WHERE id = ?", (task_id,)
            ).fetchone()
        except sqlite3.Error:
            if db.in_transaction:
                db.rollback()
            logger.warning("读取 AI 标注任务租约失败: task=%s", task_id, exc_info=True)
            continue
        if (
            row is None
            or str(row["status"]) != "processing"
            or str(row["lease_token"] or "") != lease_token
        ):
            # Cancelled/deleted, or another worker rightly reclaimed an
            # expired lease after our heartbeat was lost.
            abort_event.set()
            return
        if time.monotonic() < next_heartbeat:
            continue
        try:
            cursor = db.execute(
                "UPDATE tasks SET lease_until = ?, "
                "updated_at = strftime('%Y-%m-%dT%H:%M:%S','now','localtime') "
                "WHERE id = ? AND lease_token = ? AND status = 'processing'",
                (time.time() + ttl, task_id, lease_token),
            )
            if cursor.rowcount != 1:
                if db.in_transaction:
                    db.rollback()
                abort_event.set()
                return
            db.commit()
        except sqlite3.Error:
            if db.in_transaction:
                db.rollback()
            logger.warning("AI 标注任务租约续期失败: task=%s", task_id, exc_info=True)
            continue
        now_mono = time.monotonic()
        lease_deadline = now_mono + ttl
        next_heartbeat = now_mono + heartbeat_every


async def _run_claimed_tagging_task(claim: dict[str, Any]) -> None:
    task_id = int(claim["task_id"])
    owner_id = int(claim["owner_id"])
    lease_token = str(claim["lease_token"])
    db = get_db()
    abort_event = asyncio.Event()
    monitor = asyncio.create_task(
        _monitor_ai_lease(db, task_id, lease_token, abort_event),
        name=f"ai-tagging-lease-{task_id}",
    )
    try:
        params = json.loads(claim["params"] or "{}")
        prepared = await asyncio.get_running_loop().run_in_executor(
            _ai_tagging_executor,
            _prepare_tagging_payload,
            task_id,
            lease_token,
            params,
        )
        if abort_event.is_set():
            return
        if not _task_update(
            db,
            task_id,
            owner_id,
            lease_token=lease_token,
            message="正在请求视觉模型…",
            progress=0,
            total=1,
        ):
            return
        deadline = time.monotonic() + max(
            1.0, float(settings.ai_tagging_deadline_seconds)
        )
        content = await call_chat_completion_async(
            prepared["base_url"],
            prepared["api_key"],
            prepared["model"],
            prepared["image_data_url"],
            prepared["prompt"],
            disable_thinking=prepared["disable_thinking"],
            timeout_seconds=max(300.0, float(settings.ai_tagging_timeout_seconds)),
            deadline=deadline,
            cancel_event=abort_event,
        )
        if abort_event.is_set():
            return
        suggestions = _parse_model_tags(content, prepared["allowed"])
        result = {
            "target_type": "resource",
            "target_id": int(params["target_id"]),
            "connection_id": prepared["connection_id"],
            "connection_name": prepared["connection_name"],
            "model": prepared["model"],
            "suggested_tags": suggestions,
            "existing_tags": prepared["existing_tags"],
            "tags_applied": False,
        }
        message = "已生成标签建议"
        if settings.ai_tagging_auto_apply:
            # Flush the tag write and the task completion in one transaction.
            # If another worker reclaimed the lease, _task_update rolls back
            # both, so a stale worker can never change resource tags.
            owns_transaction = not db.in_transaction
            if owns_transaction:
                db.execute("BEGIN IMMEDIATE")
            try:
                apply_error = _auto_apply_tagging_result(
                    db,
                    owner_id=owner_id,
                    target_id=int(params["target_id"]),
                    result=result,
                )
            except Exception as exc:
                if db.in_transaction:
                    db.rollback()
                logger.warning("AI 标注自动写入标签失败: task=%s", task_id, exc_info=True)
                for key in ("tags_applied", "applied_tags", "final_tags", "auto_applied"):
                    result.pop(key, None)
                result["apply_error"] = "标签自动写入失败，请人工确认或重试"
                message = "已识别，但标签自动写入失败，请人工确认"
            else:
                if apply_error:
                    result["apply_error"] = apply_error
                    message = "已识别，但标签未自动写入，请人工确认"
                elif result.get("tags_applied"):
                    result["auto_applied"] = True
                    applied_count = len(result.get("applied_tags") or [])
                    message = (
                        f"已识别并自动写入 {applied_count} 个标签"
                        if applied_count
                        else "已识别，无需新增标签"
                    )
        _task_update(
            db,
            task_id,
            owner_id,
            lease_token=lease_token,
            status="completed",
            message=message,
            progress=1,
            total=1,
            result_data=result,
        )
    except ModelCallCancelled:
        return
    except ModelConnectionError as exc:
        if not abort_event.is_set():
            _task_update(
                db,
                task_id,
                owner_id,
                lease_token=lease_token,
                status="failed",
                message="智能标注失败",
                error_message=str(exc),
            )
    except asyncio.CancelledError:
        # Worker shutdown: the finally block puts the task back into pending
        # with its lease cleared so a surviving/successor worker can claim it.
        raise
    except Exception:
        logger.exception("AI tagging task failed: %s", task_id)
        if not abort_event.is_set():
            _task_update(
                db,
                task_id,
                owner_id,
                lease_token=lease_token,
                status="failed",
                message="智能标注失败",
                error_message="智能标注失败，请稍后重试",
            )
    finally:
        monitor.cancel()
        await asyncio.gather(monitor, return_exceptions=True)
        try:
            try:
                _release_ai_lease(db, task_id, lease_token)
            except Exception:
                # The lease will expire and be reclaimed; shutdown must not
                # replace the task's CancelledError with a cleanup error.
                logger.exception("释放 AI 标注任务租约失败: task=%s", task_id)
        finally:
            db.close()


def schedule_tagging_task(task_id: int) -> None:
    """Wake the local queue; the durable pending row is the source of truth."""
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    event = _AI_QUEUE_WAKEUPS.get(loop)
    if event is not None:
        event.set()


async def ai_tagging_queue_loop() -> None:
    """Per-worker dispatcher: durable DB claims + lease renewal/reclaim."""
    loop = asyncio.get_running_loop()
    wakeup = asyncio.Event()
    _AI_QUEUE_WAKEUPS[loop] = wakeup
    running: set[asyncio.Task[Any]] = set()

    def _done(task: asyncio.Task[Any]) -> None:
        running.discard(task)
        if not task.cancelled():
            exc = task.exception()
            if exc is not None:
                logger.error(
                    "AI tagging worker task failed",
                    exc_info=(type(exc), exc, exc.__traceback__),
                )
        wakeup.set()

    try:
        while True:
            try:
                concurrency = max(1, int(settings.ai_tagging_concurrency))
                while len(running) < concurrency:
                    claim = await asyncio.to_thread(_claim_next_for_worker)
                    if claim is None:
                        break
                    task = asyncio.create_task(
                        _run_claimed_tagging_task(claim),
                        name=f"ai-tagging-{claim['task_id']}",
                    )
                    running.add(task)
                    task.add_done_callback(_done)
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("AI tagging queue claim failed")
                await asyncio.sleep(1.0)
                continue
            try:
                await asyncio.wait_for(wakeup.wait(), timeout=_AI_QUEUE_POLL_SECONDS)
            except asyncio.TimeoutError:
                pass
            wakeup.clear()
    finally:
        _AI_QUEUE_WAKEUPS.pop(loop, None)
        for task in list(running):
            task.cancel()
        if running:
            await asyncio.gather(*running, return_exceptions=True)


def validate_resource_for_start(
    db: sqlite3.Connection,
    user: sqlite3.Row,
    resource_id: int,
    version_id: int | None = None,
) -> None:
    row = _resource_row(db, resource_id)
    if not can_manage_resource(db, row, user):
        raise PermissionError("无素材管理权限")
    if version_id is not None:
        _version_row(db, resource_id, version_id)


def _insert_tagging_task(
    db: sqlite3.Connection,
    user: sqlite3.Row,
    connection: sqlite3.Row,
    resource_id: int,
    version_id: int | None = None,
) -> int:
    params = {
        "target_type": "resource",
        "target_id": int(resource_id),
        "version_id": int(version_id) if version_id else None,
        "connection_id": int(connection["id"]),
        "connection_name": str(connection["name"]),
        "model": str(connection["model"]),
        "owner_id": int(user["id"]),
    }
    cursor = db.execute(
        "INSERT INTO tasks (task_type, status, owner_id, params, progress, total, message) VALUES ('ai_tagging', 'pending', ?, ?, 0, 1, '等待智能标注…')",
        (int(user["id"]), _safe_json(params)),
    )
    return int(cursor.lastrowid)


def create_tagging_task(db: sqlite3.Connection, user: sqlite3.Row, resource_id: int, version_id: int | None = None) -> int:
    validate_resource_for_start(db, user, resource_id, version_id)
    connection = default_connection_row(db)
    task_id = _insert_tagging_task(db, user, connection, resource_id, version_id)
    db.commit()
    schedule_tagging_task(task_id)
    return task_id


def create_tagging_tasks(
    db: sqlite3.Connection,
    user: sqlite3.Row,
    resource_ids: list[int],
) -> list[dict[str, int]]:
    ids = list(dict.fromkeys(int(resource_id) for resource_id in resource_ids))
    if not ids:
        raise ValueError("请选择至少一个素材")
    if len(ids) > 1000:
        raise ValueError("单次最多识别 1000 个素材")
    for resource_id in ids:
        validate_resource_for_start(db, user, resource_id)
    connection = default_connection_row(db)
    task_items = [
        {
            "resource_id": resource_id,
            "task_id": _insert_tagging_task(db, user, connection, resource_id),
        }
        for resource_id in ids
    ]
    db.commit()
    for item in task_items:
        schedule_tagging_task(item["task_id"])
    return task_items


def _error_text(exc: Exception) -> str:
    # Batch results are returned to the caller one error at a time.  Never echo
    # arbitrary exception text there: unexpected database or filesystem errors
    # can include internal paths or SQL.  Keep only fixed, user-facing messages.
    if isinstance(exc, HTTPException):
        if exc.status_code == 404:
            return "目标素材或版本不存在"
        if exc.status_code == 403:
            return "无权操作该素材"
        return "写入标签失败，请稍后重试"
    if isinstance(exc, TaggingConflictError):
        return "标签已在识别期间发生变化，请重新识别或重试"
    if isinstance(exc, PermissionError):
        return "无权执行此操作"
    if isinstance(exc, LookupError):
        return "标注任务不存在"
    if isinstance(exc, ValueError):
        return "标注任务内容不符合要求，无法写入"
    return "写入标签失败，请稍后重试"


def _apply_suggestions_to_resource(
    db: sqlite3.Connection,
    *,
    target_id: int,
    result: dict[str, Any],
    selected_tags: list[str],
    final_tags: list[str] | None,
    created_by: int | None,
) -> dict[str, Any]:
    """Merge confirmed suggestions into the resource's current tags.

    The caller owns the transaction and must have checked that the task /
    request is allowed to write this resource.
    """
    suggestions = set(result.get("suggested_tags") or [])
    current_definitions = {
        str(item["name"]) for item in db.execute("SELECT name FROM tags").fetchall()
    }
    selected = [
        tag
        for tag in parse_tag_names(selected_tags)
        if tag in suggestions and tag in current_definitions
    ]
    existing = entity_tag_names(
        db, relation_table="resource_tags", entity_column="resource_id", entity_id=target_id
    )
    if final_tags is not None and "existing_tags" in result and result.get("existing_tags") is not None:
        raw_baseline = result.get("existing_tags")
        baseline = [
            item for item in raw_baseline
            if isinstance(item, str) and item.strip()
        ] if isinstance(raw_baseline, list) else None
        if baseline is not None and [item.strip() for item in baseline] != existing:
            raise TaggingConflictError(
                "标签已在识别期间发生变化，请重新识别或仅提交本次新增的建议标签"
            )
    if final_tags is None:
        merged = list(dict.fromkeys([*existing, *selected]))
    else:
        merged = validate_tag_names(final_tags)
        unknown = [tag for tag in merged if tag not in current_definitions]
        if unknown:
            raise ValueError(f"标签定义不存在：{'、'.join(unknown[:5])}")
        selected = [tag for tag in selected if tag in merged]
    set_entity_tags(
        db,
        relation_table="resource_tags",
        entity_column="resource_id",
        entity_id=target_id,
        names=merged,
        cache_table="resources",
        created_by=created_by,
    )
    result.update({"tags_applied": True, "applied_tags": selected, "final_tags": merged})
    return {"tags": merged, "applied_tags": selected}


def _auto_apply_tagging_result(
    db: sqlite3.Connection,
    *,
    owner_id: int,
    target_id: int,
    result: dict[str, Any],
) -> str | None:
    """Apply a completed worker's suggestions, or return a readable reason."""
    resource = db.execute("SELECT * FROM resources WHERE id = ?", (target_id,)).fetchone()
    if resource is None or (
        "deleted_at" in resource.keys() and resource["deleted_at"]
    ):
        return "目标素材不存在或已删除"
    owner = db.execute("SELECT * FROM users WHERE id = ?", (owner_id,)).fetchone()
    if owner is None or not can_manage_resource(db, resource, owner):
        return "当前用户已无素材管理权限"
    _apply_suggestions_to_resource(
        db,
        target_id=target_id,
        result=result,
        selected_tags=list(result.get("suggested_tags") or []),
        final_tags=None,
        created_by=owner_id,
    )
    return None


def apply_tagging_result(
    db: sqlite3.Connection,
    user: sqlite3.Row,
    task_id: int,
    selected_tags: list[str],
    final_tags: list[str] | None = None,
) -> dict[str, Any]:
    row = db.execute("SELECT * FROM tasks WHERE id = ? AND task_type = 'ai_tagging'", (task_id,)).fetchone()
    if row is None:
        raise LookupError("标注任务不存在")
    if int(row["owner_id"]) != int(user["id"]) and str(user["role"]) not in {"admin", "system_admin"}:
        raise PermissionError("无权操作此标注任务")
    if row["status"] != "completed":
        raise ValueError("标注任务尚未完成")
    result = json.loads(row["result_data"] or "{}")
    target_type = str(result.get("target_type") or "")
    target_id = int(result.get("target_id") or 0)
    if target_type != "resource":
        raise ValueError("当前仅支持单页素材智能标注")
    validate_resource_for_start(db, user, target_id)
    owns_transaction = not db.in_transaction
    if owns_transaction:
        # Serialize the baseline check and the replacement.  Without this an
        # editor can add a tag between our SELECT and DELETE, only for this
        # confirmation to remove it again.
        db.execute("BEGIN IMMEDIATE")
    try:
        response = _apply_suggestions_to_resource(
            db,
            target_id=target_id,
            result=result,
            selected_tags=selected_tags,
            final_tags=final_tags,
            created_by=int(user["id"]),
        )
        db.execute(
            "UPDATE tasks SET result_data = ?, updated_at = ? WHERE id = ?",
            (_safe_json(result), now_iso(), task_id),
        )
        db.commit()
        return response
    except Exception:
        if owns_transaction and db.in_transaction:
            db.rollback()
        raise


def batch_apply_tagging_results(
    db: sqlite3.Connection,
    user: sqlite3.Row,
    task_ids: list[int],
) -> dict[str, Any]:
    """Apply every selected completed task's suggestions, preserving tag order."""
    applied = 0
    skipped = 0
    errors: list[dict[str, Any]] = []
    for task_id in list(dict.fromkeys(int(value) for value in task_ids)):
        row = db.execute(
            "SELECT * FROM tasks WHERE id = ? AND task_type = 'ai_tagging'",
            (task_id,),
        ).fetchone()
        if row is None:
            errors.append({"task_id": task_id, "message": "标注任务不存在"})
            continue
        if int(row["owner_id"]) != int(user["id"]) and str(user["role"]) not in {"admin", "system_admin"}:
            errors.append({"task_id": task_id, "message": "无权操作此标注任务"})
            continue
        if row["status"] != "completed":
            errors.append({"task_id": task_id, "message": "标注任务尚未完成"})
            continue
        try:
            result = json.loads(row["result_data"] or "{}")
        except (TypeError, ValueError):
            result = {}
        if result.get("tags_applied"):
            skipped += 1
            continue
        try:
            apply_tagging_result(
                db,
                user,
                task_id,
                list(result.get("suggested_tags") or []),
            )
            applied += 1
        except Exception as exc:
            errors.append({"task_id": task_id, "message": _error_text(exc)})
    return {
        "applied": applied,
        "skipped": skipped,
        "failed": len(errors),
        "errors": errors[:20],
    }


def apply_pending_tagging_results(
    db: sqlite3.Connection,
    user: sqlite3.Row,
    owner_id: int | None = None,
) -> dict[str, Any]:
    """Apply all completed, not-yet-applied AI tasks visible to this user."""
    clauses = [
        "task_type = 'ai_tagging'",
        "status = 'completed'",
        "COALESCE(json_extract(result_data, '$.tags_applied'), 0) = 0",
    ]
    params: list[Any] = []
    if str(user["role"]) not in {"admin", "system_admin"}:
        clauses.append("owner_id = ?")
        params.append(int(user["id"]))
    elif owner_id is not None:
        clauses.append("owner_id = ?")
        params.append(int(owner_id))
    rows = db.execute(
        f"SELECT id FROM tasks WHERE {' AND '.join(clauses)} ORDER BY id",
        params,
    ).fetchall()
    task_ids = [int(row["id"]) for row in rows]
    return {
        "matched": len(task_ids),
        **batch_apply_tagging_results(db, user, task_ids),
    }
