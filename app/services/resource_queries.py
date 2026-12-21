"""Services / resource queries."""

from __future__ import annotations

from app.core.permissions import is_system_admin
from app.services.tagging import tag_relation_join
from typing import Any
import sqlite3


def _parse_csv(value: str) -> list[str]:
    """将逗号分隔（中英文逗号）的字符串解析为去重去空的列表，保持出现顺序"""
    if not value:
        return []
    seen: set[str] = set()
    out: list[str] = []
    for piece in value.replace("，", ",").split(","):
        piece = piece.strip()
        if piece and piece not in seen:
            seen.add(piece)
            out.append(piece)
    return out


def _resource_visibility_sql(
    user: sqlite3.Row,
    alias: str = "r",
    manageable_only: bool = False,
    db: sqlite3.Connection | None = None,
    include_admin_all: bool | None = None,
) -> tuple[str, dict[str, Any]]:
    """构建资源可见性 + 可管理性 SQL WHERE 片段。

    将 Python 层的 can_view_resource / can_manage_resource 判定
    完全下推到 SQL，避免全表加载到内存。
    """
    uid = int(user["id"])
    params: dict[str, Any] = {"vis_uid": uid}
    visibility_tag_join = (
        tag_relation_join(db, "resource_visibility_tags", "rvt")
        if db is not None
        else "ut.tag_name = rvt.tag_name"
    )
    management_tag_join = (
        tag_relation_join(db, "resource_management_tags", "rmt")
        if db is not None
        else "ut.tag_name = rmt.tag_name"
    )

    admin_all = is_system_admin(user) and (
        include_admin_all is None or include_admin_all
    )
    if admin_all:
        cond = "1=1"
    else:
        cond = (
            f"({alias}.owner_id = :vis_uid"
            f" OR {alias}.visibility_scope = 'public'"
            f" OR ({alias}.visibility_scope = 'partial' AND {alias}.id IN"
            f" (SELECT resource_id FROM resource_visibility WHERE user_id = :vis_uid))"
            f" OR ({alias}.visibility_scope = 'partial' AND {alias}.id IN"
            f" (SELECT rvt.resource_id FROM resource_visibility_tags rvt"
            f" JOIN user_tags ut ON {visibility_tag_join}"
            f" WHERE ut.user_id = :vis_uid)))"
        )

    if manageable_only:
        params["mgmt_uid"] = uid
        if not is_system_admin(user):
            cond += (
                f" AND ({alias}.owner_id = :mgmt_uid"
                f" OR {alias}.management_scope = 'public'"
                f" OR ({alias}.management_scope = 'partial' AND {alias}.id IN"
                f" (SELECT resource_id FROM resource_management WHERE user_id = :mgmt_uid))"
                f" OR ({alias}.management_scope = 'partial' AND {alias}.id IN"
                f" (SELECT rmt.resource_id FROM resource_management_tags rmt"
                f" JOIN user_tags ut ON {management_tag_join}"
                f" WHERE ut.user_id = :mgmt_uid)))"
            )

    return cond, params


def _csv_tag_sql_match(
    column: str, tag: str, param_name: str
) -> tuple[str, dict[str, str]]:
    """CSV 存储的标签字段的 SQL 精确子串匹配。

    用 ',col,' LIKE '%,tag,%' 模式避免 'java' 误匹配 'javascript'。
    """
    return (
        f"(',' || COALESCE({column}, '') || ',') LIKE :{param_name}",
        {param_name: f"%,{tag},%"},
    )


