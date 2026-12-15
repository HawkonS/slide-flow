"""Routers / downloads."""

from __future__ import annotations

from app.config import settings
from app.core.permissions import can_view_show
from app.core.permissions import is_system_admin
from app.core.permissions import require_user
from app.routers.dependencies import (
    db_dep,
    db_read_dep,
)
from app.services.tasks.runtime import _pending_task_futures, _task_cancel_flags
from app.services.downloads.tracking import (
    _record_download,
)
from app.services.downloads.access import (
    _download_task_owner,
    _download_task_snapshot,
    _get_download_task,
    _validate_download_result_access,
)
from app.services.downloads.cache import _show_download_cache_key
from app.services.files import (
    _content_disposition,
)
from app.services.shows import (
    _collect_show_accessible_resources,
    _show_row,
)
from app.services.tasks.runtime import (
    _pending_task_futures,
)
from fastapi import APIRouter
from fastapi import Body
from fastapi import Depends
from fastapi import HTTPException
from fastapi import Request
from fastapi.responses import FileResponse
from pathlib import Path
from typing import Any
import asyncio
import json
import logging
import sqlite3
import threading
from datetime import datetime
from datetime import timedelta

logger = logging.getLogger(__name__)

router = APIRouter()


_ALLOWED_DOWNLOAD_TYPES = {"pdf", "pptx_images", "pptx", "pptx_pages", "zip"}
_CLEAN_DOWNLOAD_REUSE_WINDOW = timedelta(seconds=15)


def _clean_download_source_revision(
    db: sqlite3.Connection,
    *,
    show_id: int,
    show_name: str,
    download_type: str,
    with_fonts: bool,
    embed_fonts: bool,
    items: list[dict[str, Any]],
) -> str:
    """Identify the exact source snapshot and output format for coalescing."""
    cache_type = download_type
    if download_type == "pptx":
        cache_type = "pptx_embedded" if embed_fonts else "pptx_fonts" if with_fonts else "pptx"
    elif download_type == "zip" and with_fonts:
        cache_type = "zip_fonts"
    return _show_download_cache_key(
        show_id, cache_type, items, show_name=show_name, db=db,
    )


def _find_reusable_clean_download(
    db: sqlite3.Connection,
    *,
    owner_id: int,
    session_version: int,
    show_id: int,
    download_type: str,
    with_fonts: bool,
    embed_fonts: bool,
    source_revision: str,
) -> sqlite3.Row | None:
    """Find the same still-useful clean export before creating another one."""
    now = datetime.now()
    rows = db.execute(
        """SELECT * FROM tasks
           WHERE task_type = 'download' AND owner_id = ?
             AND status IN ('pending', 'processing', 'completed')
           ORDER BY id DESC LIMIT 40""",
        (owner_id,),
    ).fetchall()
    for row in rows:
        try:
            params = json.loads(row["params"] or "{}")
            if not isinstance(params, dict):
                continue
            if (
                int(params.get("show_id", -1)) != show_id
                or params.get("download_type") != download_type
                or bool(params.get("with_fonts", False)) != with_fonts
                or bool(params.get("embed_fonts", False)) != embed_fonts
                or int(params.get("session_version", -1)) != session_version
                or str(params.get("user_watermark") or "") != ""
                or params.get("source_revision") != source_revision
            ):
                continue
        except (TypeError, ValueError):
            continue
        if row["status"] in {"pending", "processing"}:
            return row
        if row["status"] != "completed":
            continue
        keys = set(row.keys())
        if "completed_at" not in keys or not row["completed_at"]:
            continue
        try:
            completed_at = datetime.fromisoformat(str(row["completed_at"]))
        except ValueError:
            continue
        if completed_at > now or now - completed_at > _CLEAN_DOWNLOAD_REUSE_WINDOW:
            continue
        try:
            result = json.loads(row["result_data"] or "{}")
            if not isinstance(result, dict) or result.get("expired"):
                continue
            if not Path(str(result.get("file_path") or "")).is_file():
                continue
        except (TypeError, ValueError, OSError):
            continue
        return row
    return None


