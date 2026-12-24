from __future__ import annotations

import sqlite3

from fastapi import Depends, HTTPException, Request

from app.db import get_read_db, now_iso, release_db
from app.core.security import read_session_claims
from app.config import settings
from app.services.tagging import tag_relation_join


# 角色常量
ROLE_SYSTEM_ADMIN = "system_admin"   # 系统管理员：可管理全部素材和系统配置
ROLE_OPERATIONS_ADMIN = "admin"     # 运营管理员：素材管理能力与系统管理员一致
ROLE_USER = "user"                  # 普通用户

ADMIN_ROLES = (ROLE_SYSTEM_ADMIN, ROLE_OPERATIONS_ADMIN)

LIBRARY_VISIBILITY_PREF_KEY = "library_visibility"
LIBRARY_VISIBILITY_SELF = "self"
LIBRARY_VISIBILITY_ALL = "all"


# ── Session Cookie 名称 ──
SESSION_COOKIE = "slide_flow_session"


def _current_user_from_request(request: Request, db: sqlite3.Connection) -> dict | None:
    """从请求中提取当前登录用户。

    角色信息必须从数据库实时读取。应用通常以多个 Gunicorn worker 运行，
    进程内缓存无法在用户角色变更后同步到其它 worker，会导致刚授予系统
    管理员权限的用户在一段时间内仍被旧角色拦截（尤其是用户管理页面）。
    """
    token = request.cookies.get(SESSION_COOKIE)
    if not token:
        return None
    claims = read_session_claims(token, settings.secret_key)
    if claims is None:
        return None
    user_id, session_version = claims

    # 每次鉴权都查库，确保多 worker 下角色变更立即生效。
    row = db.execute("SELECT * FROM users WHERE id = ?", (int(user_id),)).fetchone()
    if row is None:
        return None
    if int(row["session_version"]) != session_version:
        return None

    return dict(row)


def _auth_db_dep():
    db = get_read_db()
    try:
        yield db
    finally:
        release_db(db, readonly=True)


def require_user(
    request: Request,
    db: sqlite3.Connection = Depends(_auth_db_dep),
) -> dict:
    """依赖注入：要求用户已登录"""
    user = _current_user_from_request(request, db)
    if user is None:
        raise HTTPException(401, "请先登录")
    if user.get("must_change_pwd") and request.url.path not in {
        "/api/me",
        "/api/auth/change-password",
        "/api/auth/logout",
    }:
        raise HTTPException(403, "请先修改临时密码后再继续使用")
    return user


def require_admin(user: dict = Depends(require_user)) -> dict:
    """依赖注入：要求运营管理员或系统管理员权限"""
    if user["role"] not in ADMIN_ROLES:
        raise HTTPException(403, "需要运营管理员或系统管理员权限")
    return user


def require_system_admin(user: dict = Depends(require_user)) -> dict:
    """依赖注入：要求系统管理员权限"""
    if user["role"] != ROLE_SYSTEM_ADMIN:
        raise HTTPException(403, "需要系统管理员权限")
    return user


def is_system_admin(user: sqlite3.Row) -> bool:
    return user["role"] == ROLE_SYSTEM_ADMIN


def is_admin(user: sqlite3.Row) -> bool:
    """运营管理员或系统管理员。"""
    return user["role"] in ADMIN_ROLES


def get_library_visibility_mode(db: sqlite3.Connection, user: sqlite3.Row | dict) -> str:
    """Return the active material-library browsing mode for an administrator.

    Missing, invalid, or non-admin preferences fall back to ordinary user
    visibility. The preference only narrows material-library lists; both admin
    roles retain their normal view and management capabilities.
    """
    if not is_admin(user):
        return LIBRARY_VISIBILITY_SELF
    try:
        row = db.execute(
            "SELECT pref_value FROM user_preferences WHERE user_id = ? AND pref_key = ?",
            (int(user["id"]), LIBRARY_VISIBILITY_PREF_KEY),
        ).fetchone()
    except sqlite3.OperationalError as exc:
        # Legacy schemas used by upgrade checks may predate user_preferences.
        if "no such table: user_preferences" in str(exc):
            return LIBRARY_VISIBILITY_SELF
        raise
    if row is not None and row["pref_value"] == LIBRARY_VISIBILITY_ALL:
        return LIBRARY_VISIBILITY_ALL
    return LIBRARY_VISIBILITY_SELF


