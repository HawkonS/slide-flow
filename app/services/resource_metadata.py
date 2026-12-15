"""Shared validation and persistence for editable resource metadata."""

from __future__ import annotations

import sqlite3

from app.core.permissions import can_manage_resource
from app.db import now_iso
from app.schemas.resources import MetadataPayload
from app.services.common import (
    _validate_resource_status,
    _validate_resource_subject,
    _validate_scope,
)
from app.services.resources import (
    _resource_row,
    _set_scope_tags,
    _set_scope_users,
)
from app.services.tagging import set_entity_tags
from fastapi import HTTPException


def apply_resource_metadata(
    db: sqlite3.Connection,
    resource_id: int,
    payload: MetadataPayload,
    user: sqlite3.Row,
) -> None:
    """Validate and write metadata inside the caller's open transaction.

    The caller owns BEGIN/COMMIT/ROLLBACK. Keeping this helper transaction
    agnostic lets title-sync save the renamed metadata and the new version
    atomically.
    """
    row = _resource_row(db, resource_id)
    if not can_manage_resource(db, row, user):
        raise HTTPException(403, "无管理权限")
    subject = _validate_resource_subject(payload.subject)
    status = _validate_resource_status(payload.status)
    visibility_scope = _validate_scope(payload.visibility_scope)
    management_scope = _validate_scope(payload.management_scope)
    if visibility_scope == "partial" and not payload.visible_user_ids and not payload.visible_user_tags:
        raise HTTPException(400, "可见范围为部分时请至少选择一位用户或一个用户标签")
    if management_scope == "partial" and not payload.manage_user_ids and not payload.manage_user_tags:
        raise HTTPException(400, "管理范围为部分时请至少选择一位用户或一个用户标签")
    db.execute(
        """
        UPDATE resources
        SET name = ?, subject = ?, tags = ?, status = ?, visibility_scope = ?, management_scope = ?, updated_by = ?, updated_at = ?
        WHERE id = ?
        """,
        (
            payload.name,
            subject,
            payload.tags,
            status,
            visibility_scope,
            management_scope,
            user["id"],
            now_iso(),
            resource_id,
        ),
    )
    set_entity_tags(
        db,
        relation_table="resource_tags",
        entity_column="resource_id",
        entity_id=resource_id,
        names=payload.tags,
        cache_table="resources",
        created_by=int(user["id"]),
    )
    _set_scope_users(db, "resource_visibility", resource_id, payload.visible_user_ids)
    _set_scope_users(db, "resource_management", resource_id, payload.manage_user_ids)
    _set_scope_tags(db, "resource_visibility_tags", resource_id, payload.visible_user_tags)
    _set_scope_tags(db, "resource_management_tags", resource_id, payload.manage_user_tags)
