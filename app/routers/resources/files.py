"""Routers / resources / files."""

from __future__ import annotations

from app.config import settings
from app.core.permissions import can_manage_resource
from app.core.permissions import manageable_resource_ids
from app.core.fonts import FontResolutionError
from app.core.ppt import merge_pptx_files
from app.core.ppt_modules.merge import PptxMergeLimitError
from app.core.permissions import can_view_resource
from app.core.permissions import require_user
from app.routers.dependencies import (
    db_read_dep,
)
from app.schemas.resources import ResourceBulkDownloadPayload, ResourceBulkSummaryPayload
from app.services.common import (
    _json_loads,
)
from app.services.downloads.artifacts import export_archive_names
from app.services.downloads.fonts import (
    _build_fonts_bundle,
    _write_fonts_into_zip,
    normalize_export_fonts,
    normalized_pptx_bytes,
)
from app.services.downloads.embed_fonts import FontEmbeddingError, embed_fonts_in_pptx
from app.services.files import (
    asset_preview_url,
    _content_disposition,
    _ensure_preview_thumb,
    _resource_file_abs,
    _safe_abs,
    materialization_scope,
)
from app.core.oss import is_oss_ref
from app.core.oss import storage as oss_storage
from app.services.resources import (
    _resource_row,
    _version_row,
)
from fastapi import APIRouter
from fastapi import Depends
from fastapi import HTTPException
from fastapi import Query
from fastapi import Response
from fastapi.responses import FileResponse, RedirectResponse
from functools import wraps
import io
import sqlite3
import tempfile
import zipfile
from io import BytesIO
from pathlib import Path
from PIL import Image
from starlette.background import BackgroundTask
from typing import Any, Callable, TypeVar

router = APIRouter()

_T = TypeVar("_T")

_PNG_DOWNLOAD_MAX_EDGES = {"4k": 4096, "2k": 2048, "1080p": 1920, "720p": 1280}
_PPTX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.presentation"

# Bound synchronous batch exports before they can pin hundreds of megabytes in
# a worker (and in the browser, which receives the whole response as a Blob).
# 200 single-page resources / 256 MB is well above normal "small batch" usage;
# callers over the budget get a 413 with a user-displayable Chinese message.
BULK_DOWNLOAD_MAX_ITEMS = 200
BULK_DOWNLOAD_MAX_SOURCE_BYTES = 256 * 1024 * 1024
BULK_DOWNLOAD_MAX_MERGED_UNCOMPRESSED_BYTES = 256 * 1024 * 1024


def _format_bulk_limit(value: int) -> str:
    if value >= 1024 * 1024:
        return f"{value / (1024 * 1024):g} MB"
    if value >= 1024:
        return f"{value / 1024:g} KB"
    return f"{value} 字节"


def _charge_source_bytes(spent: int, path: Path) -> int:
    """Account for one source file before reading it; fail fast when over budget."""
    try:
        size = path.stat().st_size
    except OSError as exc:
        raise HTTPException(409, "素材文件无法读取，未生成不完整下载") from exc
    total = spent + max(0, int(size))
    if total > BULK_DOWNLOAD_MAX_SOURCE_BYTES:
        raise HTTPException(
            413,
            "所选素材文件总大小超过安全上限"
            f"（{_format_bulk_limit(BULK_DOWNLOAD_MAX_SOURCE_BYTES)}），请减少选择数量后分批下载",
        )
    return total


def _cleanup_oss_materialized(endpoint: Callable[..., _T]) -> Callable[..., _T]:
    @wraps(endpoint)
    def wrapped(*args: Any, **kwargs: Any) -> _T:
        with materialization_scope():
            return endpoint(*args, **kwargs)
    return wrapped