def set_library_visibility_mode(db: sqlite3.Connection, user_id: int, mode: str) -> None:
    """Persist the validated library browsing mode for one account."""
    if mode not in (LIBRARY_VISIBILITY_SELF, LIBRARY_VISIBILITY_ALL):
        raise ValueError("unsupported library visibility mode")
    db.execute(
        """
        INSERT INTO user_preferences (user_id, pref_key, pref_value, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(user_id, pref_key) DO UPDATE SET
            pref_value = excluded.pref_value,
            updated_at = excluded.updated_at
        """,
        (int(user_id), LIBRARY_VISIBILITY_PREF_KEY, mode, now_iso()),
    )


def library_admin_all_enabled(
    db: sqlite3.Connection,
    user: sqlite3.Row | dict,
    *,
    library: bool,
) -> bool:
    """Whether this request may include content outside the user's own visibility.

    Material-library requests honor the saved preference for either admin role.
    Management and other administrative surfaces include all material for both
    roles.
    """
    if not is_admin(user):
        return False
    if not library:
        return True
    return get_library_visibility_mode(db, user) == LIBRARY_VISIBILITY_ALL


def show_visibility_sql(
    db: sqlite3.Connection,
    user: sqlite3.Row | dict,
    *,
    alias: str = "s",
    include_admin_all: bool | None = None,
) -> str:
    """SQL equivalent of can_view_show, with an explicit admin-all override."""
    admin_all = is_admin(user) and (True if include_admin_all is None else include_admin_all)
    if admin_all:
        return "1=1"
    visibility_tag_join = tag_relation_join(db, "show_visibility_tags", "svt", "ut")
    return (
        f"({alias}.owner_id = :vis_uid"
        f" OR {alias}.visibility_scope = 'public'"
        f" OR ({alias}.visibility_scope = 'partial' AND {alias}.id IN"
        " (SELECT show_id FROM show_visibility WHERE user_id = :vis_uid))"
        f" OR ({alias}.visibility_scope = 'partial' AND EXISTS ("
        " SELECT 1 FROM show_visibility_tags svt"
        f" JOIN user_tags ut ON {visibility_tag_join}"
        f" WHERE svt.show_id = {alias}.id AND ut.user_id = :vis_uid)))"
    )


def _linked_user_ids(db: sqlite3.Connection, table: str, resource_id: int) -> set[int]:
    rows = db.execute(f"SELECT user_id FROM {table} WHERE resource_id = ?", (resource_id,)).fetchall()
    return {int(row["user_id"]) for row in rows}


def _user_matches_resource_tag(
    db: sqlite3.Connection,
    table: str,
    resource_id: int,
    user_id: int,
) -> bool:
    join_condition = tag_relation_join(db, table, "rt")
    return db.execute(
        f"SELECT 1 FROM {table} rt "
        f"JOIN user_tags ut ON {join_condition} "
        "WHERE rt.resource_id = ? AND ut.user_id = ? LIMIT 1",
        (resource_id, user_id),
    ).fetchone() is not None


def can_view_resource(db: sqlite3.Connection, resource: sqlite3.Row, user: sqlite3.Row) -> bool:
    if is_admin(user):
        return True
    if int(resource["owner_id"]) == int(user["id"]):
        return True
    scope = resource["visibility_scope"]
    if scope == "public":
        return True
    if scope == "private":
        return False
    if scope == "partial":
        user_id = int(user["id"])
        resource_id = int(resource["id"])
        return (
            user_id in _linked_user_ids(db, "resource_visibility", resource_id)
            or _user_matches_resource_tag(
                db, "resource_visibility_tags", resource_id, user_id
            )
        )
    return False


