"""Routers / resources / queries."""

from __future__ import annotations

from app.core.permissions import library_admin_all_enabled, require_user
from app.routers.dependencies import (
    db_read_dep,
)
from app.services.common import (
    _reject_removed_query_params,
)
from app.services.resource_queries import (
    _build_resource_query_sql,
    resource_neighbors,
)
from app.services.resources import (
    _serialize_resources_lite,
)
from app.services.files import asset_preview_url
from app.services.tagging import entity_tag_names
from fastapi import APIRouter
from fastapi import Depends
from fastapi import Query
from fastapi import Request
from typing import Any
import sqlite3

router = APIRouter()


@router.get("/api/resources/{resource_id}/neighbors")
def get_resource_neighbors(
    resource_id: int,
    search: str = Query(""),
    tags: str = Query(""),
    tags_mode: str = Query("any"),
    subject: str = Query(""),
    status: str = Query("all"),
    permission: str = Query("all"),
    remark_common: str = Query("all"),
    remark_personal: str = Query("all"),
    sort: str = Query("updated_desc"),
    manageable_only: bool = Query(False),
    library: bool = Query(False),
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_read_dep),
) -> dict[str, Any]:
    include_admin_all = library_admin_all_enabled(db, user, library=library)
    return resource_neighbors(
        db, user, resource_id,
        search=search, tags=tags, tags_mode=tags_mode, subject=subject,
        status=status, permission=permission, remark_common=remark_common,
        remark_personal=remark_personal, sort=sort, manageable_only=manageable_only,
        include_admin_all=include_admin_all,
    )


def _resource_facets(
    db: sqlite3.Connection,
    where_clause: str,
    params: dict[str, Any],
) -> tuple[list[str], list[str]]:
    """Read filter facets from normalized tag relations, not the legacy cache."""
    rows = db.execute(
        f"""
        SELECT t.name AS tag_name, r.subject
        FROM resources r
        LEFT JOIN resource_tags rt ON rt.resource_id = r.id
        LEFT JOIN tags t ON t.id = rt.tag_id
        WHERE {where_clause}
        """,
        params,
    ).fetchall()
    all_tags = sorted({str(row["tag_name"]) for row in rows if row["tag_name"]})
    all_subjects = sorted({str(row["subject"]) for row in rows if row["subject"]})
    return all_tags, all_subjects


@router.get("/api/resources")
def list_resources(
    request: Request,
    page: int = Query(1, ge=1),
    page_size: int = Query(30, ge=1, le=200),
    search: str = Query(""),
    tags: str = Query(""),
    tags_mode: str = Query("any"),
    subject: str = Query(""),
    status: str = Query("all"),
    permission: str = Query("all"),
    remark_common: str = Query("all"),
    remark_personal: str = Query("all"),
    sort: str = Query("updated_desc"),
    manageable_only: bool = Query(False),
    library: bool = Query(False),
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_read_dep),
) -> dict[str, Any]:
    _reject_removed_query_params(request, "tag", "resource_type")
    include_admin_all = library_admin_all_enabled(db, user, library=library)
    # SQL 级分页：可见性 + 筛选 + 排序全部下推到 SQL
    where_clause, order_sql, params = _build_resource_query_sql(
        user, manageable_only=manageable_only,
        include_admin_all=include_admin_all,
        search=search, tags=tags, tags_mode=tags_mode,
        subject=subject, status=status,
        permission=permission, remark_common=remark_common,
        remark_personal=remark_personal, sort=sort,
        db=db,
    )
    all_tags, all_subjects = _resource_facets(db, where_clause, params)
    # 总数
    total: int = db.execute(
        f"SELECT COUNT(*) FROM resources r WHERE {where_clause}",
        params,
    ).fetchone()[0]
    # 分页取当前页
    offset = (page - 1) * page_size
    page_rows = db.execute(
        f"SELECT r.* FROM resources r WHERE {where_clause} ORDER BY {order_sql} LIMIT :lim OFFSET :off",
        {**params, "lim": page_size, "off": offset},
    ).fetchall()
    items = _serialize_resources_lite(db, page_rows, user)
    return {
        "items": items,
        "total": total,
        "page": page,
        "page_size": page_size,
        "all_tags": all_tags,
        "all_subjects": all_subjects,
    }


