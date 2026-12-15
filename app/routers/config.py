"""
配置管理路由模块
处理系统配置的读取和更新
"""
import json
import logging
import sqlite3
import unicodedata
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Response
from app.config import CONFIG_GROUPS, CONFIG_META, CONFIG_SECRET_MASK, PROPERTIES_FILE, ROOT_DIR, _coerce_value, read_config_secret, read_config_view, read_properties, reload_settings, settings, write_properties
from app.core.permissions import require_system_admin
from app.db import now_iso
from app.routers.dependencies import ApiPayload, db_dep, db_read_dep
router = APIRouter()
logger = logging.getLogger(__name__)


def _audit_config_event(db: sqlite3.Connection, user: sqlite3.Row, action: str, details: dict[str, Any]) -> None:
    try:
        db.execute(
            "INSERT INTO admin_audit_events (actor_user_id, subject_user_id, action, details, created_at) VALUES (?, NULL, ?, ?, ?)",
            (int(user["id"]), action, json.dumps(details, ensure_ascii=False, separators=(",", ":")), now_iso()),
        )
        db.commit()
    except Exception:
        db.rollback()
        logger.warning("写入配置审计事件失败: %s", action, exc_info=True)


class AdminConfigUpdatePayload(ApiPayload):
    items: dict[str, str]


@router.get("/admin/config")
def api_admin_config_get(
    response: Response,
    _: Any = Depends(require_system_admin),
) -> dict[str, Any]:
    """读取全部可管理的配置项及其元数据（仅系统管理员）。"""
    response.headers["Cache-Control"] = "private, no-store"
    response.headers["Pragma"] = "no-cache"
    values = read_config_view()
    config: dict[str, dict[str, Any]] = {}
    for key, meta in CONFIG_META.items():
        config[key] = {
            "value": values.get(key, ""),
            "label": meta["label"],
            "group": meta["group"],
            "hot_reload": meta["hot_reload"],
            "type": meta["type"],
            "secret": bool(meta.get("secret", False)),
            "desc": meta["desc"],
        }
    return {"config": config, "groups": CONFIG_GROUPS}


@router.get("/admin/config/secret/{key}")
def api_admin_config_secret(
    key: str,
    response: Response,
    admin: sqlite3.Row = Depends(require_system_admin),
    db: sqlite3.Connection = Depends(db_dep),
) -> dict[str, str]:
    """按需读取单个敏感配置；不会在普通配置列表中返回。"""
    try:
        value = read_config_secret(key)
    except KeyError:
        raise HTTPException(404, "敏感配置项不存在") from None
    response.headers["Cache-Control"] = "private, no-store"
    response.headers["Pragma"] = "no-cache"
    _audit_config_event(db, admin, "admin.config.secret_read", {"key": key})
    return {"key": key, "value": value}


