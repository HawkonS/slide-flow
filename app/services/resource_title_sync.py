"""Link renaming a single-page resource to its slide title and iteration preview."""

from __future__ import annotations

import logging
import re
import shutil
import sqlite3
import time
import unicodedata
from pathlib import Path
from typing import Any

from fastapi import HTTPException

from app.core.fonts import missing_fonts
from app.core.permissions import can_manage_resource
from app.core.ppt import detect_ppt_fonts
from app.core.ppt_modules.titles import (
    TitleEditError,
    apply_template_title,
    extract_pptx_titles,
    replace_pptx_title,
)
from app.db import known_font_aliases, now_iso
from app.schemas.resources import MetadataPayload
from app.services.common import _json_loads
from app.services.files import _resource_file_abs, materialization_scope
from app.services.resource_import.commit import _commit_resource_iteration_sync
from app.services.resource_import.limits import RESOURCE_IMPORT_MAX_NAME_LENGTH, RESOURCE_IMPORT_TTL
from app.services.resource_import.sessions import (
    _write_resource_import_session,
    reserve_resource_import_directory,
)
from app.services.resource_metadata import apply_resource_metadata
from app.services.resources import _resource_row, _version_row
from app.services.templates import _template_row, can_view_template

logger = logging.getLogger(__name__)

TITLE_SYNC_PURPOSE = "title_sync"
_NAME_WHITESPACE_RE = re.compile(r"[\s\u200b-\u200d\ufeff]+")

_UNSUPPORTED_MESSAGES = {
    "template_required": "请先选择一个标准模板",
    "no_title_placeholder": "该页没有标准标题占位符，请选择一个带标题占位符的标准模板作为标题样式",
    "not_single_slide": "仅单页 PPT 支持标题联动",
    "source_unavailable": "找不到当前版本的 PPT 源文件，无法同步标题",
    "already_matches": "页面标题已经是该名称，无需同步",
    "missing_fonts": "当前版本包含缺失字体，请先通过版本迭代处理",
    "unreadable": "无法读取当前版本的 PPT 源文件",
    "template_no_title_placeholder": "该标准模板没有可用的标题占位符，请换一个",
    "template_not_single_slide": "该标准模板不是单页模板，请换一个",
    "template_unreadable": "无法读取该标准模板，请换一个",
    "template_source_unavailable": "找不到该标准模板的源文件，请换一个",
    "template_title_unsupported": "该标准模板的标题含有图片或链接，暂不支持作为标题样式",
    "has_title_placeholder": "该页已有标准标题占位符，无需套用模板",
    "empty_current_title": "请填写当前页面上的标题",
    "current_title_not_found": "页面上没有与填写的当前标题完全相同的文字，未做修改，请重新核对",
    "current_title_ambiguous": "找到多个文字相同的标题文本，无法确定要删除哪一个，未做修改；请改用标准模板重做整页",
}


def normalize_title_sync_name(value: str) -> str:
    if not isinstance(value, str):
        raise HTTPException(400, "资源名称格式不正确")
    if any(ord(char) < 32 or ord(char) == 127 for char in value):
        raise HTTPException(400, "资源名称不能包含控制字符")
    visible = "".join(
        " " if char.isspace() else "" if unicodedata.category(char) == "Cf" else char
        for char in value
    )
    name = _NAME_WHITESPACE_RE.sub(" ", visible).strip()
    if not name:
        raise HTTPException(400, "请填写资源名称")
    if len(name) > RESOURCE_IMPORT_MAX_NAME_LENGTH:
        raise HTTPException(400, f"资源名称不能超过 {RESOURCE_IMPORT_MAX_NAME_LENGTH} 个字符")
    return name


def _unsupported(reason: str) -> dict[str, Any]:
    return {
        "supported": False,
        "reason": reason,
        "message": _UNSUPPORTED_MESSAGES.get(reason, "该素材暂不支持标题联动"),
    }


