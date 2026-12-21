"""
认证路由模块
处理登录、登出、用户信息等
"""
import sqlite3
import time
import ipaddress
from typing import Any
from urllib.parse import urlparse

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request, Response

from app.core.bootstrap import complete_initial_setup, initial_setup_status, read_initial_setup_token
from app.core.permissions import (
    LIBRARY_VISIBILITY_PREF_KEY,
    can_view_show,
    get_library_visibility_mode,
    require_system_admin,
    require_user,
    set_library_visibility_mode,
)
from app.core.security import create_session_token, hash_password, password_policy_error, verify_password
from app.core.user_profiles import username_lookup_key
from app.db import now_iso
from app.services.activity import record_login_event
from app.routers.dependencies import (
    ChangePasswordPayload,
    InitialSetupPayload,
    LibraryVisibilityPayload,
    LoginPayload,
    OfflineVerifyPayload,
    UserPreferencesPayload,
    SESSION_COOKIE,
    _serialize_user,
    db_dep,
    db_read_dep,
)
from app.config import settings


router = APIRouter()
SETUP_COOKIE = "slide_flow_setup"
SETUP_COOKIE_TTL_SECONDS = 10 * 60


def _is_loopback_host(value: str | None) -> bool:
    if not value:
        return False
    host = value.strip().strip("[]").casefold()
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _is_local_setup_request(request: Request) -> bool:
    """Require both the connection peer and requested URL to be loopback."""
    peer = request.client.host if request.client else None
    return _is_loopback_host(peer) and _is_loopback_host(request.url.hostname)


def _same_local_origin(request: Request) -> bool:
    """Reject cross-site browser submissions to a localhost setup endpoint."""
    source = request.headers.get("origin") or request.headers.get("referer")
    if not source:
        return False
    try:
        parsed = urlparse(source)
        request_port = request.url.port or (443 if request.url.scheme == "https" else 80)
        source_port = parsed.port or (443 if parsed.scheme == "https" else 80)
    except ValueError:
        return False
    return (
        parsed.scheme == request.url.scheme
        and parsed.hostname == request.url.hostname
        and source_port == request_port
        and _is_loopback_host(parsed.hostname)
    )


@router.get("/auth/setup")
def setup_status(
    request: Request,
    response: Response,
    db: sqlite3.Connection = Depends(db_dep),
) -> dict[str, object]:
    """Return whether one-time local administrator setup is pending."""
    response.headers["Cache-Control"] = "no-store"
    status = initial_setup_status(db)
    automatic = False
    if status["required"] and _is_local_setup_request(request):
        token = read_initial_setup_token()
        if token:
            response.set_cookie(
                SETUP_COOKIE,
                token,
                httponly=True,
                samesite="strict",
                max_age=SETUP_COOKIE_TTL_SECONDS,
                secure=settings.web_https,
                path="/api/auth/setup",
            )
            automatic = True
    return {**status, "automatic": automatic}