@router.put("/admin/config")
def api_admin_config_put(
    payload: AdminConfigUpdatePayload,
    admin: sqlite3.Row = Depends(require_system_admin),
    db: sqlite3.Connection = Depends(db_dep),
) -> dict[str, Any]:
    """修改配置项（仅系统管理员）。备份项由后台循环实时读取，其余需重启。"""
    invalid = [k for k in payload.items.keys() if k not in CONFIG_META]
    if invalid:
        raise HTTPException(400, f"未知配置项: {', '.join(invalid)}")

    # 前端不会把掩码写回配置；即使有人手工提交，也不能将真实密钥覆盖成星号。
    updates = {
        key: raw for key, raw in payload.items.items()
        if not (CONFIG_META[key].get("secret") and raw == CONFIG_SECRET_MASK)
    }

    for key, raw in updates.items():
        meta = CONFIG_META[key]
        if key == "security.secret_key" and not raw.strip():
            raise HTTPException(400, "会话签名密钥不能为空")
        try:
            coerced = _coerce_value(raw, meta["type"])
        except Exception:
            raise HTTPException(400, f"配置项 {key} 类型不正确，应为 {meta['type']}")
        if key == "backup.storage" and str(coerced).lower() not in {"oss", "local"}:
            raise HTTPException(400, "备份存储位置只能是 oss 或 local")
        if key == "backup.interval_hours" and not 1 <= int(coerced) <= 720:
            raise HTTPException(400, "备份周期必须在 1–720 小时之间")
        if key == "backup.retention" and not 1 <= int(coerced) <= 100:
            raise HTTPException(400, "备份保留版本数必须在 1–100 之间")
        if key == "app.standard_show_category":
            category = str(coerced).strip()
            if len(category) > 64:
                raise HTTPException(400, "标准放映分类标签名称不能超过 64 个字符")
            if "-" in category:
                raise HTTPException(400, "一级分类标签名称不能包含连字符 -")
            if any(unicodedata.category(char).startswith("C") for char in category):
                raise HTTPException(400, "标准放映分类标签名称不能包含控制字符")
            if any(char in "，, \t\r\n" for char in category):
                raise HTTPException(400, "一级分类标签名称不能包含空格或逗号")
            updates[key] = category

    if not updates:
        return {"applied": [], "pending_restart": []}

    write_properties(updates)
    # 热加载项立即同步到当前进程；配置读取也支持直接读取 properties，
    # 因此多 worker 部署下无需重启即可看到最新值。
    reload_settings()
    _audit_config_event(
        db,
        admin,
        "admin.config.update",
        {"keys": sorted(updates)},
    )

    applied = [key for key in updates if CONFIG_META[key].get("hot_reload")]
    pending = [key for key in updates if not CONFIG_META[key].get("hot_reload")]

    return {"applied": applied, "pending_restart": pending}


@router.get("/config")
def api_config(
    db: sqlite3.Connection = Depends(db_read_dep),
) -> dict[str, Any]:
    """获取公开配置（无需登录）"""
    from app.config import settings
    
    logo_path = settings.logo_svg_path.lstrip("/")
    if logo_path.startswith("app/static/"):
        logo_url = "/static/" + logo_path.removeprefix("app/static/")
    elif logo_path.startswith("static/"):
        logo_url = "/" + logo_path
    else:
        logo_url = "/" + logo_path
    from app.services.tag_defaults import resolved_defaults
    tag_defaults = resolved_defaults(db)
    resource_defaults = tag_defaults["resource_list"]
    # 直接读取 properties，确保多 worker 部署下保存后立即生效。
    standard_show_category = read_properties(PROPERTIES_FILE).get(
        "app.standard_show_category", ""
    ).strip()
    return {
        "site_name": settings.site_name,
        "site_description": settings.site_description,
        "logo_svg_path": logo_url,
        "tag_defaults": tag_defaults,
        "default_filters": {
            "resource_tags": resource_defaults["resource_tags"],
            "subject": resource_defaults["subject"] or "all",
            "status": resource_defaults["status"] or "all",
            "user_tags": tag_defaults["user_list"]["user_tags"],
        },
        "feishu_sso_enabled": settings.feishu_sso_enabled,
        "feishu_app_id": settings.feishu_app_id if settings.feishu_sso_enabled else "",
        "resource_custom_tags": settings.user_custom_tags,
        "user_custom_tags": settings.user_custom_user_tags,
        "standard_show_category": standard_show_category,
    }


@router.get("/version")
def api_version() -> dict[str, str]:
    """获取版本信息（无需登录）"""
    version_file: Path = ROOT_DIR / "data" / ".version_info"
    if version_file.exists():
        try:
            data = json.loads(version_file.read_text(encoding="utf-8"))
            return {
                "commit": data.get("commit", "unknown"),
                "updated_at": data.get("updated_at", ""),
            }
        except Exception as e:
            logger.warning("读取版本文件失败: %s", e)
    return {"commit": "unknown", "updated_at": ""}