def extract_resource_page_title(
    db: sqlite3.Connection,
    resource_id: int,
    user: sqlite3.Row,
) -> dict[str, Any]:
    """Return the visible title of the current version's single page.

    This reuse of the import-time extractor is read-only: the resource name is
    only filled in the edit form, and the existing title-sync preview flow
    remains responsible for any persisted rename or iteration.
    """
    resource = _resource_row(db, resource_id)
    if not can_manage_resource(db, resource, user):
        raise HTTPException(403, "无管理权限")
    version = _version_row(db, resource_id)
    with materialization_scope():
        source_path = _resource_file_abs(version["ppt_path"])
        if source_path is None or not source_path.is_file():
            raise HTTPException(404, "找不到当前版本的 PPT 源文件，无法提取标题")
        titles = extract_pptx_titles(source_path)
    return {"title": titles[0] if titles else ""}


def create_title_sync_preview(
    db: sqlite3.Connection,
    resource_id: int,
    raw_name: str,
    user: sqlite3.Row,
    template_id: int | None = None,
    rebuild_from_template: bool = False,
    current_title: str | None = None,
) -> dict[str, Any]:
    """Rewrite a temporary copy of the current version and open a render session.

    Without a real title placeholder, a selected standard template can supply
    a title placeholder; the guessed old title is removed in that temporary
    copy only. Nothing in the resource, its versions or its stored assets is
    modified. The caller receives a standard resource-import session id for
    previewing and cancelling; only the dedicated commit endpoint may iterate it.
    """
    name = normalize_title_sync_name(raw_name)
    resource = _resource_row(db, resource_id)
    if not can_manage_resource(db, resource, user):
        raise HTTPException(403, "无管理权限")
    if rebuild_from_template and template_id is None:
        return _unsupported("template_required")
    manual_current_title = (
        _NAME_WHITESPACE_RE.sub(" ", current_title).strip()
        if isinstance(current_title, str)
        else ""
    )
    if manual_current_title and (template_id is None or rebuild_from_template):
        return _unsupported("template_required")
    version = _version_row(db, resource_id)
    font_names = [str(value) for value in _json_loads(version["font_names"], []) if str(value).strip()]
    missing = sorted(
        {str(value) for value in _json_loads(version["missing_fonts"], []) if str(value).strip()}
        | set(missing_fonts(font_names, known_font_aliases(db)))
    )
    if missing and not rebuild_from_template:
        return _unsupported("missing_fonts")

    session_id: str | None = None
    temp_dir: Path | None = None
    template_name: str | None = None
    removed_title = ""
    try:
        with materialization_scope():
            template_row = None
            template_path = None
            if template_id is not None:
                template_row = _template_row(db, template_id)
                if not can_view_template(db, template_row, user):
                    raise HTTPException(403, "无权使用该标准模板")
                template_name = str(template_row["name"] or "")
                template_path = _resource_file_abs(template_row["office_path"])
                if template_path is None or not template_path.is_file():
                    return _unsupported("template_source_unavailable")
            if rebuild_from_template and template_path is not None:
                source_path = template_path
            else:
                source_path = _resource_file_abs(version["ppt_path"])
                if source_path is None or not source_path.is_file():
                    return _unsupported("source_unavailable")
            session_id, temp_dir = reserve_resource_import_directory(
                required_bytes=max(1, source_path.stat().st_size),
            )
            target_path = temp_dir / "title_sync_source.pptx"
            try:
                if rebuild_from_template and template_path is not None:
                    old_title = replace_pptx_title(template_path, target_path, name)
                    removed_title = ""
                elif template_id is None:
                    old_title = replace_pptx_title(source_path, target_path, name)
                elif template_path is not None:
                    applied = apply_template_title(
                        source_path,
                        template_path,
                        target_path,
                        name,
                        remove_title=manual_current_title or None,
                    )
                    old_title = applied.get("old_title", "")
                    removed_title = applied.get("removed_title", "")
                else:
                    shutil.rmtree(temp_dir, ignore_errors=True)
                    return _unsupported("template_source_unavailable")
            except TitleEditError as exc:
                shutil.rmtree(temp_dir, ignore_errors=True)
                if rebuild_from_template:
                    reason = {
                        "no_title_placeholder": "template_no_title_placeholder",
                        "not_single_slide": "template_not_single_slide",
                        "source_unavailable": "template_source_unavailable",
                    }.get(exc.reason, exc.reason)
                    return _unsupported(reason)
                return _unsupported(exc.reason)
            if template_id is None and old_title == name:
                shutil.rmtree(temp_dir, ignore_errors=True)
                return _unsupported("already_matches")

            try:
                detected_fonts = detect_ppt_fonts(target_path)
            except Exception:
                detected_fonts = font_names
            session = {
                "session_id": session_id,
                "owner_id": int(user["id"]),
                "mode": "ppt",
                "purpose": TITLE_SYNC_PURPOSE,
                "resource_id": int(resource_id),
                "base_name": str(resource["name"] or ""),
                "base_version_id": int(version["id"]),
                "base_version_no": int(version["version_no"]),
                # overwrite imports mutate this row in place (same id/no), so
                # the stored file identities are part of the optimistic lock.
                "base_ppt_path": str(version["ppt_path"] or ""),
                "base_png_path": str(version["png_path"] or ""),
                "target_name": name,
                "old_title": old_title,
                "rebuild_from_template": bool(rebuild_from_template),
                "manual_title_removal": bool(manual_current_title),
                "template_title_replacement": bool(template_id is not None and not rebuild_from_template),
                "temp_dir": str(temp_dir),
                "source_path": str(target_path),
                "slide_count": 1,
                "fonts": detected_fonts,
                "missing_fonts": [],
                "preview_paths": [],
                "preview_status": "pending",
                "preview_error": None,
                "expires_at": time.time() + RESOURCE_IMPORT_TTL,
            }
            _write_resource_import_session(session)
    except HTTPException:
        if temp_dir is not None and session_id is not None:
            shutil.rmtree(temp_dir, ignore_errors=True)
        raise
    except Exception:
        if temp_dir is not None and session_id is not None:
            shutil.rmtree(temp_dir, ignore_errors=True)
        logger.exception("Title sync preview creation failed resource_id=%s", resource_id)
        raise HTTPException(400, "生成标题预览失败，请重试")

    return {
        "supported": True,
        "session_id": session_id,
        "resource_id": int(resource_id),
        "base_version_no": int(version["version_no"]),
        "old_title": old_title,
        "new_title": name,
        "template_id": template_id,
        "template_name": template_name,
        "removed_title": removed_title or None,
    }


