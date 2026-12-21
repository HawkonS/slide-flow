"""Resource title linkage: temporary preview and confirmed iteration."""

from __future__ import annotations

import sqlite3
from typing import Any

from fastapi import APIRouter, Body, Depends, HTTPException

from app.core.permissions import can_view_resource, require_user
from app.routers.dependencies import db_dep, db_read_dep
from app.schemas.resources import MetadataPayload, TitleSyncPreviewPayload
from app.services.resource_import.jobs import _run_resource_import_job
from app.services.resource_import.sessions import _resource_import_locked_session
from app.services.resource_import.validation import _require_resource_import_origin
from app.services.resource_title_sync import (
    TITLE_SYNC_PURPOSE,
    commit_title_sync_sync,
    commit_template_rebuild_sync,
    commit_template_title_sync,
    create_title_sync_preview,
    extract_resource_page_title,
)
from app.services.resources import _resource_row, _serialize_resource

router = APIRouter()


@router.get("/api/resources/{resource_id}/page-title")
def get_resource_page_title(
    resource_id: int,
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_read_dep),
) -> dict[str, Any]:
    return extract_resource_page_title(db, resource_id, user)


@router.post("/api/resources/{resource_id}/title-sync/preview")
async def preview_resource_title_sync(
    resource_id: int,
    payload: TitleSyncPreviewPayload,
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_dep),
    _: None = Depends(_require_resource_import_origin),
) -> dict[str, Any]:
    return await _run_resource_import_job(
        create_title_sync_preview,
        db,
        resource_id,
        payload.name,
        user,
        payload.template_id,
        payload.rebuild_from_template,
        payload.current_title,
    )


def _title_sync_response(
    db: sqlite3.Connection,
    resource_id: int,
    user: sqlite3.Row,
    result: dict[str, Any],
) -> dict[str, Any]:
    return {
        "resource_id": resource_id,
        "version_no": int(result.get("version_no") or 0),
        "created": int(result.get("created") or 1),
        "resource": _serialize_resource(db, _resource_row(db, resource_id), user),
    }


def _ensure_title_sync_replay_visible(db: sqlite3.Connection, resource_id: int, user: sqlite3.Row) -> None:
    resource = _resource_row(db, resource_id)
    if resource is None or resource["deleted_at"] is not None or not can_view_resource(db, resource, user):
        raise HTTPException(403, "无查看权限")


@router.post("/api/resources/{resource_id}/title-sync/{session_id}/commit")
async def commit_resource_title_sync(
    resource_id: int,
    session_id: str,
    payload: MetadataPayload = Body(...),
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_dep),
    session: dict[str, Any] = Depends(_resource_import_locked_session),
    _: None = Depends(_require_resource_import_origin),
) -> dict[str, Any]:
    if "commit_result" in session:
        receipt = session["commit_result"]
        if int(receipt.get("resource_id") or 0) != int(resource_id):
            raise HTTPException(404, "标题同步结果与当前素材不匹配")
        _ensure_title_sync_replay_visible(db, resource_id, user)
        return _title_sync_response(db, resource_id, user, receipt)
    if session.get("purpose") != TITLE_SYNC_PURPOSE:
        raise HTTPException(400, "该会话不是标题同步预览")
    result = await _run_resource_import_job(
        commit_title_sync_sync,
        session_id,
        resource_id,
        payload,
        user,
        db,
        session,
    )
    return _title_sync_response(db, resource_id, user, result)


@router.post("/api/resources/{resource_id}/title-sync/{session_id}/commit-rebuild")
async def commit_resource_template_rebuild(
    resource_id: int,
    session_id: str,
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_dep),
    session: dict[str, Any] = Depends(_resource_import_locked_session),
    _: None = Depends(_require_resource_import_origin),
) -> dict[str, Any]:
    if "commit_result" in session:
        receipt = session["commit_result"]
        if int(receipt.get("resource_id") or 0) != int(resource_id):
            raise HTTPException(404, "模板重做结果与当前素材不匹配")
        _ensure_title_sync_replay_visible(db, resource_id, user)
        return _title_sync_response(db, resource_id, user, receipt)
    result = await _run_resource_import_job(
        commit_template_rebuild_sync,
        session_id,
        resource_id,
        user,
        db,
        session,
    )
    return _title_sync_response(db, resource_id, user, result)


@router.post("/api/resources/{resource_id}/title-sync/{session_id}/commit-title")
async def commit_resource_title_correction(
    resource_id: int,
    session_id: str,
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_dep),
    session: dict[str, Any] = Depends(_resource_import_locked_session),
    _: None = Depends(_require_resource_import_origin),
) -> dict[str, Any]:
    if "commit_result" in session:
        receipt = session["commit_result"]
        if int(receipt.get("resource_id") or 0) != int(resource_id):
            raise HTTPException(404, "标题纠正结果与当前素材不匹配")
        _ensure_title_sync_replay_visible(db, resource_id, user)
        return _title_sync_response(db, resource_id, user, receipt)
    result = await _run_resource_import_job(
        commit_template_title_sync,
        session_id,
        resource_id,
        user,
        db,
        session,
    )
    return _title_sync_response(db, resource_id, user, result)
