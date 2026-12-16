"""Routers / tasks."""

from __future__ import annotations

from app.core.permissions import is_admin
from app.core.permissions import require_admin
from app.core.permissions import require_user
from app.core.ppt import slide_count
from app.core.sanitize import sanitize_html
from app.core.storage import save_upload
from app.core.oss import storage as oss_storage
from app.core.errors import storage_public_message
from app.core.oss import StorageConfigurationError, StorageUnavailableError
from app.db import get_db
from app.routers.dependencies import (
    db_dep,
    db_read_dep,
)
from app.schemas.tasks import (
    TaskDeletePayload,
)
from app.services.common import (
    DEFAULT_RESOURCE_SUBJECT,
    _natural_sort_key,
    _reject_removed_form_fields,
    _validate_required_scope,
    _validate_resource_status,
    _validate_resource_subject,
)
from app.services.files import (
    _compress_hd_image,
    _validate_ppt_upload,
)
from app.services.notifications import delete_task_notification_reads
from app.services.resource_import.limits import (
    RESOURCE_IMPORT_MAX_IMAGE_BYTES,
    RESOURCE_IMPORT_MAX_IMAGES,
    RESOURCE_IMPORT_MAX_PPT_BYTES,
    RESOURCE_IMPORT_MAX_TOTAL_BYTES,
)
from app.services.resource_import.sessions import (
    _write_resource_import_session,
    reserve_resource_import_directory,
)
from app.services.resource_import.validation import (
    _require_resource_import_origin,
    _save_resource_import_upload,
    _validate_import_image,
    _validate_import_ppt_package,
)
from app.services.resource_import.render_tasks import cancel_render_tasks, cancel_render_tasks_for_parent
from app.services.tasks.resource_import import schedule_resource_import_task
from app.services.tasks.records import (
    _cleanup_task_temp,
    _serialize_task,
    attach_ai_target_briefs,
)
from app.services.tasks.runtime import (
    _heavy_executor,
    _pending_task_futures,
    _split_semaphore,
    _task_cancel_flags,
)
from app.services.tasks.split import (
    _execute_split_task,
)
from app.services.templates import (
    _validate_template_subject,
    _validate_standalone_template_type,
    _validate_template_platform,
    _validate_template_ratio,
    _validate_template_series,
)
from fastapi import APIRouter
from fastapi import Depends
from fastapi import File
from fastapi import Form
from fastapi import HTTPException
from fastapi import Query
from fastapi import Request
from fastapi import UploadFile
from pathlib import Path
from typing import Any
import asyncio
import json
import logging
import shutil
import sqlite3
import tempfile
import threading
import time

logger = logging.getLogger(__name__)

router = APIRouter()