def commit_title_sync_sync(
    session_id: str,
    resource_id: int,
    payload: MetadataPayload,
    user: sqlite3.Row,
    db: sqlite3.Connection,
    session: dict[str, Any],
) -> dict[str, Any]:
    """Apply the edited metadata and iterate to the rendered title version atomically."""
    if session.get("purpose") != TITLE_SYNC_PURPOSE:
        raise HTTPException(400, "该会话不是标题同步预览")
    if session.get("rebuild_from_template") or session.get("manual_title_removal"):
        raise HTTPException(400, "模板标题预览请使用专用确认接口")
    if int(session.get("resource_id") or 0) != int(resource_id):
        raise HTTPException(404, "标题预览与当前素材不匹配")
    target_name = normalize_title_sync_name(payload.name)
    if target_name != session.get("target_name"):
        raise HTTPException(409, "素材名称已变化，请重新生成标题预览")
    resource = _resource_row(db, resource_id)
    if not can_manage_resource(db, resource, user):
        raise HTTPException(403, "无管理权限")

    def apply_title_metadata(commit_db: sqlite3.Connection) -> None:
        apply_resource_metadata(
            commit_db,
            resource_id,
            payload.model_copy(update={"name": target_name}),
            user,
        )
        # A new version invalidates cached duplicate-detection inputs.
        commit_db.execute("DELETE FROM resource_fingerprints WHERE resource_id = ?", (resource_id,))
        commit_db.execute("DELETE FROM resource_text_fingerprints WHERE resource_id = ?", (resource_id,))

    old_title = str(session.get("old_title") or "")
    change_note = f"标题改名：{old_title} → {target_name}"
    if len(change_note) > 500:
        change_note = change_note[:499] + "…"
    # _commit_resource_iteration_sync performs hashing and asset uploads
    # before opening the short write transaction; the metadata write and base
    # version check then happen inside that same transaction.
    return _commit_resource_iteration_sync(
        session_id,
        resource_id,
        {
            "change_note": change_note,
            "inherit_personal_remarks": True,
            "inherit_common_remark": True,
        },
        user,
        db,
        session,
        allow_title_sync=True,
        before_commit=apply_title_metadata,
    )