def _build_resource_query_sql(
    user: sqlite3.Row,
    *,
    manageable_only: bool = False,
    include_admin_all: bool | None = None,
    search: str = "",
    tags: str = "",
    tags_mode: str = "any",
    subject: str = "",
    status: str = "all",
    permission: str = "all",
    remark_common: str = "all",
    remark_personal: str = "all",
    sort: str = "updated_desc",
    db: sqlite3.Connection | None = None,
) -> tuple[str, str, dict[str, Any]]:
    """构建资源列表 SQL WHERE 条件 + 排序。

    返回 (where_clause, order_sql, params_dict)。
    调用方自行拼接 SELECT / COUNT 语句。
    """
    vis_cond, params = _resource_visibility_sql(
        user,
        "r",
        manageable_only,
        db=db,
        include_admin_all=include_admin_all,
    )
    management_tag_join = (
        tag_relation_join(db, "resource_management_tags", "rmt")
        if db is not None
        else "ut.tag_name = rmt.tag_name"
    )

    where_parts = [vis_cond, "r.deleted_at IS NULL"]

    # ── 标量筛选 ──
    if status and status != "all":
        where_parts.append("COALESCE(r.status, 'active') = :fl_status")
        params["fl_status"] = status
    if subject and subject != "all":
        where_parts.append("COALESCE(r.subject, '') = :fl_subject")
        params["fl_subject"] = subject
    # permission 筛选
    if permission == "created":
        where_parts.append("r.owner_id = :perm_uid")
        params["perm_uid"] = int(user["id"])
    elif permission == "managed":
        m_uid = int(user["id"])
        if not is_system_admin(user):
            where_parts.append(
                "(r.owner_id = :m_uid"
                " OR r.management_scope = 'public'"
                " OR (r.management_scope = 'partial' AND r.id IN"
                " (SELECT resource_id FROM resource_management WHERE user_id = :m_uid))"
                " OR (r.management_scope = 'partial' AND r.id IN"
                " (SELECT rmt.resource_id FROM resource_management_tags rmt"
                f" JOIN user_tags ut ON {management_tag_join}"
                " WHERE ut.user_id = :m_uid)))"
            )
            params["m_uid"] = m_uid

    # 搜索
    q = search.strip()
    if q:
        where_parts.append(
            "(LOWER(COALESCE(r.name, '')) LIKE :fl_q"
            " OR LOWER(COALESCE(r.subject, '')) LIKE :fl_q)"
        )
        params["fl_q"] = f"%{q.lower()}%"

    # 标签筛选：使用规范化关联表，避免对 CSV 文本做 LIKE 扫描。
    tag_list = _parse_csv(tags)
    if tag_list:
        mode = (tags_mode or "any").lower()
        if mode == "all":
            for i, t in enumerate(tag_list):
                param_name = f"tg{i}"
                where_parts.append(
                    "EXISTS (SELECT 1 FROM resource_tags rt "
                    "JOIN tags tag_def ON tag_def.id = rt.tag_id "
                    f"WHERE rt.resource_id = r.id AND tag_def.name = :{param_name})"
                )
                params[param_name] = t
        else:
            or_parts = []
            for i, t in enumerate(tag_list):
                param_name = f"tg{i}"
                or_parts.append(
                    "EXISTS (SELECT 1 FROM resource_tags rt "
                    "JOIN tags tag_def ON tag_def.id = rt.tag_id "
                    f"WHERE rt.resource_id = r.id AND tag_def.name = :{param_name})"
                )
                params[param_name] = t
            where_parts.append(f"({' OR '.join(or_parts)})")

    # 通用备注筛选
    if remark_common == "has":
        where_parts.append(
            "EXISTS (SELECT 1 FROM resource_versions rv"
            " WHERE rv.resource_id = r.id AND rv.version_no = r.current_version"
            " AND rv.common_remark_html IS NOT NULL"
            " AND TRIM(REPLACE(REPLACE(rv.common_remark_html, '<', ' '), '>', ' ')) != '')"
        )
    elif remark_common == "none":
        where_parts.append(
            "NOT EXISTS (SELECT 1 FROM resource_versions rv"
            " WHERE rv.resource_id = r.id AND rv.version_no = r.current_version"
            " AND rv.common_remark_html IS NOT NULL"
            " AND TRIM(REPLACE(REPLACE(rv.common_remark_html, '<', ' '), '>', ' ')) != '')"
        )

    # 个人备注筛选
    if remark_personal == "has":
        where_parts.append(
            "EXISTS (SELECT 1 FROM personal_remarks pr"
            " WHERE pr.resource_id = r.id AND pr.user_id = :pr_uid"
            " AND TRIM(REPLACE(REPLACE(pr.content_html, '<', ' '), '>', ' ')) != '')"
        )
        params["pr_uid"] = int(user["id"])
    elif remark_personal == "none":
        where_parts.append(
            "NOT EXISTS (SELECT 1 FROM personal_remarks pr"
            " WHERE pr.resource_id = r.id AND pr.user_id = :pr_uid"
            " AND TRIM(REPLACE(REPLACE(pr.content_html, '<', ' '), '>', ' ')) != '')"
        )
        params["pr_uid"] = int(user["id"])

    where_clause = " AND ".join(where_parts)

    # 排序
    sort_key = sort if sort in _PICK_SORT_KEYS else "updated_desc"
    if sort_key.startswith("name"):
        name_order = "DESC" if sort_key.endswith("_desc") else "ASC"
        order = f"LOWER(COALESCE(r.name, '')) {name_order}, r.id ASC"
    elif sort_key.startswith("created"):
        # Pages from one import batch share a timestamp. Keep their
        # auto-increment order so the PPT page order remains visible.
        time_order = "DESC" if sort_key.endswith("_desc") else "ASC"
        order = f"COALESCE(julianday(r.created_at), -1) {time_order}, r.id ASC"
    else:
        # Pages from one import batch share a timestamp. Keep their
        # auto-increment order so the PPT page order remains visible.
        time_order = "DESC" if sort_key.endswith("_desc") else "ASC"
        order = f"COALESCE(julianday(r.updated_at), -1) {time_order}, r.id ASC"

    return where_clause, order, params


_PICK_SORT_KEYS = {
    "updated_desc",
    "updated_asc",
    "created_desc",
    "created_asc",
    "name_desc",
    "name_asc",
}


def resource_neighbors(
    db: sqlite3.Connection,
    user: sqlite3.Row,
    resource_id: int,
    **filters: Any,
) -> dict[str, Any]:
    """Find adjacent visible resources in the same filtered, ordered list."""
    where_clause, order_sql, params = _build_resource_query_sql(user, db=db, **filters)
    rows = db.execute(
        f"""
        WITH ordered AS (
            SELECT r.id, r.name, r.detail_token,
                   ROW_NUMBER() OVER (ORDER BY {order_sql}) AS position,
                   COUNT(*) OVER () AS total
            FROM resources r WHERE {where_clause}
        ), current AS (
            SELECT position FROM ordered WHERE id = :current_id
        )
        SELECT ordered.* FROM ordered, current
        WHERE ordered.position BETWEEN current.position - 1 AND current.position + 1
        ORDER BY ordered.position
        """,
        {**params, "current_id": resource_id},
    ).fetchall()
    current = next((row for row in rows if row["id"] == resource_id), None)
    if current is None:
        return {"previous": None, "next": None, "position": None, "total": 0}

    def adjacent(position: int) -> dict[str, Any] | None:
        row = next((row for row in rows if row["position"] == position), None)
        return {key: row[key] for key in ("id", "name", "detail_token")} if row else None

    return {
        "previous": adjacent(current["position"] - 1),
        "next": adjacent(current["position"] + 1),
        "position": current["position"],
        "total": current["total"],
    }