@router.post("/auth/setup")
def setup_initial_admin(
    payload: InitialSetupPayload,
    request: Request,
    response: Response,
    db: sqlite3.Connection = Depends(db_dep),
) -> dict[str, Any]:
    name = payload.name.strip()
    username = payload.username.strip()
    if not name or not username:
        raise HTTPException(400, "姓名和用户名不能为空")
    policy_error = password_policy_error(payload.password, username=username)
    if policy_error:
        raise HTTPException(400, policy_error)
    token = payload.token.strip()
    if not token:
        if not _is_local_setup_request(request) or not _same_local_origin(request):
            raise HTTPException(400, "远程初始化需要一次性令牌")
        token = request.cookies.get(SETUP_COOKIE, "").strip()
        if not token:
            raise HTTPException(400, "本机初始化凭证已过期，请刷新页面后重试")
    try:
        user = complete_initial_setup(
            db,
            token=token,
            name=name,
            username=username,
            password=payload.password,
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from None
    session_token = create_session_token(
        int(user["id"]),
        settings.secret_key,
        ttl_seconds=settings.session_ttl_hours * 3600,
        session_version=int(user["session_version"]),
    )
    response.set_cookie(
        SESSION_COOKIE,
        session_token,
        httponly=True,
        samesite="lax",
        max_age=settings.session_ttl_hours * 3600,
        secure=settings.web_https,
    )
    response.delete_cookie(SETUP_COOKIE, path="/api/auth/setup")
    response.headers["Cache-Control"] = "no-store"
    return {"user": _serialize_user(user)}


# ==================== 登录频率限制 ====================

_LOGIN_MAX_FAILS = 10      # 1 分钟内最多失败次数
_LOGIN_WINDOW = 60         # 秒，失败计数窗口
_LOGIN_BAN_DURATION = 300  # 秒，封禁时长（5 分钟）
_DUMMY_PASSWORD_HASH = hash_password("slide-flow-invalid-login-password")


def _get_client_ip(request: Request) -> str:
    """获取真实客户端 IP。

    只有连接对端是回环地址（本机 Nginx/Gunicorn 代理）时才信任
    X-Real-IP / X-Forwarded-For；直连互联网的请求不能伪造来源 IP 绕过限流。
    """
    peer = request.client.host if request.client else "unknown"
    if not _is_loopback_host(peer):
        return peer
    candidates = [
        request.headers.get("x-real-ip", "").strip(),
        request.headers.get("x-forwarded-for", "").split(",")[-1].strip(),
    ]
    for value in candidates:
        if not value:
            continue
        try:
            ipaddress.ip_address(value)
        except ValueError:
            continue
        return value
    return peer


def _normalise_username(username: str) -> str:
    try:
        return username_lookup_key(username)
    except ValueError:
        return username.strip().casefold()


def _check_login_rate_limit(
    db: sqlite3.Connection, ip: str, username_key: str
) -> tuple[bool, int]:
    """检查 IP 和用户名是否处于临时封禁中，返回 (允许, 最大剩余秒数)。"""
    now = time.time()
    remaining = 0
    for key in (f"ip:{ip}", f"pair:{ip}:{username_key}"):
        record = db.execute(
            "SELECT locked_until, window_started_at FROM auth_login_attempts WHERE key = ?",
            (key,),
        ).fetchone()
        if record is None:
            continue
        locked_until = float(record["locked_until"] or 0)
        if locked_until > now:
            remaining = max(remaining, int(locked_until - now + 0.999))
    return remaining == 0, remaining


def _record_login_failure(db: sqlite3.Connection, ip: str, username_key: str) -> None:
    """在 SQLite 中原子记录一次 IP 和用户名失败。"""
    now = time.time()
    if db.in_transaction:
        db.commit()
    db.execute("BEGIN IMMEDIATE")
    try:
        db.execute(
            "DELETE FROM auth_login_attempts WHERE updated_at < ?",
            (now - _LOGIN_BAN_DURATION - _LOGIN_WINDOW,),
        )
        for key in (f"ip:{ip}", f"pair:{ip}:{username_key}"):
            record = db.execute(
                "SELECT failure_count, window_started_at, locked_until FROM auth_login_attempts WHERE key = ?",
                (key,),
            ).fetchone()
            if record is None or now - float(record["window_started_at"]) > _LOGIN_WINDOW:
                count = 1
                locked_until = 0.0
                window_started = now
            else:
                count = int(record["failure_count"]) + 1
                window_started = float(record["window_started_at"])
                locked_until = float(record["locked_until"] or 0)
                if count >= _LOGIN_MAX_FAILS:
                    locked_until = max(locked_until, now + _LOGIN_BAN_DURATION)
            db.execute(
                """
                INSERT INTO auth_login_attempts
                    (key, failure_count, window_started_at, locked_until, updated_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET
                    failure_count = excluded.failure_count,
                    window_started_at = excluded.window_started_at,
                    locked_until = excluded.locked_until,
                    updated_at = excluded.updated_at
                """,
                (key, count, window_started, locked_until, now),
            )
        db.commit()
    except Exception:
        db.rollback()
        raise


def _clear_login_failures(db: sqlite3.Connection, ip: str, username_key: str) -> None:
    """登录成功后只清除当前 IP+用户名的记录，不重置 IP 全局计数。"""
    db.execute(
        "DELETE FROM auth_login_attempts WHERE key IN (?, ?)",
        (f"pair:{ip}:{username_key}", f"user:{username_key}"),
    )
    db.commit()


@router.post("/auth/login")
def login(
    payload: LoginPayload,
    request: Request,
    response: Response,
    db: sqlite3.Connection = Depends(db_dep),
) -> dict[str, Any]:
    """用户登录"""
    ip = _get_client_ip(request)
    username = payload.username.strip()
    username_key = _normalise_username(username)
    allowed, retry_after = _check_login_rate_limit(db, ip, username_key)
    if not allowed:
        raise HTTPException(
            429,
            "登录失败次数过多，请稍后重试",
            headers={"Retry-After": str(max(1, retry_after))},
        )

    user = db.execute(
        "SELECT * FROM users WHERE username_key = ?",
        (username_key,),
    ).fetchone()
    # 即使用户名不存在也执行一次 PBKDF2，降低用户名枚举的时间差异。
    password_hash = user["password_hash"] if user is not None else _DUMMY_PASSWORD_HASH
    password_ok = verify_password(payload.password, password_hash)
    temporary_password_expired = bool(
        user is not None
        and user["must_change_pwd"]
        and user["temporary_password_expires_at"]
        and user["temporary_password_expires_at"] < now_iso()
    )
    if user is None or not password_ok or temporary_password_expired:
        _record_login_failure(db, ip, username_key)
        raise HTTPException(401, "用户名或密码错误")

    _clear_login_failures(db, ip, username_key)
    login_at = now_iso()
    db.execute(
        "UPDATE users SET last_login_at = ? WHERE id = ?",
        (login_at, int(user["id"])),
    )
    record_login_event(db, int(user["id"]), "password")
    db.commit()
    user = db.execute("SELECT * FROM users WHERE id = ?", (int(user["id"]),)).fetchone()
    token = create_session_token(
        int(user["id"]),
        settings.secret_key,
        ttl_seconds=settings.session_ttl_hours * 3600,
        session_version=int(user["session_version"]),
    )
    response.set_cookie(
        SESSION_COOKIE,
        token,
        httponly=True,
        samesite="lax",
        max_age=settings.session_ttl_hours * 3600,
        secure=settings.web_https,
    )
    return {"user": _serialize_user(user)}


@router.post("/auth/logout")
def logout(response: Response) -> dict[str, bool]:
    """用户登出"""
    response.delete_cookie(SESSION_COOKIE)
    return {"ok": True}


@router.get("/me")
def me(
    response: Response,
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_read_dep),
) -> dict[str, Any]:
    """获取当前登录用户信息"""
    from app.services.departments import list_user_departments

    response.headers["Cache-Control"] = "private, no-store"
    response.headers["Vary"] = "Cookie"
    departments = list_user_departments(db, [int(user["id"])]).get(int(user["id"]), [])
    return {
        "user": {
            **_serialize_user(user),
            "departments": departments,
            "session_version": int(user["session_version"]),
        }
    }