def _png_download_bytes(png_path: Path, resolution: str) -> bytes:
    """将预览图按下载清晰度导出；不放大尺寸小于上限的原图。"""
    max_edge = _PNG_DOWNLOAD_MAX_EDGES[resolution]
    try:
        with Image.open(png_path) as image:
            image.load()
            if max(image.size) > max_edge:
                if image.mode not in {"RGB", "RGBA", "L", "LA"}:
                    image = image.convert("RGBA" if "A" in image.getbands() else "RGB")
                image.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)
                output = BytesIO()
                image.save(output, format="PNG", optimize=True)
                return output.getvalue()
            return png_path.read_bytes()
    except (OSError, ValueError) as exc:
        raise HTTPException(422, "预览图无法转换为 PNG") from exc


@router.get("/api/resources/{resource_id}/preview")
def resource_preview(
    resource_id: int,
    version_id: int | None = Query(None),
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_read_dep),
) -> FileResponse:
    row = _resource_row(db, resource_id, include_deleted=version_id is not None)
    if not can_view_resource(db, row, user):
        raise HTTPException(403, "无可见权限")
    version = _version_row(db, resource_id, version_id, include_deleted=version_id is not None)
    if is_oss_ref(version["png_path"]):
        url = asset_preview_url(version["png_path"])
        if not url:
            raise HTTPException(503, "OSS 预览地址生成失败")
        return RedirectResponse(url, status_code=307)  # type: ignore[return-value]
    path = _safe_abs(version["png_path"])
    if path is None or not path.exists():
        raise HTTPException(404, "预览图不存在")
    return FileResponse(path)


@router.get("/api/resources/{resource_id}/preview-thumb")
def resource_preview_thumb(
    resource_id: int,
    version_id: int | None = Query(None),
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_read_dep),
) -> FileResponse:
    row = _resource_row(db, resource_id, include_deleted=version_id is not None)
    if not can_view_resource(db, row, user):
        raise HTTPException(403, "无可见权限")
    version = _version_row(db, resource_id, version_id, include_deleted=version_id is not None)
    if is_oss_ref(version["png_path"]):
        url = asset_preview_url(version["png_path"], thumb=True)
        if not url:
            raise HTTPException(503, "OSS 小图地址生成失败")
        return RedirectResponse(url, status_code=307)  # type: ignore[return-value]
    path = _safe_abs(version["png_path"])
    if path is None or not path.exists():
        raise HTTPException(404, "预览图不存在")
    try:
        thumb = _ensure_preview_thumb(path, int(version["id"]))
    except Exception:
        return FileResponse(path, headers={"Cache-Control": "private, max-age=3600"})
    return FileResponse(thumb, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=86400"})


@router.get("/api/resources/{resource_id}/download")
@_cleanup_oss_materialized
def download_resource(
    resource_id: int,
    with_fonts: bool = Query(False),
    version_id: int | None = Query(None),
    format: str | None = Query(None, pattern="^(pptx-embedded|pptx|zip|png)$"),
    resolution: str = Query("4k", pattern="^(4k|2k|1080p|720p)$"),
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_read_dep),
):
    row = _resource_row(db, resource_id, include_deleted=version_id is not None)
    if not can_manage_resource(db, row, user):
        raise HTTPException(403, "无管理权限，不能下载素材")
    version = _version_row(db, resource_id, version_id, include_deleted=version_id is not None)

    download_format = format or ("zip" if with_fonts else "pptx")
    filename_base = f"{row['name']}_v{version['version_no']}"
    if download_format == "png":
        png_path = _resource_file_abs(version["png_path"])
        if png_path is None or not png_path.exists():
            raise HTTPException(404, "预览 PNG 不存在")
        content = _png_download_bytes(png_path, resolution)
        return Response(
            content=content,
            media_type="image/png",
            headers={"Content-Disposition": _content_disposition(f"{filename_base}_{resolution}.png")},
        )

    ppt_path = _resource_file_abs(version["ppt_path"])
    if ppt_path is None or not ppt_path.exists():
        raise HTTPException(404, "PPT 文件不存在")
    if download_format == "pptx":
        try:
            content = normalized_pptx_bytes(ppt_path, db)
        except FontResolutionError as exc:
            raise HTTPException(422, str(exc)) from exc
        return Response(
            content=content,
            media_type="application/vnd.openxmlformats-officedocument.presentationml.presentation",
            headers={"Content-Disposition": _content_disposition(f"{filename_base}.pptx")},
        )

    if download_format == "pptx-embedded":
        font_names = _json_loads(version["font_names"], [])
        try:
            content = embed_fonts_in_pptx(ppt_path, db, font_names)
        except FontEmbeddingError as exc:
            raise HTTPException(422, str(exc)) from exc
        return Response(
            content=content,
            media_type="application/vnd.openxmlformats-officedocument.presentationml.presentation",
            headers={"Content-Disposition": _content_disposition(f"{filename_base}_embedded_fonts.pptx")},
        )

    font_names = _json_loads(version["font_names"], [])
    fonts, _ = _build_fonts_bundle(db, font_names)
    missing = _json_loads(version["missing_fonts"], [])
    buffer = io.BytesIO()
    try:
        ppt_content = normalized_pptx_bytes(ppt_path, db)
    except FontResolutionError as exc:
        raise HTTPException(422, str(exc)) from exc
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as package:
        package.writestr(ppt_path.name, ppt_content)
        _write_fonts_into_zip(package, fonts, missing)
    content = buffer.getvalue()
    return Response(
        content=content,
        media_type="application/zip",
        headers={"Content-Disposition": _content_disposition(f"{filename_base}_with_fonts.zip")},
    )