@router.get("/api/tasks")
def list_tasks(
    status: str | None = Query(None),
    task_type: str | None = Query(None),
    task_types: str | None = Query(None),
    owner_id: int | None = Query(None),
    search: str | None = Query(None),
    unfinished: bool = Query(False),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_read_dep),
) -> dict[str, Any]:
    """获取任务列表，支持 status / task_type / owner_id 过滤、关键词搜索及分页。

    权限规则：
    - 管理员：可传任意 owner_id（不传则返回所有用户的任务）
    - 非管理员：忽略 owner_id 参数，强制只看自己的任务

    分页：page 从 1 开始，page_size 默认 20、上限 100。
    搜索：下载任务搜索追踪码、放映名称和文件名；上传任务搜索系列、名称前缀、
    文件名、主体和标签。
    unfinished=true 时只返回上传中、等待中、处理中或失败的任务。
    task_types 支持逗号分隔的多个任务类型，用于首页等只关心部分任务的场景。
    """
    where_clauses: list[str] = ["archived_at IS NULL"]
    params_list: list[Any] = []

    if is_admin(user):
        if owner_id is not None:
            where_clauses.append("owner_id = ?")
            params_list.append(int(owner_id))
    else:
        where_clauses.append("owner_id = ?")
        params_list.append(int(user["id"]))

    if status and status in {"uploading", "pending", "processing", "completed", "failed", "cancelled"}:
        where_clauses.append("status = ?")
        params_list.append(status)
    if unfinished:
        where_clauses.append("status NOT IN ('completed', 'cancelled')")
    if task_type is not None:
        where_clauses.append("task_type = ?")
        params_list.append(task_type)
    if task_types:
        values = [value.strip() for value in task_types.split(",") if value.strip()]
        allowed_types = {"batch_split_import", "download", "ai_tagging", "feishu_sync"}
        if not values or any(value not in allowed_types for value in values):
            raise HTTPException(400, "任务类型筛选不正确")
        placeholders = ",".join("?" for _ in values)
        where_clauses.append(f"task_type IN ({placeholders})")
        params_list.extend(values)

    # 任务参数保存在 JSON 中，按任务类型搜索用户实际可见的业务字段。
    search_kw = (search or "").strip()
    if search_kw:
        search_value = f"%{search_kw}%"
        if task_type == "download":
            search_fields = (
                "$.track_code",
                "$.show_name",
                "$.file_name",
            )
        elif task_type == "batch_split_import":
            search_fields = (
                "$.series",
                "$.name_prefix",
                "$.file_name",
                "$.subject",
                "$.tags",
            )
        elif task_type == "ai_tagging":
            # AI tasks point at a resource by id and keep the model fields in
            # params/result_data. Search the joined resource name as well as
            # model metadata and generated suggestions.
            where_clauses.append(
                "("
                "EXISTS (SELECT 1 FROM resources sr WHERE sr.id = "
                "json_extract(tasks.params, '$.target_id') AND sr.name LIKE ?)"
                " OR json_extract(tasks.params, '$.connection_name') LIKE ?"
                " OR json_extract(tasks.params, '$.model') LIKE ?"
                " OR CAST(json_extract(tasks.params, '$.target_id') AS TEXT) LIKE ?"
                " OR json_extract(tasks.result_data, '$.suggested_tags') LIKE ?"
                ")"
            )
            params_list.extend(
                (search_value, search_value, search_value, search_value, search_value)
            )
            search_fields = ()
        elif task_type == "feishu_sync":
            where_clauses.append(
                "(tasks.message LIKE ? OR json_extract(tasks.params, '$.trigger') LIKE ?)"
            )
            params_list.extend((search_value, search_value))
            search_fields = ()
        else:
            search_fields = ()
        if search_fields:
            where_clauses.append(
                "("
                + " OR ".join(
                    "json_extract(params, ?) LIKE ?" for _ in search_fields
                )
                + ")"
            )
            for field in search_fields:
                params_list.extend((field, search_value))

    where_sql = (" WHERE " + " AND ".join(where_clauses)) if where_clauses else ""

    total_row = db.execute(
        f"SELECT COUNT(*) AS c FROM tasks{where_sql}",
        params_list,
    ).fetchone()
    total = int(total_row["c"]) if total_row is not None else 0

    offset = (page - 1) * page_size
    sql = f"SELECT * FROM tasks{where_sql} ORDER BY created_at DESC LIMIT ? OFFSET ?"
    rows = db.execute(sql, [*params_list, page_size, offset]).fetchall()
    items = [_serialize_task(row, db) for row in rows]
    # Page titles belong to the task detail used by the import wizard. A list
    # response can hold 100 tasks with up to 500 titles each, so keep them out
    # of the list payload.
    for item in items:
        params = item.get("params")
        if isinstance(params, dict):
            params.pop("page_titles", None)
    attach_ai_target_briefs(db, items)

    return {
        "items": items,
        "total": total,
        "page": page,
        "page_size": page_size,
    }


@router.get("/api/tasks/{task_id}")
def get_task(
    task_id: int,
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_read_dep),
) -> dict[str, Any]:
    """获取单个任务详情。只能查看自己的任务（管理员可查看所有）"""
    row = db.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
    if row is None:
        raise HTTPException(404, "任务不存在")
    if not is_admin(user) and int(row["owner_id"]) != int(user["id"]):
        raise HTTPException(403, "无权查看此任务")
    item = _serialize_task(row, db)
    attach_ai_target_briefs(db, [item])
    return item


