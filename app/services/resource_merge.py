"""Merge one resource's complete version series into another resource."""

from __future__ import annotations

import json
import sqlite3
from typing import Any

from fastapi import HTTPException

from app.core.permissions import can_manage_resource, can_view_resource
from app.db import now_iso


def _resource_row_for_merge(db: sqlite3.Connection, resource_id: int) -> sqlite3.Row:
    row = db.execute(
        "SELECT * FROM resources WHERE id = ? AND deleted_at IS NULL",
        (resource_id,),
    ).fetchone()
    if row is None:
        raise HTTPException(404, "素材不存在或已删除，请刷新后重试")
    return row


def _version_rows(db: sqlite3.Connection, resource_id: int) -> list[sqlite3.Row]:
    return db.execute(
        "SELECT * FROM resource_versions WHERE resource_id = ? ORDER BY version_no, id",
        (resource_id,),
    ).fetchall()


def merge_resource_series(
    db: sqlite3.Connection,
    target_id: int,
    source_id: int,
    user: sqlite3.Row,
) -> dict[str, Any]:
    """Append every source version to the target and remove the source row.

    The caller owns the transaction. Version IDs are kept stable so show share
    snapshots and personal remarks continue to point at the same content; only
    the owning resource and the version number change.
    """
    target = _resource_row_for_merge(db, target_id)
    source = _resource_row_for_merge(db, source_id)
    if int(target["id"]) == int(source["id"]):
        raise HTTPException(400, "不能把素材合并到自身")
    if not can_view_resource(db, target, user) or not can_manage_resource(db, target, user):
        raise HTTPException(403, "需要目标素材的管理权限")
    if not can_view_resource(db, source, user) or not can_manage_resource(db, source, user):
        raise HTTPException(403, "需要来源素材的管理权限")

    target_versions = _version_rows(db, target_id)
    source_versions = _version_rows(db, source_id)
    if not target_versions:
        raise HTTPException(409, "目标素材没有有效版本，无法合并")
    if not source_versions:
        raise HTTPException(409, "来源素材没有可合并的版本")
    source_current_no = int(source["current_version"])
    source_current = next(
        (version for version in source_versions if int(version["version_no"]) == source_current_no),
        None,
    )
    if source_current is None or source_current["deleted_at"]:
        raise HTTPException(409, "来源素材的当前版本不可用，请先修复来源素材")

    # A show cannot hold the same resource twice. Refuse the merge before any
    # write so the operator can remove one of the two pages and retry.
    conflicts = db.execute(
        """
        SELECT DISTINCT s.id, s.name
        FROM show_resources sb
        JOIN show_resources sa
          ON sa.show_id = sb.show_id AND sa.resource_id = ?
        JOIN shows s ON s.id = sb.show_id
        WHERE sb.resource_id = ?
        ORDER BY s.id
        """,
        (target_id, source_id),
    ).fetchall()
    if conflicts:
        names = "、".join(f"《{row['name']}》" for row in conflicts[:5])
        suffix = "等" if len(conflicts) > 5 else ""
        raise HTTPException(
            409,
            f"放映 {names}{suffix} 同时包含这两个素材，请先移除来源页或目标页后再合并",
        )

    source_pages = db.execute(
        "SELECT * FROM show_resources WHERE resource_id = ? ORDER BY show_id, sort_order",
        (source_id,),
    ).fetchall()
    pinned_max = int(db.execute(
        "SELECT COALESCE(MAX(version_no), 0) FROM show_resources WHERE resource_id = ?",
        (target_id,),
    ).fetchone()[0])
    start = max(
        int(target["next_version_no"]) - 1,
        int(target["current_version"]),
        max((int(version["version_no"]) for version in target_versions), default=0),
        pinned_max,
    )
    mapping = {
        int(version["version_no"]): start + index
        for index, version in enumerate(source_versions, start=1)
    }
    for page in source_pages:
        if int(page["version_no"]) not in mapping:
            raise HTTPException(409, "来源素材被放映引用的版本不存在，请先清理来源放映页")

    # Move all versions, including archived ones, so no source files are left
    # behind and historical share snapshots keep their version IDs.
    for version in source_versions:
        db.execute(
            "UPDATE resource_versions SET resource_id = ?, version_no = ? WHERE id = ?",
            (target_id, mapping[int(version["version_no"])], int(version["id"])),
        )
    db.execute(
        "UPDATE personal_remarks SET resource_id = ? WHERE resource_id = ?",
        (target_id, source_id),
    )
    for page in source_pages:
        db.execute(
            "UPDATE show_resources SET resource_id = ?, version_no = ? WHERE show_id = ? AND resource_id = ?",
            (target_id, mapping[int(page["version_no"])], int(page["show_id"]), source_id),
        )
    source_show_ids = {int(page["show_id"]) for page in source_pages}
    for remark in db.execute(
        "SELECT * FROM show_remarks WHERE resource_id = ?",
        (source_id,),
    ).fetchall():
        if int(remark["show_id"]) not in source_show_ids:
            continue
        existing = db.execute(
            "SELECT 1 FROM show_remarks WHERE show_id = ? AND resource_id = ? AND user_id = ?",
            (int(remark["show_id"]), target_id, int(remark["user_id"])),
        ).fetchone()
        if existing is None:
            db.execute(
                "INSERT INTO show_remarks (show_id, resource_id, user_id, content_html, updated_at) VALUES (?, ?, ?, ?, ?)",
                (int(remark["show_id"]), target_id, int(remark["user_id"]),
                 remark["content_html"], remark["updated_at"]),
            )
    db.execute("DELETE FROM show_remarks WHERE resource_id = ?", (source_id,))

    shares_moved = int(db.execute(
        "SELECT COUNT(*) FROM resource_share_tokens WHERE resource_id = ?",
        (source_id,),
    ).fetchone()[0])
    db.execute(
        "UPDATE resource_share_tokens SET resource_id = ? WHERE resource_id = ?",
        (target_id, source_id),
    )
    pins_moved = int(db.execute(
        "SELECT COUNT(*) FROM user_pinned_resources WHERE resource_id = ?",
        (source_id,),
    ).fetchone()[0])
    db.execute(
        """
        INSERT OR IGNORE INTO user_pinned_resources (user_id, resource_id, pinned_at)
        SELECT user_id, ?, pinned_at FROM user_pinned_resources WHERE resource_id = ?
        """,
        (target_id, source_id),
    )

    for resource_id in (target_id, source_id):
        db.execute("DELETE FROM resource_fingerprints WHERE resource_id = ?", (resource_id,))
        db.execute("DELETE FROM resource_text_fingerprints WHERE resource_id = ?", (resource_id,))

    new_current = mapping[source_current_no]
    new_next = max(int(target["next_version_no"]), max(mapping.values()) + 1)
    ts = now_iso()
    db.execute(
        "UPDATE resources SET current_version = ?, next_version_no = ?, updated_by = ?, updated_at = ? WHERE id = ?",
        (new_current, new_next, int(user["id"]), ts, target_id),
    )
    # All child rows were remapped above; the remaining source metadata (tags,
    # scopes and detail token) belongs only to the removed duplicate.
    db.execute("DELETE FROM resources WHERE id = ?", (source_id,))
    db.execute(
        "INSERT INTO resource_dedup_events (actor_id, action, resource_id, related_resource_id, details, created_at)"
        " VALUES (?, 'merge_series', ?, ?, ?, ?)",
        (
            int(user["id"]), target_id, source_id,
            json.dumps({
                "source_name": source["name"],
                "source_versions": len(source_versions),
                "target_versions": len(target_versions),
                "new_current_version": new_current,
            }, ensure_ascii=False),
            ts,
        ),
    )
    return {
        "source_resource_id": source_id,
        "source_name": source["name"],
        "source_version_count": len(source_versions),
        "target_version_count_before": len(target_versions),
        "target_version_count_after": len(target_versions) + len(source_versions),
        "new_current_version": new_current,
        "new_next_version_no": new_next,
        "show_pages_moved": len(source_pages),
        "shares_moved": shares_moved,
        "pins_moved": pins_moved,
    }