@router.get("/auth/verify-offline")
@router.post("/auth/verify-offline")
def verify_offline_login(
    request: Request,
    token: str | None = Query(None),
    payload: OfflineVerifyPayload | None = Body(None),
    db: sqlite3.Connection = Depends(db_dep),
) -> dict[str, Any]:
    """验证离线 token，或验证在线用户对放映的访问密码。"""
    from app.core.security import verify_present_token

    if payload is not None:
        ip = _get_client_ip(request)
        username = payload.username.strip()
        username_key = _normalise_username(username)
        allowed, retry_after = _check_login_rate_limit(db, ip, username_key)
        if not allowed:
            raise HTTPException(429, "验证失败次数过多，请稍后重试", headers={"Retry-After": str(max(1, retry_after))})
        user = db.execute(
            "SELECT * FROM users WHERE username_key = ?",
            (username_key,),
        ).fetchone()
        password_hash = user["password_hash"] if user is not None else _DUMMY_PASSWORD_HASH
        password_ok = verify_password(payload.password, password_hash)
        show = db.execute("SELECT * FROM shows WHERE id = ?", (payload.show_id,)).fetchone()
        if (
            user is None
            or user["must_change_pwd"]
            or not password_ok
            or show is None
            or not can_view_show(db, show, user)
        ):
            _record_login_failure(db, ip, username_key)
            return {"success": False}
        _clear_login_failures(db, ip, username_key)
        return {"success": True}
    
    data = verify_present_token(token or "", settings.secret_key)
    if not data:
        raise HTTPException(401, "无效的离线 token")
    
    user_id = data.get("user_id")
    if not user_id:
        raise HTTPException(401, "token 中缺少用户 ID")
    
    user = db.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
    if not user:
        raise HTTPException(401, "用户不存在")
    if (
        int(user["session_version"]) != int(data["session_version"])
        or bool(user["must_change_pwd"])
    ):
        raise HTTPException(401, "无效的离线 token")
    show = db.execute("SELECT * FROM shows WHERE id = ?", (int(data["show_id"]),)).fetchone()
    if show is None or not can_view_show(db, show, user):
        raise HTTPException(403, "无可见权限")
    
    return {"user": _serialize_user(user)}