def _dedupe_resource_ids(resource_ids: list[int]) -> list[int]:
    """保序去重；批量下载与合并页序都严格使用调用方传入的顺序。"""
    return list(dict.fromkeys(resource_ids))


def _load_manageable_entries(
    db: sqlite3.Connection,
    resource_ids: list[int],
    user: sqlite3.Row,
) -> list[tuple[sqlite3.Row, sqlite3.Row]]:
    if len(resource_ids) > BULK_DOWNLOAD_MAX_ITEMS:
        raise HTTPException(
            413,
            f"一次最多批量下载 {BULK_DOWNLOAD_MAX_ITEMS} 项素材，请减少选择数量后分批下载",
        )
    if not resource_ids:
        return []

    placeholders = ",".join("?" for _ in resource_ids)
    params = tuple(resource_ids)
    resource_rows = {
        int(row["id"]): row
        for row in db.execute(
            f"SELECT * FROM resources WHERE id IN ({placeholders}) AND deleted_at IS NULL",
            params,
        )
    }
    manageable_ids = manageable_resource_ids(db, user)
    version_rows = {
        int(row["resource_id"]): row
        for row in db.execute(
            f"""
            SELECT v.* FROM resource_versions v
            JOIN resources r ON r.id = v.resource_id AND r.current_version = v.version_no
            WHERE v.resource_id IN ({placeholders}) AND v.deleted_at IS NULL
            """,
            params,
        )
    }

    entries: list[tuple[sqlite3.Row, sqlite3.Row]] = []
    for resource_id in resource_ids:
        resource = resource_rows.get(resource_id)
        if resource is None:
            raise HTTPException(404, "资源不存在或已删除")
        if resource_id not in manageable_ids:
            raise HTTPException(403, f"无管理权限，不能下载素材「{resource['name']}」")
        version = version_rows.get(resource_id)
        if version is None:
            raise HTTPException(404, "版本不存在或已删除")
        entries.append((resource, version))
    return entries


def _new_export_path(suffix: str) -> Path:
    settings.downloads_dir.mkdir(parents=True, exist_ok=True)
    handle = tempfile.NamedTemporaryFile(
        prefix="resources_",
        suffix=suffix,
        dir=settings.downloads_dir,
        delete=False,
    )
    handle.close()
    return Path(handle.name)