def commit_template_rebuild_sync(
    session_id: str,
    resource_id: int,
    user: sqlite3.Row,
    db: sqlite3.Connection,
    session: dict[str, Any],
) -> dict[str, Any]:
    """Publish a template-based replacement as the next version without changing metadata except the name."""
    if session.get("purpose") != TITLE_SYNC_PURPOSE or not session.get("rebuild_from_template"):
        raise HTTPException(400, "该会话不是标准模板重做预览")
    if int(session.get("resource_id") or 0) != int(resource_id):
        raise HTTPException(404, "模板预览与当前素材不匹配")
    target_name = normalize_title_sync_name(str(session.get("target_name") or ""))
    resource = _resource_row(db, resource_id)
    if not can_manage_resource(db, resource, user):
        raise HTTPException(403, "无管理权限")

    def apply_name(commit_db: sqlite3.Connection) -> None:
        commit_db.execute(
            "UPDATE resources SET name = ?, updated_by = ?, updated_at = ? WHERE id = ?",
            (target_name, int(user["id"]), now_iso(), resource_id),
        )
        commit_db.execute("DELETE FROM resource_fingerprints WHERE resource_id = ?", (resource_id,))
        commit_db.execute("DELETE FROM resource_text_fingerprints WHERE resource_id = ?", (resource_id,))

    return _commit_resource_iteration_sync(
        session_id,
        resource_id,
        {
            "change_note": f"标准模板重做：{target_name}"[:500],
            "inherit_personal_remarks": False,
            "inherit_common_remark": False,
        },
        user,
        db,
        session,
        allow_title_sync=True,
        before_commit=apply_name,
    )


def commit_template_title_sync(
    session_id: str,
    resource_id: int,
    user: sqlite3.Row,
    db: sqlite3.Connection,
    session: dict[str, Any],
) -> dict[str, Any]:
    """Publish a template title replacement after an automatically or explicitly removed old title."""
    if (
        session.get("purpose") != TITLE_SYNC_PURPOSE
        or session.get("rebuild_from_template")
        or not (session.get("manual_title_removal") or session.get("template_title_replacement"))
    ):
        raise HTTPException(400, "该会话不是页面标题纠正预览")
    if int(session.get("resource_id") or 0) != int(resource_id):
        raise HTTPException(404, "标题纠正预览与当前素材不匹配")
    target_name = normalize_title_sync_name(str(session.get("target_name") or ""))
    resource = _resource_row(db, resource_id)
    if not can_manage_resource(db, resource, user):
        raise HTTPException(403, "无管理权限")

    def apply_name(commit_db: sqlite3.Connection) -> None:
        commit_db.execute(
            "UPDATE resources SET name = ?, updated_by = ?, updated_at = ? WHERE id = ?",
            (target_name, int(user["id"]), now_iso(), resource_id),
        )
        commit_db.execute("DELETE FROM resource_fingerprints WHERE resource_id = ?", (resource_id,))
        commit_db.execute("DELETE FROM resource_text_fingerprints WHERE resource_id = ?", (resource_id,))

    return _commit_resource_iteration_sync(
        session_id,
        resource_id,
        {
            "change_note": f"纠正页面标题：{target_name}"[:500],
            "inherit_personal_remarks": True,
            "inherit_common_remark": True,
        },
        user,
        db,
        session,
        allow_title_sync=True,
        before_commit=apply_name,
    )


__all__ = [
    "TITLE_SYNC_PURPOSE",
    "normalize_title_sync_name",
    "create_title_sync_preview",
    "commit_title_sync_sync",
    "commit_template_rebuild_sync",
    "commit_template_title_sync",
]