@router.get("/user/preferences")
def get_user_preferences(
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_dep),
) -> dict[str, Any]:
    """获取用户偏好设置"""
    rows = db.execute(
        "SELECT pref_key, pref_value FROM user_preferences WHERE user_id = ?",
        (int(user["id"]),),
    ).fetchall()
    preferences: dict[str, str] = {}
    for row in rows:
        preferences[row["pref_key"]] = row["pref_value"]
    return {"preferences": preferences}


@router.put("/user/preferences")
def update_user_preferences(
    payload: UserPreferencesPayload,
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_dep),
) -> dict[str, Any]:
    """更新用户偏好设置"""
    user_id = int(user["id"])
    ts = now_iso()
    if LIBRARY_VISIBILITY_PREF_KEY in payload.preferences:
        raise HTTPException(400, "素材浏览范围请通过对应设置修改")
    for key, value in payload.preferences.items():
        db.execute(
            """
            INSERT INTO user_preferences (user_id, pref_key, pref_value, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(user_id, pref_key) DO UPDATE SET
                pref_value = excluded.pref_value,
                updated_at = excluded.updated_at
            """,
            (user_id, key, value, ts),
        )
    db.commit()
    return get_user_preferences(user, db)


@router.get("/user/library-visibility")
def get_library_visibility(
    user: sqlite3.Row = Depends(require_system_admin),
    db: sqlite3.Connection = Depends(db_dep),
) -> dict[str, str]:
    """读取管理员自己的素材库浏览范围。"""
    return {"mode": get_library_visibility_mode(db, user)}


@router.put("/user/library-visibility")
def update_library_visibility(
    payload: LibraryVisibilityPayload,
    user: sqlite3.Row = Depends(require_system_admin),
    db: sqlite3.Connection = Depends(db_dep),
) -> dict[str, str]:
    """保存管理员自己的素材库浏览范围。"""
    set_library_visibility_mode(db, int(user["id"]), payload.mode)
    db.commit()
    return {"mode": payload.mode}


@router.put("/auth/change-password")
def change_password(
    payload: ChangePasswordPayload,
    response: Response,
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_dep),
) -> dict[str, Any]:
    """修改当前用户密码"""
    if (
        user["must_change_pwd"]
        and user["temporary_password_expires_at"]
        and user["temporary_password_expires_at"] < now_iso()
    ):
        raise HTTPException(403, "临时密码已过期，请联系管理员重新生成")
    if not verify_password(payload.old_password, user["password_hash"]):
        raise HTTPException(400, "原密码不正确")
    policy_error = password_policy_error(payload.new_password, username=user["username"])
    if policy_error:
        raise HTTPException(400, policy_error)
    user_id = int(user["id"])
    ts = now_iso()
    db.execute(
        """
        UPDATE users
        SET password_hash = ?, must_change_pwd = 0, temporary_password_expires_at = NULL,
            session_version = session_version + 1, updated_at = ?
        WHERE id = ?
        """,
        (hash_password(payload.new_password), ts, user_id),
    )
    db.execute("DELETE FROM runtime_state WHERE key = 'initial_admin_setup' AND json_extract(value, '$.user_id') = ?", (user_id,))
    db.commit()
    updated = db.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
    token = create_session_token(
        user_id,
        settings.secret_key,
        ttl_seconds=settings.session_ttl_hours * 3600,
        session_version=int(updated["session_version"]),
    )
    response.set_cookie(
        SESSION_COOKIE,
        token,
        httponly=True,
        samesite="lax",
        max_age=settings.session_ttl_hours * 3600,
        secure=settings.web_https,
    )
    return {"user": _serialize_user(updated)}