@router.post("/api/tasks/split-import")
async def create_split_import_task(
    request: Request,
    name_prefix: str = Form(...),
    subject: str = Form(DEFAULT_RESOURCE_SUBJECT),
    tags: str = Form(""),
    status: str = Form(""),
    visibility_scope: str = Form(""),
    visible_user_ids: str = Form(""),
    visible_user_tags: str = Form(""),
    management_scope: str = Form(""),
    manage_user_ids: str = Form(""),
    manage_user_tags: str = Form(""),
    remark_html: str = Form(""),
    ppt_file: UploadFile = File(...),
    images: list[UploadFile] = File(...),
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_dep),
) -> dict[str, Any]:
    """异步批量拆分导入：创建任务记录后立即返回，后台线程执行拆分"""
    await _reject_removed_form_fields(
        request, "resource_type", "visible_to_users", "managed_by_users"
    )
    # The current UI sends a zero-byte platform marker in the legacy multipart
    # slot so the public route/OpenAPI contract remains compatible. It is not
    # an image upload; the platform renders every page from the PPT itself.
    platform_marker = (images[0].filename or "") if len(images) == 1 else ""
    if platform_marker.startswith("__slide_flow_platform__"):
        _require_resource_import_origin(request)
        form = await request.form()
        import_target = str(form.get("import_target") or "").strip()
        if not import_target:
            import_target = "templates" if platform_marker.endswith("-template.bin") else "resources"
        return await create_resource_import_task(
            request=request,
            name_prefix=name_prefix,
            subject=subject,
            tags=tags,
            status=status,
            visibility_scope=visibility_scope,
            visible_user_ids=visible_user_ids,
            visible_user_tags=visible_user_tags,
            management_scope=management_scope,
            manage_user_ids=manage_user_ids,
            manage_user_tags=manage_user_tags,
            remark_html=remark_html,
            import_target=import_target,
            series=str(form.get("series") or ""),
            platform=str(form.get("platform") or "wps"),
            ratio=str(form.get("ratio") or "16:9"),
            template_type=str(form.get("template_type") or "content"),
            ppt_file=ppt_file,
            user=user,
            db=db,
            _=None,
        )
    _validate_ppt_upload(ppt_file)
    if len(images) > RESOURCE_IMPORT_MAX_IMAGES:
        raise HTTPException(400, f"单次最多上传 {RESOURCE_IMPORT_MAX_IMAGES} 张预览图")
    if len(name_prefix.strip()) > 120 or len(tags) > 2_000 or len(remark_html) > 100_000:
        raise HTTPException(400, "素材名称、标签或备注内容过长")
    if any(len(value) > 20_000 for value in (visible_user_ids, visible_user_tags, manage_user_ids, manage_user_tags)):
        raise HTTPException(400, "权限范围数据过长，请减少选择项后重试")
    visibility_scope = _validate_required_scope(visibility_scope, "可见范围")
    management_scope = _validate_required_scope(management_scope, "管理范围")
    status = _validate_resource_status(status)
    subject = _validate_resource_subject(subject, allow_empty=True)

    images = sorted(images, key=lambda f: _natural_sort_key(f.filename or ""))
    temp_dir = Path(tempfile.mkdtemp(prefix="task_split_"))

    try:
        total_bytes = 0
        source_path, source_size = await _save_resource_import_upload(
            ppt_file, temp_dir, "source_",
            max_bytes=RESOURCE_IMPORT_MAX_PPT_BYTES,
            total_bytes=total_bytes,
            stage_oss=False,
        )
        total_bytes += source_size
        # Defer external-resource validation until the deck has been split so
        # a single bad page does not reject the entire upload task.
        _validate_import_ppt_package(source_path, reject_external_resources=False)
        image_paths: list[str] = []
        for img in images:
            img_path, image_size = await _save_resource_import_upload(
                img, temp_dir, "img_",
                max_bytes=RESOURCE_IMPORT_MAX_IMAGE_BYTES,
                total_bytes=total_bytes,
                stage_oss=False,
            )
            total_bytes += image_size
            if total_bytes > RESOURCE_IMPORT_MAX_TOTAL_BYTES:
                raise HTTPException(413, "本批导入文件总大小超过 10 GB")
            _validate_import_image(img_path)
            img_path = _compress_hd_image(img_path)
            image_paths.append(str(img_path))

        # 校验 PPT 页数与图片数量
        n_slides = slide_count(source_path)
        if n_slides == 0:
            raise HTTPException(400, "无法读取 PPT 页数")
        if image_paths and len(image_paths) != n_slides:
            raise HTTPException(400, f"PPT 共 {n_slides} 页，但提供了 {len(image_paths)} 张图片，数量不一致")
    except Exception:
        shutil.rmtree(temp_dir, ignore_errors=True)
        raise

    # 创建 task 记录
    params = {
        "name_prefix": name_prefix,
        "subject": subject,
        "tags": tags,
        "visibility_scope": visibility_scope,
        "visible_user_ids": visible_user_ids,
        "visible_user_tags": visible_user_tags,
        "management_scope": management_scope,
        "manage_user_ids": manage_user_ids,
        "manage_user_tags": manage_user_tags,
        "remark_html": sanitize_html(remark_html),
        "owner_id": int(user["id"]),
        "source_path": str(source_path),
        "image_paths": image_paths,
        "temp_dir": str(temp_dir),
        "status": status,
    }
    db.execute(
        """
        INSERT INTO tasks (task_type, status, owner_id, params, progress, total)
        VALUES ('batch_split_import', 'pending', ?, ?, 0, 0)
        """,
        (int(user["id"]), json.dumps(params, ensure_ascii=False)),
    )
    task_id = int(db.execute("SELECT last_insert_rowid() AS id").fetchone()["id"])
    db.commit()

    # 注册取消标志
    cancel_event = threading.Event()
    _task_cancel_flags[task_id] = cancel_event

    # 启动后台任务（带信号量控制）
    async def _run_with_semaphore() -> None:
        # 等待信号量前更新状态为排队中
        db_q = get_db()
        db_q.execute(
            "UPDATE tasks SET message = '排队中...', updated_at = strftime('%Y-%m-%dT%H:%M:%S','now','localtime')"
            " WHERE id = ? AND status <> 'cancelled'",
            (task_id,),
        )
        db_q.commit()
        db_q.close()

        async with _split_semaphore:
            loop = asyncio.get_running_loop()
            await loop.run_in_executor(
                _heavy_executor,
                _execute_split_task,
                task_id,
                str(source_path),
                image_paths,
                params,
            )

    future = asyncio.ensure_future(_run_with_semaphore())

    # 保留引用防止GC，并记录未捕获的异常
    def _on_task_done(f: asyncio.Future) -> None:  # type: ignore[type-arg]
        try:
            f.result()
        except Exception as e:
            logger.error("Background task %d failed with unhandled error: %s", task_id, e)

    future.add_done_callback(_on_task_done)
    _pending_task_futures[task_id] = future

    return {"task_id": task_id, "status": "pending"}


