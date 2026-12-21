"""Shared request models and database dependencies for modular routers."""

from __future__ import annotations

import hashlib
import json
import sqlite3
from typing import Any, Literal, Optional

from pydantic import Field

from app.core.user_profiles import is_managed_avatar_ref, validate_avatar_url
from app.core.permissions import ROLE_USER, SESSION_COOKIE
from app.schemas.base import ApiPayload


class LoginPayload(ApiPayload):
    username: str = Field(..., min_length=1, max_length=50)
    password: str = Field(..., min_length=1, max_length=200)


class OfflineVerifyPayload(ApiPayload):
    username: str = Field(..., min_length=1, max_length=50)
    password: str = Field(..., min_length=1, max_length=200)
    show_id: int = Field(..., ge=1)


class UserPayload(ApiPayload):
    name: str = Field(..., min_length=1, max_length=100)
    username: str = Field(..., min_length=2, max_length=50)
    # 空字符串表示编辑用户时不修改密码；非空密码由路由统一执行密码策略校验。
    password: Optional[str] = Field(default=None, max_length=200)
    feishu_id: str = Field(default="", max_length=100)
    avatar_url: str = Field(default="", max_length=2000)
    tags: str = Field(default="", max_length=1000)
    role: str = ROLE_USER
    # 兼容旧客户端；新建本地密码账号始终要求首次登录修改密码。
    need_change_pwd: bool = False
    email: Optional[str] = Field(default=None, max_length=254)
    job_title: Optional[str] = Field(default=None, max_length=100)
    employee_no: Optional[str] = Field(default=None, max_length=64)
    employment_status: Optional[str] = Field(default=None, max_length=16)
    department_ids: Optional[list[int]] = Field(default=None, max_length=50)


class FontDeletePayload(ApiPayload):
    font_ids: list[int]


class FontDownloadPayload(ApiPayload):
    font_ids: list[int] = Field(..., min_length=1, max_length=500)


class UserDeletePayload(ApiPayload):
    user_ids: list[int] = Field(..., min_length=1, max_length=1000)


class UserBulkTagsPayload(ApiPayload):
    user_ids: list[int] = Field(..., min_length=1, max_length=1000)
    tags: str = Field(default="", max_length=1000)
    mode: str = Field(default="add", max_length=16)


class UserTransferDeletePayload(ApiPayload):
    target_user_id: int = Field(..., ge=1)


class UserPreferencesPayload(ApiPayload):
    preferences: dict[str, str] = Field(default_factory=dict)


class LibraryVisibilityPayload(ApiPayload):
    mode: Literal["self", "all"]


class ChangePasswordPayload(ApiPayload):
    old_password: str = Field(..., min_length=1, max_length=200)
    new_password: str = Field(..., min_length=10, max_length=200)


class InitialSetupPayload(ApiPayload):
    # Localhost setup uses a short-lived HttpOnly cookie. Remote recovery can
    # still submit the one-time token stored on the server.
    token: str = Field(default="", max_length=200)
    name: str = Field(..., min_length=1, max_length=100)
    username: str = Field(..., min_length=2, max_length=50)
    password: str = Field(..., min_length=10, max_length=200)


def db_dep():
    from app.services.db import db_dep as _db_dep
    yield from _db_dep()


def db_read_dep():
    from app.services.db import db_read_dep as _db_read_dep
    yield from _db_read_dep()


def _row_to_dict(row: sqlite3.Row) -> dict[str, Any]:
    return {key: row[key] for key in row.keys()}


def _serialize_user(row: sqlite3.Row | None) -> dict[str, Any] | None:
    if row is None:
        return None
    return {
        "id": row["id"],
        "name": row["name"],
        "username": row["username"],
        "role": row["role"],
        "feishu_id": row["feishu_id"],
        "avatar_url": _public_avatar_url(row),
        "tags": row["tags"] if "tags" in row.keys() else "",
        "must_change_pwd": bool(row["must_change_pwd"]),
        "temporary_password_expires_at": (
            row["temporary_password_expires_at"]
            if "temporary_password_expires_at" in row.keys()
            else None
        ),
        "last_login_at": row["last_login_at"] if "last_login_at" in row.keys() else None,
        "email": row["email"] if "email" in row.keys() else "",
        "job_title": row["job_title"] if "job_title" in row.keys() else "",
        "employee_no": row["employee_no"] if "employee_no" in row.keys() else "",
        "employment_status": (
            row["employment_status"] if "employment_status" in row.keys() else "active"
        ),
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def _public_avatar_url(row: sqlite3.Row) -> str:
    if "avatar_url" not in row.keys():
        return ""
    value = (row["avatar_url"] or "").strip()
    if not value:
        return value
    if is_managed_avatar_ref(value, user_id=int(row["id"])):
        version = hashlib.sha256(value.encode("utf-8")).hexdigest()[:12]
        return f"/api/users/{int(row['id'])}/avatar?v={version}"
    # Apply the current trust policy to legacy external values as well. Old
    # rows must not bypass the write-time URL validation indefinitely.
    try:
        return validate_avatar_url(value)
    except ValueError:
        return ""


def _serialize_user_option(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": int(row["id"]),
        "name": row["name"],
        "username": row["username"],
        "avatar_url": _public_avatar_url(row),
    }


def _font_aliases_from_row(row: sqlite3.Row) -> list[str]:
    try:
        parsed = json.loads(row["aliases"] or "[]")
    except (json.JSONDecodeError, TypeError):
        return []
    if not isinstance(parsed, list):
        return []

    aliases: list[str] = []
    seen: set[str] = set()
    for value in parsed:
        if not isinstance(value, str):
            continue
        alias = value.strip()
        if alias and alias not in seen:
            aliases.append(alias)
            seen.add(alias)
    return aliases