def manageable_resource_ids(db: sqlite3.Connection, user: sqlite3.Row) -> set[int]:
    """Bulk equivalent of can_manage_resource for scan/import queries."""
    if is_admin(user):
        return {
            int(row["id"])
            for row in db.execute("SELECT id FROM resources WHERE deleted_at IS NULL").fetchall()
        }
    user_id = int(user["id"])
    tag_join = tag_relation_join(db, "resource_management_tags", "rt")
    rows = db.execute(
        f"""SELECT r.id FROM resources r
            WHERE r.deleted_at IS NULL AND (
                r.owner_id = ? OR r.management_scope = 'public' OR (
                    r.management_scope = 'partial' AND (
                        EXISTS (SELECT 1 FROM resource_management m WHERE m.resource_id = r.id AND m.user_id = ?)
                        OR EXISTS (
                            SELECT 1 FROM resource_management_tags rt
                            JOIN user_tags ut ON {tag_join}
                            WHERE rt.resource_id = r.id AND ut.user_id = ?
                        )
                    )
                )
            )""",
        (user_id, user_id, user_id),
    ).fetchall()
    return {int(row["id"]) for row in rows}


def can_manage_resource(db: sqlite3.Connection, resource: sqlite3.Row, user: sqlite3.Row) -> bool:
    if is_admin(user):
        return True
    if int(resource["owner_id"]) == int(user["id"]):
        return True
    scope = resource["management_scope"]
    if scope == "public":
        return True
    if scope == "private":
        return False
    if scope == "partial":
        user_id = int(user["id"])
        resource_id = int(resource["id"])
        return (
            user_id in _linked_user_ids(db, "resource_management", resource_id)
            or _user_matches_resource_tag(
                db, "resource_management_tags", resource_id, user_id
            )
        )
    return False


def _linked_show_user_ids(db: sqlite3.Connection, table: str, show_id: int) -> set[int]:
    rows = db.execute(f"SELECT user_id FROM {table} WHERE show_id = ?", (show_id,)).fetchall()
    return {int(row["user_id"]) for row in rows}


def _show_scope_matches_user_tag(
    db: sqlite3.Connection,
    show_id: int,
    user_id: int,
) -> bool:
    tag_join = tag_relation_join(db, "show_visibility_tags", "scope_tags", "user_tags")
    return db.execute(
        f"""
        SELECT 1
        FROM show_visibility_tags scope_tags
        JOIN user_tags ON {tag_join}
        WHERE scope_tags.show_id = ? AND user_tags.user_id = ?
        LIMIT 1
        """,
        (show_id, user_id),
    ).fetchone() is not None


def can_view_show(db: sqlite3.Connection, show: sqlite3.Row, user: sqlite3.Row) -> bool:
    if is_admin(user):
        return True
    if int(show["owner_id"]) == int(user["id"]):
        return True
    scope = show["visibility_scope"]
    if scope == "public":
        return True
    if scope == "private":
        return False
    if scope == "partial":
        show_id = int(show["id"])
        user_id = int(user["id"])
        return (
            user_id in _linked_show_user_ids(db, "show_visibility", show_id)
            or _show_scope_matches_user_tag(db, show_id, user_id)
        )
    return False


def can_manage_show(db: sqlite3.Connection, show: sqlite3.Row, user: sqlite3.Row) -> bool:
    if is_admin(user):
        return True
    if int(show["owner_id"]) == int(user["id"]):
        return True
    scope = show["management_scope"]
    if scope == "public":
        return True
    if scope == "private":
        return False
    if scope == "partial":
        show_id = int(show["id"])
        user_id = int(user["id"])
        tag_join = tag_relation_join(db, "show_management_tags", "scope_tags", "user_tags")
        return (
            user_id in _linked_show_user_ids(db, "show_management", show_id)
            or db.execute(
                f"""
                SELECT 1 FROM show_management_tags scope_tags
                JOIN user_tags ON {tag_join}
                WHERE scope_tags.show_id = ? AND user_tags.user_id = ?
                LIMIT 1
                """,
                (show_id, user_id),
            ).fetchone() is not None
        )
    return False