async def create_resource_import_task(
    request: Request,
    name_prefix: str = Form(...),
    subject: str = Form(DEFAULT_RESOURCE_SUBJECT),
    tags: str = Form(""),
    status: str = Form(""),
    visibility_scope: str = Form(""),
    visible_user_ids: str = Form(""),
    visible_user_tags: str = Form(""),
    management_scope: str = Form(""),
    manage_user_ids: str = Form(""),
    manage_user_tags: str = Form(""),
    remark_html: str = Form(""),
    import_target: str = Form("resources"),
    series: str = Form(""),
    platform: str = Form("wps"),
    ratio: str = Form("16:9"),
    template_type: str = Form("content"),
    ppt_file: UploadFile = File(...),
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_dep),
    _: None = Depends(_require_resource_import_origin),
) -> dict[str, Any]:
    """Create a durable PPT upload task and return before conversion/rendering."""
    await _reject_removed_form_fields(
        request, "resource_type", "visible_to_users", "managed_by_users"
    )
    if Path(ppt_file.filename or "").suffix.lower() not in {".pptx", ".potx", ".ppsx"}:
        raise HTTPException(400, "请上传 PPTX/POTX/PPSX 文件；旧版 PPT 请先另存为 PPTX")
    if import_target not in {"resources", "templates"}:
        raise HTTPException(400, "导入目标不正确")
    if import_target == "templates":
        if not is_admin(user):
            raise HTTPException(403, "只有管理员可以导入标准模板")
        series = _validate_template_series(series)
        subject = _validate_template_subject(db, subject)
        platform = _validate_template_platform(platform)
        ratio = _validate_template_ratio(ratio)
        template_type = _validate_standalone_template_type(template_type)
        # 任务底层仍共用单页素材的耐久化渲染链路，这两项仅是兼容参数。
        name_prefix = series
        status = ""
        tags = ""
        remark_html = ""
    else:
        subject = _validate_resource_subject(subject, allow_empty=True)
        status = _validate_resource_status(status)
    visibility_scope = _validate_required_scope(visibility_scope, "可见范围")
    management_scope = _validate_required_scope(management_scope, "管理范围")
    # OSS is the configured persistence backend for this workflow. Validate it
    # before creating a task so a missing OSS setup gets a clear 503 instead
    # of a task that can never process its upload.
    oss_storage.ensure_configured()
    session_id, temp_dir = reserve_resource_import_directory(
        required_bytes=int(ppt_file.size or 0),
    )
    params = {
        "import_target": import_target,
        "name_prefix": name_prefix,
        "series": series,
        "subject": subject,
        "platform": platform,
        "ratio": ratio,
        "template_type": template_type,
        "tags": tags,
        "status": status,
        "visibility_scope": visibility_scope,
        "visible_user_ids": visible_user_ids,
        "visible_user_tags": visible_user_tags,
        "management_scope": management_scope,
        "manage_user_ids": manage_user_ids,
        "manage_user_tags": manage_user_tags,
        "remark_html": sanitize_html(remark_html),
        "owner_id": int(user["id"]),
        "session_id": session_id,
        "temp_dir": str(temp_dir),
        "file_name": Path(ppt_file.filename or "presentation.pptx").name,
        "workflow_state": "uploading",
    }
    task_id: int | None = None
    try:
        db.execute(
            "INSERT INTO tasks (task_type, status, owner_id, params, progress, upload_progress, total, message) "
            "VALUES ('batch_split_import', 'uploading', ?, ?, 0, 0, 0, '正在上传 PPT 文件…')",
            (int(user["id"]), json.dumps(params, ensure_ascii=False)),
        )
        task_id = int(db.execute("SELECT last_insert_rowid() AS id").fetchone()["id"])
        db.commit()
        source_path, _ = await _save_resource_import_upload(
            ppt_file, temp_dir, "source_", max_bytes=RESOURCE_IMPORT_MAX_PPT_BYTES,
            total_bytes=0, stage_oss=False,
        )
        # Validate the package before placing it in the background queue. The
        # expensive conversion, font check and rendering still happen later.
        # The background worker validates each generated page individually so
        # one page with external media can be skipped while the rest imports.
        _validate_import_ppt_package(source_path, reject_external_resources=False)
        params.update({"task_id": task_id, "source_path": str(source_path), "workflow_state": "queued"})
        session = {
            "session_id": session_id,
            "task_id": task_id,
            "owner_id": int(user["id"]),
            "mode": "ppt",
            "import_target": import_target,
            "temp_dir": str(temp_dir),
            "source_path": str(source_path),
            "image_paths": [],
            "image_names": [],
            "preview_paths": [],
            "slide_count": 0,
            "fonts": [],
            "missing_fonts": [],
            "preview_status": "pending",
            "preview_error": None,
            "expires_at": time.time() + 7 * 24 * 3600,
        }
        _write_resource_import_session(session)
        db.execute(
            "UPDATE tasks SET params = ?, upload_progress = 100, message = '已上传，排队检测字体…', "
            "updated_at = strftime('%Y-%m-%dT%H:%M:%S','now','localtime') WHERE id = ?",
            (json.dumps(params, ensure_ascii=False), task_id),
        )
        db.commit()
        _task_cancel_flags[task_id] = threading.Event()
        schedule_resource_import_task(task_id, session_id, _split_semaphore, _heavy_executor)
        return {"task_id": task_id, "session_id": session_id, "status": "pending"}
    except (StorageConfigurationError, StorageUnavailableError) as exc:
        db.rollback()
        message = storage_public_message(exc) or "对象存储暂时不可用，请稍后重试"
        if task_id is not None:
            db.execute(
                "UPDATE tasks SET status = 'failed', error_message = ?, message = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%S','now','localtime') WHERE id = ?",
                (message, message, task_id),
            )
            db.commit()
        shutil.rmtree(temp_dir, ignore_errors=True)
        logger.exception("Resource import upload storage failure")
        raise HTTPException(503, message) from exc
    except Exception as exc:
        db.rollback()
        if task_id is not None:
            db.execute(
                "UPDATE tasks SET status = 'failed', error_message = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%S','now','localtime') WHERE id = ?",
                ("PPT 上传失败，请重新选择文件", task_id),
            )
            db.commit()
        shutil.rmtree(temp_dir, ignore_errors=True)
        if isinstance(exc, HTTPException):
            raise
        logger.exception("Resource import upload failed")
        raise HTTPException(400, "PPT 上传失败，请检查文件后重试") from exc