def _bulk_font_info(
    entries: list[tuple[sqlite3.Row, sqlite3.Row]],
) -> tuple[list[str], list[str]]:
    """聚合所选版本的字体名与已知缺失字体，忽略大小写去重并保持首次出现顺序。"""
    font_names: list[str] = []
    missing_fonts: list[str] = []
    seen_names: set[str] = set()
    seen_missing: set[str] = set()
    for _resource, version in entries:
        for name in _json_loads(version["font_names"], []):
            cleaned = (name or "").strip()
            key = cleaned.lower()
            if cleaned and key not in seen_names:
                font_names.append(cleaned)
                seen_names.add(key)
        for name in _json_loads(version["missing_fonts"], []):
            cleaned = (name or "").strip()
            key = cleaned.lower()
            if cleaned and key not in seen_missing:
                missing_fonts.append(cleaned)
                seen_missing.add(key)
    return font_names, missing_fonts


def _bulk_file_response(
    path: Path,
    filename: str,
    media_type: str,
) -> FileResponse:
    return FileResponse(
        path,
        media_type=media_type,
        headers={"Content-Disposition": _content_disposition(filename)},
        background=BackgroundTask(path.unlink, missing_ok=True),
    )


def _build_separate_archive(
    entries: list[tuple[sqlite3.Row, sqlite3.Row]],
    payload: ResourceBulkDownloadPayload,
    db: sqlite3.Connection,
) -> tuple[Path, str]:
    """逐页保留当前版本文件并按所选格式打包为 ZIP。"""

    archive_names = export_archive_names(
        [{"name": resource["name"], "version_no": version["version_no"]} for resource, version in entries]
    )
    archive_path = _new_export_path(".zip")
    source_bytes = 0
    try:
        with zipfile.ZipFile(archive_path, "w", zipfile.ZIP_DEFLATED) as archive:
            if payload.format == "png":
                for (resource, version), archive_name in zip(entries, archive_names):
                    # Keep only one OSS-materialized source alive at a time: an
                    # outer request scope would retain every downloaded source
                    # until the ZIP response had finished.
                    with materialization_scope():
                        png_path = _resource_file_abs(version["png_path"])
                        if png_path is None or not png_path.is_file():
                            raise HTTPException(409, f"素材「{resource['name']}」的预览 PNG 不存在，未生成不完整下载")
                        source_bytes = _charge_source_bytes(source_bytes, png_path)
                        member_name = archive_name.removesuffix(".pptx") + f"_{payload.resolution}.png"
                        content = _png_download_bytes(png_path, payload.resolution)
                    archive.writestr(member_name, content)
            else:
                for (resource, version), archive_name in zip(entries, archive_names):
                    with materialization_scope():
                        ppt_path = _resource_file_abs(version["ppt_path"])
                        if ppt_path is None or not ppt_path.is_file():
                            raise HTTPException(409, f"素材「{resource['name']}」的 PPT 文件不存在，未生成不完整下载")
                        source_bytes = _charge_source_bytes(source_bytes, ppt_path)
                        font_names = _json_loads(version["font_names"], [])
                        try:
                            if payload.format == "pptx-embedded":
                                content = embed_fonts_in_pptx(ppt_path, db, font_names)
                                member_name = archive_name.removesuffix(".pptx") + "_embedded_fonts.pptx"
                            else:
                                content = normalized_pptx_bytes(ppt_path, db)
                                member_name = archive_name
                        except FontResolutionError as exc:
                            raise HTTPException(422, f"「{resource['name']}」：{exc}") from exc
                    archive.writestr(member_name, content)
                if payload.format == "zip":
                    all_font_names, all_missing_fonts = _bulk_font_info(entries)
                    fonts, _ = _build_fonts_bundle(db, all_font_names)
                    _write_fonts_into_zip(archive, fonts, all_missing_fonts)
    except Exception:
        archive_path.unlink(missing_ok=True)
        raise
    return archive_path, f"单页素材_{len(entries)}项.zip"