@router.post("/api/downloads/create")
async def create_download_task(
    request: Request,
    show_id: int = Body(..., embed=True),
    download_type: str = Body(..., embed=True),
    watermark: str = Body("", embed=True),
    with_fonts: bool = Body(False, embed=True),
    embed_fonts: bool = Body(False, embed=True),
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_dep),
) -> dict[str, Any]:
    """创建一个异步下载任务。返回 task_id，后台生成文件并通过 WebSocket 推送进度。"""
    if download_type not in _ALLOWED_DOWNLOAD_TYPES:
        raise HTTPException(400, f"不支持的 download_type: {download_type}")
    if embed_fonts and (download_type != "pptx" or with_fonts):
        raise HTTPException(400, "内嵌字体仅支持普通 PPT 下载")
    show_row = _show_row(db, show_id)
    if not can_view_show(db, show_row, user):
        raise HTTPException(403, "无可见权限")
    items = _collect_show_accessible_resources(db, show_id, user)
    if not items:
        raise HTTPException(404, "放映组没有可下载的资源")

    client_ip = request.headers.get("X-Forwarded-For", "").split(",")[0].strip() or (request.client.host if request.client else "")
    clean_request = watermark == ""
    source_revision = ""

    # Serialize the lookup and insert so double-click/retry requests from
    # different workers cannot both create the same clean export.
    reused_row: sqlite3.Row | None = None
    try:
        db.execute("BEGIN IMMEDIATE")
        if clean_request:
            # Read the source fingerprint under the same write lock as the
            # task insert, so a show/font edit cannot be coalesced with an
            # export of the previous revision.
            source_items = _collect_show_accessible_resources(db, show_id, user)
            if not source_items:
                raise HTTPException(404, "放映组没有可下载的资源")
            source_revision = _clean_download_source_revision(
                db,
                show_id=show_id,
                show_name=show_row["name"],
                download_type=download_type,
                with_fonts=bool(with_fonts),
                embed_fonts=bool(embed_fonts),
                items=source_items,
            )
            reused_row = _find_reusable_clean_download(
                db,
                owner_id=int(user["id"]),
                session_version=int(user["session_version"]),
                show_id=int(show_id),
                download_type=download_type,
                with_fonts=bool(with_fonts),
                embed_fonts=bool(embed_fonts),
                source_revision=source_revision,
            )
        if reused_row is not None:
            db.commit()
            reused_snapshot = _download_task_snapshot(reused_row)
            return {
                "task_id": int(reused_row["id"]),
                "track_code": str(json.loads(reused_row["params"] or "{}").get("track_code") or ""),
                "message": "已复用同一份下载任务",
                "reused": True,
                "task": reused_snapshot,
            }

        # 生成追踪码 + 记录下载（与同步 API 保持一致）
        record_type = download_type
        if download_type == "pptx" and with_fonts:
            record_type = "pptx_fonts"
        elif download_type == "zip" and with_fonts:
            record_type = "zip_fonts"
        track_code = _record_download(db, user, request, show_id, record_type, commit=False)
        params = {
            "show_id": int(show_id),
            "download_type": download_type,
            "with_fonts": bool(with_fonts),
            "user_watermark": watermark or "",
            "embed_fonts": bool(embed_fonts),
            "track_code": track_code,
            "client_ip": client_ip,
            "session_version": int(user["session_version"]),
            "source_revision": source_revision,
        }
        db.execute(
            """
            INSERT INTO tasks (task_type, status, owner_id, params, progress, total)
            VALUES ('download', 'pending', ?, ?, 0, 0)
            """,
            (int(user["id"]), json.dumps(params, ensure_ascii=False)),
        )
        task_id = int(db.execute("SELECT last_insert_rowid() AS id").fetchone()["id"])
        db.commit()
    except Exception:
        db.rollback()
        raise

    # Register cancellation before the coroutine can queue behind its semaphore.
    from app.core.download_tasks import execute_download_task

    _task_cancel_flags[task_id] = threading.Event()
    future = asyncio.ensure_future(execute_download_task(task_id, int(user["id"])))

    def _on_done(f: asyncio.Future) -> None:  # type: ignore[type-arg]
        try:
            f.result()
        except Exception as e:
            logger.error("Download task %d failed with unhandled error: %s", task_id, e)
        except asyncio.CancelledError:
            pass
        finally:
            _pending_task_futures.pop(task_id, None)
            _task_cancel_flags.pop(task_id, None)

    future.add_done_callback(_on_done)
    _pending_task_futures[task_id] = future

    return {
        "task_id": task_id,
        "track_code": track_code,
        "message": "下载任务已创建，请等待生成...",
        "reused": False,
        "task": {"status": "pending", "progress": 0, "message": "已提交，等待处理…"},
    }


@router.get("/api/downloads/{task_id}/status")
def get_download_status(
    task_id: int,
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_read_dep),
) -> dict[str, Any]:
    """Return a small, authorized snapshot used to reconcile missed events."""
    row = _get_download_task(db, task_id, user)
    _download_task_owner(db, row)
    if row["status"] == "completed":
        try:
            result = json.loads(row["result_data"] or "{}")
        except (TypeError, ValueError):
            result = {}
        if not isinstance(result, dict):
            result = {}
        if result.get("expired"):
            raise HTTPException(410, "下载文件已过期，请重新发起下载")
        _validate_download_result_access(db, row, user, result)
    return {"task_id": task_id, "task": _download_task_snapshot(row)}


@router.get("/api/downloads/{task_id}/file")
def get_download_file(
    task_id: int,
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_read_dep),
) -> FileResponse:
    """下载已完成任务生成的文件。仅任务创建者可访问；文件过期返回 410。"""
    row = db.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
    if row is None:
        raise HTTPException(404, "任务不存在")
    if int(row["owner_id"]) != int(user["id"]) and not is_system_admin(user):
        raise HTTPException(403, "无权访问此任务")
    if row["task_type"] != "download":
        raise HTTPException(400, "任务类型不匹配")
    if row["status"] != "completed":
        raise HTTPException(400, f"任务状态为 {row['status']}，文件尚未生成")
    try:
        result = json.loads(row["result_data"] or "{}")
    except (ValueError, TypeError):
        result = {}
    if not isinstance(result, dict):
        result = {}
    if result.get("expired"):
        raise HTTPException(410, "下载文件已过期，请重新发起下载")
    _validate_download_result_access(db, row, user, result)
    fp = result.get("file_path")
    if not fp:
        raise HTTPException(410, "下载文件不可用")
    try:
        file_path = Path(fp).resolve(strict=False)
        downloads_root = settings.downloads_dir.resolve(strict=False)
        file_path.relative_to(downloads_root)
    except (TypeError, ValueError, OSError):
        logger.warning("拒绝访问下载目录外的任务文件 task_id=%s", task_id)
        raise HTTPException(410, "下载文件不可用") from None
    if not file_path.exists():
        raise HTTPException(410, "下载文件已过期或被清理")
    file_name = result.get("file_name") or file_path.name
    suffix = file_path.suffix.lower()
    media_type_map = {
        ".pdf": "application/pdf",
        ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        ".zip": "application/zip",
    }
    media_type = media_type_map.get(suffix, "application/octet-stream")
    return FileResponse(
        file_path,
        media_type=media_type,
        headers={"Content-Disposition": _content_disposition(file_name), "Cache-Control": "private, no-store"},
    )