@router.post("/api/tasks/feishu-sync")
async def create_feishu_sync_task_endpoint(
    admin: sqlite3.Row = Depends(require_admin),
    db: sqlite3.Connection = Depends(db_dep),
) -> dict[str, Any]:
    """Create a background Feishu organization synchronization task."""
    from app.services.tasks.feishu_sync import (
        create_feishu_sync_task,
        schedule_feishu_sync_task,
    )

    task_id = create_feishu_sync_task(db, owner_id=int(admin["id"]), trigger="manual")
    db.commit()
    await schedule_feishu_sync_task(task_id)
    return {"task_id": task_id, "status": "pending"}


@router.post("/api/tasks/{task_id}/dismiss")
def dismiss_task(
    task_id: int,
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_dep),
) -> dict[str, Any]:
    """Dismiss any failed task from the owner's workbench."""
    row = db.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
    if row is None:
        raise HTTPException(404, "任务不存在")
    if int(row["owner_id"]) != int(user["id"]) and not is_admin(user):
        raise HTTPException(403, "无权处理该任务")
    if row["status"] != "failed":
        raise HTTPException(400, "只有失败的任务可以忽略")

    message = "已忽略模型识别错误" if row["task_type"] == "ai_tagging" else "已忽略任务错误"
    db.execute(
        "UPDATE tasks SET status = 'cancelled',"
        " message = ?,"
        " updated_at = strftime('%Y-%m-%dT%H:%M:%S','now','localtime')"
        " WHERE id = ?",
        (message, task_id),
    )
    db.commit()
    return {"task_id": task_id, "status": "cancelled"}