def _build_merged_export(
    entries: list[tuple[sqlite3.Row, sqlite3.Row]],
    payload: ResourceBulkDownloadPayload,
    db: sqlite3.Connection,
) -> tuple[Path, str, str]:
    """按传入顺序把所选素材的当前版本合并为一份 PPT（或含字体的 ZIP）。"""
    input_paths: list[Path] = []
    source_bytes = 0
    for resource, version in entries:
        ppt_path = _resource_file_abs(version["ppt_path"])
        if ppt_path is None or not ppt_path.is_file():
            raise HTTPException(409, f"素材「{resource['name']}」的 PPT 文件不存在，未生成不完整下载")
        source_bytes = _charge_source_bytes(source_bytes, ppt_path)
        input_paths.append(ppt_path)
    font_names, missing_fonts = _bulk_font_info(entries)
    merged_path = _new_export_path(".pptx")
    try:
        try:
            merge_pptx_files(
                input_paths,
                merged_path,
                max_sources=BULK_DOWNLOAD_MAX_ITEMS,
                max_uncompressed_bytes=BULK_DOWNLOAD_MAX_MERGED_UNCOMPRESSED_BYTES,
            )
        except PptxMergeLimitError as exc:
            raise HTTPException(413, str(exc)) from exc
        except (OSError, ValueError, zipfile.BadZipFile) as exc:
            raise HTTPException(422, "所选素材无法合并为 PPT，未生成不完整下载") from exc

        if payload.format == "pptx-embedded":
            try:
                content = embed_fonts_in_pptx(merged_path, db, font_names)
            except FontResolutionError as exc:
                raise HTTPException(422, str(exc)) from exc
            merged_path.write_bytes(content)
            return merged_path, f"单页素材_合并_{len(entries)}项_内嵌字体.pptx", _PPTX_MEDIA_TYPE

        try:
            normalize_export_fonts(merged_path, db)
        except FontResolutionError as exc:
            raise HTTPException(422, str(exc)) from exc
        if payload.format == "pptx":
            return merged_path, f"单页素材_合并_{len(entries)}项.pptx", _PPTX_MEDIA_TYPE

        zip_path = _new_export_path(".zip")
        try:
            fonts, _ = _build_fonts_bundle(db, font_names)
            with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as archive:
                archive.write(merged_path, arcname=f"单页素材_合并_{len(entries)}项.pptx")
                _write_fonts_into_zip(archive, fonts, missing_fonts)
        except Exception:
            zip_path.unlink(missing_ok=True)
            raise
        merged_path.unlink(missing_ok=True)
        return zip_path, f"单页素材_合并_{len(entries)}项_含字体.zip", "application/zip"
    except Exception:
        merged_path.unlink(missing_ok=True)
        raise


@router.post("/api/resources/bulk-summary")
def bulk_resource_summary(
    payload: ResourceBulkSummaryPayload,
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_read_dep),
) -> dict[str, Any]:
    """按传入顺序返回所选素材名称与当前版本，供批量下载确认合并页序。"""
    entries = _load_manageable_entries(
        db, _dedupe_resource_ids(payload.resource_ids), user
    )
    return {
        "items": [
            {
                "id": int(resource["id"]),
                "name": resource["name"],
                "version_no": int(version["version_no"]),
            }
            for resource, version in entries
        ]
    }


@router.post("/api/resources/bulk-download")
@_cleanup_oss_materialized
def bulk_download_resources(
    payload: ResourceBulkDownloadPayload,
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_read_dep),
) -> FileResponse:
    """批量下载所选素材当前版本；默认按传入顺序合并为一份 PPT。"""
    if payload.mode == "merged" and payload.format == "png":
        raise HTTPException(400, "合并模式不支持 PNG，请切换为逐页单独文件（ZIP）后下载 PNG")
    entries = _load_manageable_entries(
        db, _dedupe_resource_ids(payload.resource_ids), user
    )
    if payload.mode == "merged":
        path, filename, media_type = _build_merged_export(entries, payload, db)
    else:
        path, filename = _build_separate_archive(entries, payload, db)
        media_type = "application/zip"

    return _bulk_file_response(path, filename, media_type)