@router.get("/api/resources/ids")
def list_resource_ids(
    request: Request,
    search: str = Query(""),
    tags: str = Query(""),
    tags_mode: str = Query("any"),
    subject: str = Query(""),
    status: str = Query("all"),
    permission: str = Query("all"),
    remark_common: str = Query("all"),
    remark_personal: str = Query("all"),
    sort: str = Query("updated_desc"),
    manageable_only: bool = Query(False),
    library: bool = Query(False),
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_read_dep),
) -> dict[str, Any]:
    """返回当前筛选条件下所有资源的 ID 列表（不含完整数据，用于全选）。

    复用 list_resources 的 SQL WHERE 构建逻辑，确保权限/可见性/筛选行为一致。
    """
    _reject_removed_query_params(request, "tag", "resource_type")
    include_admin_all = library_admin_all_enabled(db, user, library=library)
    where_clause, order_sql, params = _build_resource_query_sql(
        user, manageable_only=manageable_only,
        include_admin_all=include_admin_all,
        search=search, tags=tags, tags_mode=tags_mode,
        subject=subject, status=status,
        permission=permission, remark_common=remark_common,
        remark_personal=remark_personal, sort=sort,
        db=db,
    )
    rows = db.execute(
        f"SELECT r.id FROM resources r WHERE {where_clause} ORDER BY {order_sql}", params,
    ).fetchall()
    return {"ids": [int(r["id"]) for r in rows]}


@router.get("/api/resources/pick")
def pick_resources(
    request: Request,
    page: int = Query(1, ge=1),
    page_size: int = Query(30, ge=1, le=100),
    search: str = Query(""),
    tags: str = Query(""),
    tags_mode: str = Query("any"),
    subject: str = Query(""),
    status: str = Query("all"),
    permission: str = Query("all"),
    remark_common: str = Query("all"),
    remark_personal: str = Query("all"),
    sort: str = Query("updated_desc"),
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_read_dep),
) -> dict[str, Any]:
    """轻量级资源选择接口：SQL 级分页 + 多维筛选 + 排序，返回最小数据集"""
    _reject_removed_query_params(request, "tag", "resource_type")
    where_clause, order_sql, params = _build_resource_query_sql(
        user, search=search, tags=tags, tags_mode=tags_mode,
        subject=subject, status=status,
        permission=permission, remark_common=remark_common,
        remark_personal=remark_personal, sort=sort,
        db=db,
    )
    all_tags, all_subjects = _resource_facets(db, where_clause, params)
    # 总数
    total: int = db.execute(
        f"SELECT COUNT(*) FROM resources r WHERE {where_clause}", params,
    ).fetchone()[0]
    # 分页取当前页
    offset = (page - 1) * page_size
    page_rows = db.execute(
        f"SELECT r.* FROM resources r WHERE {where_clause} ORDER BY {order_sql} LIMIT :lim OFFSET :off",
        {**params, "lim": page_size, "off": offset},
    ).fetchall()
    # 构造轻量结果：批量序列化后再投影，避免逐行查询版本和标签。
    serialized = _serialize_resources_lite(db, page_rows, user)
    items = [
        {
            "id": item["id"],
            "name": item["name"],
            "tags": item["tags"],
            "subject": item["subject"] or "",
            "updated_at": item["updated_at"],
            "created_at": item["created_at"],
            "preview_url": (item.get("current") or {}).get("preview_url"),
        }
        for item in serialized
    ]
    return {
        "items": items,
        "total": total,
        "page": page,
        "page_size": page_size,
        "all_tags": all_tags,
        "all_subjects": all_subjects,
    }


@router.get("/api/resources/pick-ids")
def pick_resources_all_ids(
    request: Request,
    search: str = Query(""),
    tags: str = Query(""),
    tags_mode: str = Query("any"),
    subject: str = Query(""),
    status: str = Query("all"),
    permission: str = Query("all"),
    remark_common: str = Query("all"),
    remark_personal: str = Query("all"),
    sort: str = Query("updated_desc"),
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_read_dep),
) -> dict[str, Any]:
    """返回当前筛选条件下所有资源的 ID 列表（用于全部全选），SQL 级筛选"""
    _reject_removed_query_params(request, "tag", "resource_type")
    where_clause, _, params = _build_resource_query_sql(
        user, search=search, tags=tags, tags_mode=tags_mode,
        subject=subject, status=status,
        permission=permission, remark_common=remark_common,
        remark_personal=remark_personal, sort=sort,
        db=db,
    )
    rows = db.execute(
        f"SELECT r.id FROM resources r WHERE {where_clause}", params,
    ).fetchall()
    return {"ids": [int(r["id"]) for r in rows]}