@router.post("/api/tasks/{task_id}/cancel")
def cancel_task(
    task_id: int,
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_dep),
) -> dict[str, Any]:
    """取消正在执行的任务"""
    row = db.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
    if row is None:
        raise HTTPException(404, "任务不存在")
    # 仅运营管理员/系统管理员可维护（取消）任务
    if not is_admin(user):
        raise HTTPException(403, "仅运营管理员或系统管理员可取消任务")
    if row["status"] not in {"uploading", "pending", "processing"}:
        raise HTTPException(400, f"任务状态为 {row['status']}，无法取消")

    if row["task_type"] == "ai_tagging":
        # The database status is the cross-worker source of truth.  Clearing
        # the lease makes an in-flight worker fail its next heartbeat, which
        # cooperatively cancels the HTTP request; the conditional update also
        # avoids overwriting a task that completed concurrently.
        cursor = db.execute(
            "UPDATE tasks SET status = 'cancelled', lease_token = NULL, lease_until = NULL,"
            " updated_at = strftime('%Y-%m-%dT%H:%M:%S','now','localtime')"
            " WHERE id = ? AND task_type = 'ai_tagging'"
            " AND status IN ('pending', 'processing')",
            (task_id,),
        )
        if cursor.rowcount != 1:
            db.rollback()
            current = db.execute(
                "SELECT status FROM tasks WHERE id = ?", (task_id,)
            ).fetchone()
            current_status = current["status"] if current is not None else "missing"
            raise HTTPException(409, f"任务状态已变为 {current_status}，无法取消")
        db.commit()
        return {"task_id": task_id, "status": "cancelled"}

    # Signal download generation cooperatively; its worker also observes the
    # durable cancelled status so requests routed to sibling workers take effect.
    if row["task_type"] == "download":
        from app.core.download_tasks import request_download_cancel
        request_download_cancel(task_id)
        future = _pending_task_futures.get(task_id)
        if row["status"] == "pending" and future is not None:
            future.cancel()
    cancel_event = _task_cancel_flags.get(task_id)
    if cancel_event:
        cancel_event.set()

    # uploading 状态时清理临时上传目录
    if row["status"] == "uploading":
        try:
            params = json.loads(row["params"] or "{}")
            temp_dir_str = params.get("temp_dir")
            if temp_dir_str:
                shutil.rmtree(Path(temp_dir_str), ignore_errors=True)
        except Exception:
            pass
    try:
        params = json.loads(row["params"] or "{}")
        session_id = params.get("session_id")
        if isinstance(session_id, str):
            cancel_render_tasks(db, session_id)
        else:
            cancel_render_tasks_for_parent(db, task_id)
    except Exception:
        logger.exception("Failed to cancel renderer task for parent task %s", task_id)

    # 更新数据库状态
    db.execute(
        "UPDATE tasks SET status = 'cancelled',"
        " updated_at = strftime('%Y-%m-%dT%H:%M:%S','now','localtime')"
        " WHERE id = ?",
        (task_id,),
    )
    db.commit()
    return {"task_id": task_id, "status": "cancelled"}


@router.post("/api/admin/tasks/bulk-delete")
def bulk_delete_tasks(
    payload: TaskDeletePayload,
    _: sqlite3.Row = Depends(require_admin),
    db: sqlite3.Connection = Depends(db_dep),
) -> dict[str, Any]:
    """批量删除任务记录，并清理任务遗留的临时上传目录。"""
    task_ids = sorted({int(tid) for tid in payload.task_ids if int(tid) > 0})
    if not task_ids:
        raise HTTPException(400, "请选择要删除的任务")
    placeholders = ",".join("?" for _ in task_ids)
    rows = db.execute(f"SELECT * FROM tasks WHERE id IN ({placeholders})", task_ids).fetchall()
    for row in rows:
        task_id = int(row["id"])
        if row["task_type"] == "download":
            from app.core.download_tasks import cleanup_download_task_output, request_download_cancel
            request_download_cancel(task_id)
            cleanup_download_task_output(task_id)
            future = _pending_task_futures.get(task_id)
            if row["status"] == "pending" and future is not None:
                future.cancel()
        else:
            cancel_render_tasks_for_parent(db, task_id)
    cur = db.execute(f"DELETE FROM tasks WHERE id IN ({placeholders})", task_ids)
    delete_task_notification_reads(db, task_ids)
    db.commit()
    for row in rows:
        if row["task_type"] != "download":
            _cleanup_task_temp(row)
    return {"ok": True, "deleted": cur.rowcount}


@router.delete("/api/admin/tasks/{task_id}")
def delete_task(
    task_id: int,
    _: sqlite3.Row = Depends(require_admin),
    db: sqlite3.Connection = Depends(db_dep),
) -> dict[str, Any]:
    """删除单个任务记录，并清理任务遗留的临时上传目录。"""
    row = db.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
    if row is None:
        raise HTTPException(404, "任务不存在")
    if row["task_type"] == "download":
        from app.core.download_tasks import cleanup_download_task_output, request_download_cancel
        request_download_cancel(task_id)
        cleanup_download_task_output(task_id)
        future = _pending_task_futures.get(task_id)
        if row["status"] == "pending" and future is not None:
            future.cancel()
    else:
        cancel_render_tasks_for_parent(db, task_id)
    db.execute("DELETE FROM tasks WHERE id = ?", (task_id,))
    delete_task_notification_reads(db, [task_id])
    db.commit()
    _cleanup_task_temp(row)
    return {"ok": True}
