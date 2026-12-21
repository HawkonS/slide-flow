"""Durable preview/apply workflow for names extracted from single-page PPTX sources."""

from __future__ import annotations

import json
import re
import sqlite3
import threading
import unicodedata
import uuid
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import HTTPException

from app.core.oss import StorageConfigurationError, StorageUnavailableError
from app.core.permissions import can_manage_resource, can_view_resource, manageable_resource_ids
from app.core.ppt_modules.titles import extract_pptx_titles
from app.db import get_db, now_iso
from app.services.files import _resource_file_abs, asset_preview_url, materialization_scope


READY = "would_rename"
GENERIC_TITLES = {
    "目录", "谢谢", "感谢聆听", "谢谢聆听", "感谢观看", "谢谢观看", "结束", "谢谢大家",
    "thank you", "thanks", "thanks for watching",
}
PLACEHOLDER_MARKERS = ("单击此处", "点击此处", "单击添加", "点击添加", "请输入标题", "在此输入")
FLAG_LABELS = {
    "short_title": "标题过短",
    "generic_title": "常见通用标题",
    "placeholder_like": "疑似标题占位符",
    "numeric_title": "只有数字或符号",
    "long_title": "标题过长",
    "sentence_like": "疑似正文句子而非标题",
    "duplicate_candidate_title": "多页提取出相同标题",
}

_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="title-governance")
RUN_LEASE_MINUTES = 2


class InspectionFailure(Exception):
    def __init__(self, status: str, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def normalize_title(value: str) -> str:
    visible = "".join(
        " " if char.isspace() else "" if unicodedata.category(char) in {"Cc", "Cf"} else char
        for char in (value or "")
    )
    return re.sub(r"\s+", " ", visible).strip()[:120].rstrip()


def extract_titles_for_ref(ppt_ref: str) -> list[str]:
    with materialization_scope():
        source = _resource_file_abs(ppt_ref)
        if source is None or not source.is_file():
            raise InspectionFailure("no_source", "找不到当前版本的原始 PPT 文件")
        return extract_pptx_titles(source)


def title_flags(candidate: str) -> list[str]:
    flags: list[str] = []
    lowered = candidate.casefold().strip(" .。!！?？:：")
    if len(candidate) < 2:
        flags.append("short_title")
    if lowered in GENERIC_TITLES:
        flags.append("generic_title")
    if any(marker in candidate for marker in PLACEHOLDER_MARKERS):
        flags.append("placeholder_like")
    if candidate and not re.search(r"[A-Za-z\u4e00-\u9fff]", candidate):
        flags.append("numeric_title")
    if len(candidate) > 30:
        flags.append("long_title")
    if re.search(r"[，。；;]|[：:]$", candidate):
        flags.append("sentence_like")
    return flags


def inspect_resource(
    row: dict[str, Any],
    extract_fn=None,
) -> dict[str, Any]:
    extractor = extract_fn or extract_titles_for_ref
    current_name = normalize_title(str(row.get("name") or ""))
    source_id = int(row["version_id"]) if row.get("version_id") else None
    result: dict[str, Any] = {
        "resource_id": int(row["resource_id"]),
        "current_name": current_name,
        "extracted_title": "",
        "status": "",
        "flags": [],
        "message": "",
        "current_version_no": int(row.get("current_version") or 0),
        "source_version_id": source_id,
        "ppt_ref": str(row.get("ppt_path") or ""),
    }
    if not source_id or not result["ppt_ref"]:
        result.update(status="no_source", message="当前版本不存在、已删除或缺少原始 PPT")
        return result
    try:
        titles = extractor(result["ppt_ref"])
    except InspectionFailure as exc:
        result.update(status=exc.status, message=exc.message)
        return result
    except (StorageConfigurationError, StorageUnavailableError) as exc:
        result.update(status="storage_error", message=str(exc)[:500])
        return result
    except Exception as exc:  # keep one bad source from aborting the whole preview
        result.update(status="extract_error", message=f"{type(exc).__name__}: {exc}"[:500])
        return result
    if len(titles) != 1:
        result.update(
            status="unexpected_slide_count" if titles else "no_title_or_unreadable",
            message=(f"源文件包含 {len(titles)} 页，不是单页素材" if titles else "未提取到标题（无标题或源文件不可读取）"),
        )
        return result
    candidate = normalize_title(titles[0])
    result["extracted_title"] = candidate
    if not candidate:
        result.update(status="no_title", message="未提取到可见标题")
    elif candidate == current_name:
        result.update(status="same", message="名称已经与提取标题一致")
    else:
        result.update(status=READY, flags=title_flags(candidate))
    return result


def finalize_results(rows: list[dict[str, Any]]) -> dict[str, Any]:
    candidate_counts = Counter(
        row["extracted_title"] for row in rows if row["status"] == READY and row["extracted_title"]
    )
    current_counts = Counter(row["current_name"] for row in rows if row["current_name"])
    flag_counts: Counter[str] = Counter()
    for row in rows:
        if row["status"] == READY and candidate_counts[row["extracted_title"]] > 1:
            if "duplicate_candidate_title" not in row["flags"]:
                row["flags"].append("duplicate_candidate_title")
        for flag in row["flags"]:
            flag_counts[flag] += 1
    status_counts = Counter(row["status"] for row in rows)
    ready = sum(1 for row in rows if row["status"] == READY and not row["flags"])
    review = sum(1 for row in rows if row["status"] == READY and row["flags"])
    return {
        "total": len(rows),
        "status_counts": dict(sorted(status_counts.items())),
        "flag_counts": dict(sorted(flag_counts.items())),
        "ready_to_rename": ready,
        "needs_review": review,
        "duplicate_current_name_groups": sum(1 for count in current_counts.values() if count > 1),
        "duplicate_candidate_groups": sum(1 for count in candidate_counts.values() if count > 1),
    }


def _snapshot_rows(db: sqlite3.Connection, owner_id: int) -> list[dict[str, Any]]:
    rows = db.execute(
        """SELECT r.*, r.id AS resource_id, r.name, r.current_version,
                  v.id AS version_id, v.ppt_path
           FROM resources r
           LEFT JOIN resource_versions v
             ON v.resource_id = r.id AND v.version_no = r.current_version AND v.deleted_at IS NULL
           WHERE r.deleted_at IS NULL
           ORDER BY r.id"""
    ).fetchall()
    owner = db.execute("SELECT * FROM users WHERE id = ?", (owner_id,)).fetchone()
    if owner is None:
        return []
    manageable = manageable_resource_ids(db, owner)
    return [
        dict(row) for row in rows
        if int(row["resource_id"]) in manageable and can_view_resource(db, row, owner)
    ]


def _lease_deadline() -> str:
    return (datetime.now(timezone.utc) + timedelta(minutes=RUN_LEASE_MINUTES)).strftime("%Y-%m-%dT%H:%M:%SZ")


def _expire_stale_title_governance_runs(db: sqlite3.Connection) -> None:
    now = now_iso()
    queued_cutoff = (
        datetime.now(timezone.utc) - timedelta(minutes=2)
    ).strftime("%Y-%m-%dT%H:%M:%SZ")
    db.execute(
        """UPDATE resource_title_governance_runs
           SET status = 'failed', error_message = '提取任务未能启动，请重新提取',
               worker_token = NULL, lease_until = NULL, updated_at = ?
           WHERE status = 'queued' AND updated_at < ?""",
        (now, queued_cutoff),
    )
    db.execute(
        """UPDATE resource_title_governance_runs
           SET status = 'failed', error_message = '提取进程中断或超时，请重新提取',
               worker_token = NULL, lease_until = NULL, updated_at = ?
           WHERE status = 'running' AND (lease_until IS NULL OR lease_until < ?)""",
        (now, now),
    )


def refresh_title_governance_runs(db: sqlite3.Connection) -> None:
    """Expire abandoned runs and resume a queued run that was never scheduled."""
    now = now_iso()
    cutoff = (
        datetime.now(timezone.utc) - timedelta(minutes=2)
    ).strftime("%Y-%m-%dT%H:%M:%SZ")
    stale = db.execute(
        """SELECT 1 FROM resource_title_governance_runs
           WHERE (status = 'queued' AND updated_at < ?)
              OR (status = 'running' AND (lease_until IS NULL OR lease_until < ?))
           LIMIT 1""",
        (cutoff, now),
    ).fetchone()
    if stale:
        _expire_stale_title_governance_runs(db)
    queued = [int(row["id"]) for row in db.execute(
        "SELECT id FROM resource_title_governance_runs WHERE status = 'queued' ORDER BY id"
    ).fetchall()]
    db.commit()
    for run_id in queued:
        schedule_title_governance_run(run_id)


def create_title_governance_run(db: sqlite3.Connection, owner_id: int) -> tuple[int, bool]:
    _expire_stale_title_governance_runs(db)
    existing = db.execute(
        """SELECT id FROM resource_title_governance_runs
           WHERE owner_id = ? AND status IN ('queued', 'running') ORDER BY id DESC LIMIT 1""",
        (owner_id,),
    ).fetchone()
    if existing:
        return int(existing["id"]), False
    rows = _snapshot_rows(db, owner_id)
    ts = now_iso()
    cursor = db.execute(
        """INSERT INTO resource_title_governance_runs
           (owner_id, status, total, completed, created_at, updated_at)
           VALUES (?, ?, ?, 0, ?, ?)""",
        (owner_id, "queued" if rows else "ready", len(rows), ts, ts),
    )
    run_id = int(cursor.lastrowid)
    db.executemany(
        """INSERT INTO resource_title_governance_items
           (run_id, resource_id, current_name, current_version_no, source_version_id, ppt_ref, status)
           VALUES (?, ?, ?, ?, ?, ?, 'pending')""",
        [
            (
                run_id, row["resource_id"], normalize_title(str(row["name"] or "")),
                int(row["current_version"] or 0), row["version_id"], str(row["ppt_path"] or ""),
            )
            for row in rows
        ],
    )
    if not rows:
        db.execute(
            "UPDATE resource_title_governance_runs SET summary_json = ?, updated_at = ? WHERE id = ?",
            (json.dumps(finalize_results([]), ensure_ascii=False, separators=(",", ":")), ts, run_id),
        )
    return run_id, True


def schedule_title_governance_run(run_id: int) -> None:
    token = uuid.uuid4().hex
    db = get_db()
    try:
        cursor = db.execute(
            """UPDATE resource_title_governance_runs
               SET status = 'running', worker_token = ?, lease_until = ?, updated_at = ?
               WHERE id = ? AND status = 'queued'""",
            (token, _lease_deadline(), now_iso(), run_id),
        )
        db.commit()
        if cursor.rowcount != 1:
            return
    finally:
        db.close()
    try:
        _executor.submit(execute_title_governance_run, run_id, token)
    except Exception as exc:
        failed = get_db()
        try:
            failed.execute(
                """UPDATE resource_title_governance_runs
                   SET status = 'failed', error_message = ?, updated_at = ?, lease_until = NULL
                   WHERE id = ? AND worker_token = ? AND status = 'running'""",
                (f"提取任务未能启动：{type(exc).__name__}", now_iso(), run_id, token),
            )
            failed.commit()
        finally:
            failed.close()


def _heartbeat_title_governance_run(run_id: int, worker_token: str, stop: threading.Event) -> None:
    db = get_db()
    try:
        while not stop.wait(30):
            try:
                updated = db.execute(
                    """UPDATE resource_title_governance_runs SET lease_until = ?, updated_at = ?
                       WHERE id = ? AND worker_token = ? AND status = 'running'""",
                    (_lease_deadline(), now_iso(), run_id, worker_token),
                )
                db.commit()
                if updated.rowcount != 1:
                    break
            except sqlite3.OperationalError:
                db.rollback()
                # A busy writer is transient; keep heartbeating until the run
                # ends or another process legitimately owns it.
                continue
    finally:
        db.close()


def recover_interrupted_title_governance_runs() -> None:
    db = get_db()
    try:
        _expire_stale_title_governance_runs(db)
        db.commit()
    finally:
        db.close()


def shutdown_title_governance() -> None:
    _executor.shutdown(wait=False, cancel_futures=False)


def execute_title_governance_run(run_id: int, worker_token: str) -> None:
    db = get_db()
    heartbeat_stop = threading.Event()
    heartbeat: threading.Thread | None = None
    try:
        run = db.execute("SELECT * FROM resource_title_governance_runs WHERE id = ?", (run_id,)).fetchone()
        if run is None or run["status"] != "running" or run["worker_token"] != worker_token:
            return
        rows = [dict(row) for row in db.execute(
            "SELECT * FROM resource_title_governance_items WHERE run_id = ? AND status = 'pending' ORDER BY resource_id",
            (run_id,),
        ).fetchall()]
        results: dict[int, dict[str, Any]] = {}
        extraction_rows = [
            {
                "resource_id": row["resource_id"],
                "name": row["current_name"],
                "current_version": row["current_version_no"],
                "version_id": row["source_version_id"],
                "ppt_path": row["ppt_ref"],
            }
            for row in rows
        ]
        heartbeat = threading.Thread(
            target=_heartbeat_title_governance_run,
            args=(run_id, worker_token, heartbeat_stop),
            name=f"title-governance-heartbeat-{run_id}",
            daemon=True,
        )
        heartbeat.start()
        with ThreadPoolExecutor(max_workers=4, thread_name_prefix="title-extract") as pool:
            futures = {pool.submit(inspect_resource, row): row["resource_id"] for row in extraction_rows}
            for completed, future in enumerate(as_completed(futures), start=1):
                result = future.result()
                resource_id = result["resource_id"]
                results[resource_id] = result
                updated = db.execute(
                    """UPDATE resource_title_governance_items
                       SET extracted_title = ?, status = ?, flags_json = ?, message = ?
                       WHERE run_id = ? AND resource_id = ?
                         AND EXISTS (SELECT 1 FROM resource_title_governance_runs
                                     WHERE id = ? AND worker_token = ? AND status = 'running')""",
                    (
                        result["extracted_title"], result["status"],
                        json.dumps(result["flags"], ensure_ascii=False), result["message"],
                        run_id, resource_id, run_id, worker_token,
                    ),
                )
                if updated.rowcount != 1:
                    raise RuntimeError("名称提取任务已不再由当前进程持有")
                db.execute(
                    """UPDATE resource_title_governance_runs
                       SET completed = ?, updated_at = ?, lease_until = ?
                       WHERE id = ? AND worker_token = ? AND status = 'running'""",
                    (completed, now_iso(), _lease_deadline(), run_id, worker_token),
                )
                # Release SQLite's writer lock before waiting for the next PPTX.
                db.commit()
        ordered = [results[int(row["resource_id"])] for row in rows]
        summary = finalize_results(ordered)
        ts = now_iso()
        active = db.execute(
            "SELECT 1 FROM resource_title_governance_runs WHERE id = ? AND worker_token = ? AND status = 'running'",
            (run_id, worker_token),
        ).fetchone()
        if active is None:
            db.rollback()
            return
        for result in ordered:
            db.execute(
                """UPDATE resource_title_governance_items
                   SET flags_json = ?, decision = ?, confirmed_name = ?, decided_at = ?
                   WHERE run_id = ? AND resource_id = ?""",
                (
                    json.dumps(result["flags"], ensure_ascii=False),
                    "pending", None, None,
                    run_id, result["resource_id"],
                ),
            )
        db.execute(
            """UPDATE resource_title_governance_runs
               SET status = 'ready', completed = total, summary_json = ?, updated_at = ?, finished_at = ?,
                   lease_until = NULL
               WHERE id = ? AND worker_token = ? AND status = 'running'""",
            (json.dumps(summary, ensure_ascii=False, separators=(",", ":")), ts, ts, run_id, worker_token),
        )
        db.commit()
    except Exception as exc:
        db.rollback()
        db.execute(
            """UPDATE resource_title_governance_runs
               SET status = 'failed', error_message = ?, updated_at = ?, lease_until = NULL
               WHERE id = ? AND worker_token = ? AND status = 'running'""",
            (f"{type(exc).__name__}: {exc}"[:1000], now_iso(), run_id, worker_token),
        )
        db.commit()
    finally:
        heartbeat_stop.set()
        if heartbeat is not None:
            heartbeat.join(timeout=2)
        db.close()


def serialize_title_governance_run(db: sqlite3.Connection, run_id: int, owner_id: int) -> dict[str, Any] | None:
    run = db.execute(
        "SELECT * FROM resource_title_governance_runs WHERE id = ? AND owner_id = ?",
        (run_id, owner_id),
    ).fetchone()
    if run is None:
        return None
    owner = db.execute("SELECT * FROM users WHERE id = ?", (owner_id,)).fetchone()
    if run["status"] != "ready":
        # Progress polling only needs counters; loading every item on each tick
        # made large runs expensive while extraction was still in progress.
        return {
            "id": int(run["id"]),
            "status": run["status"],
            "total": int(run["total"]),
            "completed": int(run["completed"]),
            "summary": json.loads(run["summary_json"] or "{}"),
            "error_message": run["error_message"],
            "created_at": run["created_at"],
            "updated_at": run["updated_at"],
            "finished_at": run["finished_at"],
            "items": [],
        }
    items = []
    item_rows = db.execute(
        """SELECT i.*, v.png_path
           FROM resource_title_governance_items i
           LEFT JOIN resource_versions v ON v.id = i.source_version_id
           WHERE i.run_id = ? ORDER BY i.resource_id""",
        (run_id,),
    ).fetchall()
    resource_ids = [int(row["resource_id"]) for row in item_rows]
    resources_by_id: dict[int, sqlite3.Row] = {}
    for offset in range(0, len(resource_ids), 500):
        chunk = resource_ids[offset:offset + 500]
        if not chunk:
            continue
        placeholders = ",".join("?" for _ in chunk)
        resources_by_id.update({
            int(row["id"]): row
            for row in db.execute(
                f"SELECT * FROM resources WHERE id IN ({placeholders})", chunk
            ).fetchall()
        })
    for row in item_rows:
        flags = json.loads(row["flags_json"] or "[]")
        resource = resources_by_id.get(int(row["resource_id"]))
        can_preview = bool(
            owner is not None and resource is not None and resource["deleted_at"] is None
            and can_view_resource(db, resource, owner)
        )
        if not can_preview:
            items.append({
                "resource_id": int(row["resource_id"]),
                "current_name": "",
                "extracted_title": "",
                "status": "permission_revoked",
                "flags": [],
                "needs_review": False,
                "current_version_no": int(row["current_version_no"]),
                "message": "当前无权查看该素材，或素材已删除",
                "decision": "pending",
                "confirmed_name": None,
                "decided_at": None,
                "applied_name": None,
                "applied_at": row["applied_at"],
                "preview_url": None,
                "original_preview_url": None,
            })
            continue
        preview_url = asset_preview_url(row["png_path"], thumb=True) if can_preview and row["png_path"] else None
        original_preview_url = asset_preview_url(row["png_path"]) if can_preview and row["png_path"] else None
        if can_preview and row["png_path"] and not preview_url:
            preview_url = f"/api/resources/{row['resource_id']}/preview-thumb?version_id={row['source_version_id']}"
        if can_preview and row["png_path"] and not original_preview_url:
            original_preview_url = f"/api/resources/{row['resource_id']}/preview?version_id={row['source_version_id']}"
        items.append({
            "resource_id": int(row["resource_id"]),
            "current_name": row["current_name"],
            "extracted_title": row["extracted_title"],
            "status": row["status"],
            "flags": flags,
            "needs_review": bool(flags),
            "current_version_no": int(row["current_version_no"]),
            "message": row["message"],
            "decision": row["decision"],
            "confirmed_name": row["confirmed_name"],
            "decided_at": row["decided_at"],
            "applied_name": row["applied_name"],
            "applied_at": row["applied_at"],
            "preview_url": preview_url,
            "original_preview_url": original_preview_url,
        })
    return {
        "id": int(run["id"]),
        "status": run["status"],
        "total": int(run["total"]),
        "completed": int(run["completed"]),
        "summary": json.loads(run["summary_json"] or "{}"),
        "error_message": run["error_message"],
        "created_at": run["created_at"],
        "updated_at": run["updated_at"],
        "finished_at": run["finished_at"],
        "items": items,
    }


def latest_title_governance_run(db: sqlite3.Connection, owner_id: int) -> dict[str, Any] | None:
    row = db.execute(
        "SELECT id FROM resource_title_governance_runs WHERE owner_id = ? ORDER BY id DESC LIMIT 1",
        (owner_id,),
    ).fetchone()
    return serialize_title_governance_run(db, int(row["id"]), owner_id) if row else None


def decide_title_governance_item(
    db: sqlite3.Connection,
    run_id: int,
    owner: sqlite3.Row,
    resource_id: int,
    action: str,
    name: str | None,
) -> dict[str, Any] | None:
    run = db.execute(
        "SELECT status FROM resource_title_governance_runs WHERE id = ? AND owner_id = ?",
        (run_id, owner["id"]),
    ).fetchone()
    if run is None:
        raise HTTPException(404, "治理记录不存在")
    if run["status"] != "ready":
        raise HTTPException(409, "名称提取尚未完成，请稍后处理")
    item = db.execute(
        "SELECT * FROM resource_title_governance_items WHERE run_id = ? AND resource_id = ?",
        (run_id, resource_id),
    ).fetchone()
    if item is None:
        raise HTTPException(404, "提取条目不存在")
    if item["status"] != READY:
        raise HTTPException(409, "只有存在名称差异的条目可以确认或忽略")
    if item["applied_at"]:
        raise HTTPException(409, "已经应用的条目不能再修改")
    ts = now_iso()
    if action == "confirm":
        raw_name = (name or "").strip()
        normalized_name = normalize_title(raw_name)
        if not normalized_name:
            raise HTTPException(400, "请填写确认使用的名称")
        if len(raw_name) > 120:
            raise HTTPException(400, "素材名称不能超过 120 个字符")
        db.execute(
            """UPDATE resource_title_governance_items
               SET decision = 'confirmed', confirmed_name = ?, decided_at = ?
               WHERE run_id = ? AND resource_id = ?""",
            (normalized_name, ts, run_id, resource_id),
        )
    elif action == "ignore":
        db.execute(
            """UPDATE resource_title_governance_items
               SET decision = 'ignored', confirmed_name = NULL, decided_at = ?
               WHERE run_id = ? AND resource_id = ?""",
            (ts, run_id, resource_id),
        )
    elif action == "reset":
        db.execute(
            """UPDATE resource_title_governance_items
               SET decision = 'pending', confirmed_name = NULL, decided_at = NULL
               WHERE run_id = ? AND resource_id = ?""",
            (run_id, resource_id),
        )
    else:
        raise HTTPException(400, "不支持的名称处理动作")
    return serialize_title_governance_run(db, run_id, int(owner["id"]))


def confirm_unflagged_title_governance_items(
    db: sqlite3.Connection,
    run_id: int,
    owner: sqlite3.Row,
) -> dict[str, Any] | None:
    run = db.execute(
        "SELECT status FROM resource_title_governance_runs WHERE id = ? AND owner_id = ?",
        (run_id, owner["id"]),
    ).fetchone()
    if run is None:
        raise HTTPException(404, "治理记录不存在")
    if run["status"] != "ready":
        raise HTTPException(409, "名称提取尚未完成，请稍后处理")
    rows = db.execute(
        """SELECT resource_id, extracted_title FROM resource_title_governance_items
           WHERE run_id = ? AND status = ? AND flags_json = '[]'
             AND decision = 'pending' AND applied_at IS NULL""",
        (run_id, READY),
    ).fetchall()
    if not rows:
        raise HTTPException(400, "当前没有可批量确认的规则通过项")
    ts = now_iso()
    db.executemany(
        """UPDATE resource_title_governance_items
           SET decision = 'confirmed', confirmed_name = ?, decided_at = ?
           WHERE run_id = ? AND resource_id = ? AND decision = 'pending'""",
        [(row["extracted_title"], ts, run_id, row["resource_id"]) for row in rows],
    )
    return serialize_title_governance_run(db, run_id, int(owner["id"]))


def decide_title_governance_items_bulk(
    db: sqlite3.Connection,
    run_id: int,
    owner: sqlite3.Row,
    action: str,
    items: list[dict[str, Any]],
) -> dict[str, Any] | None:
    run = db.execute(
        "SELECT status FROM resource_title_governance_runs WHERE id = ? AND owner_id = ?",
        (run_id, owner["id"]),
    ).fetchone()
    if run is None:
        raise HTTPException(404, "治理记录不存在")
    if run["status"] != "ready":
        raise HTTPException(409, "名称提取尚未完成，请稍后处理")
    unique: dict[int, dict[str, Any]] = {}
    for entry in items:
        unique[int(entry["resource_id"])] = entry
    if not unique:
        raise HTTPException(400, "请选择要批量处理的待确认条目")
    placeholders = ",".join("?" for _ in unique)
    rows = db.execute(
        f"SELECT * FROM resource_title_governance_items WHERE run_id = ? AND resource_id IN ({placeholders})",
        [run_id, *unique],
    ).fetchall()
    if len(rows) != len(unique):
        raise HTTPException(409, "部分条目不在本次提取结果中，请刷新后重试")
    prepared: list[tuple[str, str, str, int, int]] = []
    ts = now_iso()
    for row in rows:
        if row["status"] != READY or row["applied_at"] or row["decision"] != "pending":
            raise HTTPException(409, "批量操作只能处理仍处于待确认状态的条目，请刷新结果")
        if action == "confirm":
            raw_name = str(unique[int(row["resource_id"])].get("name") or "").strip()
            normalized_name = normalize_title(raw_name)
            if not normalized_name:
                raise HTTPException(400, "批量确认的每个条目都需要填写名称")
            if len(raw_name) > 120:
                raise HTTPException(400, "素材名称不能超过 120 个字符")
            prepared.append(("confirmed", normalized_name, ts, run_id, int(row["resource_id"])))
        elif action == "ignore":
            prepared.append(("ignored", "", ts, run_id, int(row["resource_id"])))
        else:
            raise HTTPException(400, "不支持的批量名称处理动作")
    if action == "confirm":
        db.executemany(
            """UPDATE resource_title_governance_items
               SET decision = 'confirmed', confirmed_name = ?, decided_at = ?
               WHERE run_id = ? AND resource_id = ? AND decision = 'pending'""",
            [(name, decided_at, target_run, resource_id) for _, name, decided_at, target_run, resource_id in prepared],
        )
    else:
        db.executemany(
            """UPDATE resource_title_governance_items
               SET decision = 'ignored', confirmed_name = NULL, decided_at = ?
               WHERE run_id = ? AND resource_id = ? AND decision = 'pending'""",
            [(decided_at, target_run, resource_id) for _, _, decided_at, target_run, resource_id in prepared],
        )
    return serialize_title_governance_run(db, run_id, int(owner["id"]))


def apply_title_governance_items(
    db: sqlite3.Connection,
    run_id: int,
    owner: sqlite3.Row,
    resource_ids: list[int],
) -> dict[str, Any]:
    run = db.execute(
        "SELECT * FROM resource_title_governance_runs WHERE id = ? AND owner_id = ?",
        (run_id, owner["id"]),
    ).fetchone()
    if run is None:
        raise HTTPException(404, "治理记录不存在")
    if run["status"] != "ready":
        raise HTTPException(409, "名称提取尚未完成，请稍后再应用")
    ids = list(dict.fromkeys(resource_ids))
    if not ids:
        raise HTTPException(400, "请选择要应用的已确认名称")
    placeholders = ",".join("?" for _ in ids)
    items = db.execute(
        f"""SELECT * FROM resource_title_governance_items
            WHERE run_id = ? AND resource_id IN ({placeholders})
            ORDER BY resource_id""",
        [run_id, *ids],
    ).fetchall()
    if len(items) != len(ids):
        raise HTTPException(409, "部分素材不在这份提取结果中，请刷新后重试")
    ts = now_iso()
    applied: list[int] = []
    for item in items:
        if item["decision"] != "confirmed" or item["applied_at"]:
            raise HTTPException(409, "确认状态已经变化，请刷新后重新确认并应用")
        if item["status"] != READY or not normalize_title(item["confirmed_name"] or ""):
            raise HTTPException(409, "已确认条目中没有有效名称，请重新检查")
        if item["applied_at"]:
            raise HTTPException(409, "选择项中有已经应用过的素材，请刷新结果")
        resource = db.execute(
            "SELECT * FROM resources WHERE id = ? AND deleted_at IS NULL", (item["resource_id"],)
        ).fetchone()
        if resource is None or not can_manage_resource(db, resource, owner):
            raise HTTPException(403, "部分素材已无管理权限，请重新提取")
        version = db.execute(
            """SELECT id, deleted_at FROM resource_versions
               WHERE resource_id = ? AND version_no = ?""",
            (item["resource_id"], resource["current_version"]),
        ).fetchone()
        if (
            normalize_title(str(resource["name"])) != item["current_name"]
            or int(resource["current_version"]) != item["current_version_no"]
            or version is None or version["deleted_at"]
            or version["id"] != item["source_version_id"]
            or str(db.execute(
                "SELECT ppt_path FROM resource_versions WHERE id = ?", (item["source_version_id"],)
            ).fetchone()["ppt_path"] or "") != item["ppt_ref"]
        ):
            raise HTTPException(409, "素材或源文件在提取后发生了变化，请重新提取后再应用")
        new_name = normalize_title(item["confirmed_name"])
        db.execute(
            "UPDATE resources SET name = ?, updated_by = ?, updated_at = ? WHERE id = ?",
            (new_name, owner["id"], ts, item["resource_id"]),
        )
        db.execute(
            """UPDATE resource_title_governance_items
               SET applied_name = ?, applied_at = ? WHERE run_id = ? AND resource_id = ?""",
            (new_name, ts, run_id, item["resource_id"]),
        )
        applied.append(int(item["resource_id"]))
    return {"applied": applied, "run": serialize_title_governance_run(db, run_id, int(owner["id"]))}


def reconcile_title_governance_after_title_commit(
    db: sqlite3.Connection,
    *,
    owner_id: int,
    resource_id: int,
    resource_name: str,
    version_id: int,
    version_no: int,
    ppt_path: str,
) -> None:
    """Settle the matching item after a title correction creates the new version.

    Correction does not call the normal "apply confirmed name" endpoint, but it
    has already published the new title. Leaving the old snapshot pending makes
    the page keep showing the wrong title and offers a stale correction again.
    Only the current owner's latest ready run is touched; all other pending
    decisions in that run are preserved.
    """
    run = db.execute(
        """SELECT id FROM resource_title_governance_runs
           WHERE owner_id = ? AND status = 'ready' ORDER BY id DESC LIMIT 1""",
        (owner_id,),
    ).fetchone()
    if run is None:
        return
    item = db.execute(
        "SELECT resource_id FROM resource_title_governance_items WHERE run_id = ? AND resource_id = ?",
        (int(run["id"]), resource_id),
    ).fetchone()
    if item is None:
        return
    _settle_title_governance_item(
        db,
        run_id=int(run["id"]),
        resource_id=resource_id,
        resource_name=resource_name,
        version_id=version_id,
        version_no=version_no,
        ppt_path=ppt_path,
    )


def _settle_title_governance_item(
    db: sqlite3.Connection,
    *,
    run_id: int,
    resource_id: int,
    resource_name: str,
    version_id: int,
    version_no: int,
    ppt_path: str,
) -> None:
    ts = now_iso()
    db.execute(
        """UPDATE resource_title_governance_items
           SET current_name = ?, extracted_title = ?, status = 'same', flags_json = '[]',
               current_version_no = ?, source_version_id = ?, ppt_ref = ?, message = '',
               decision = 'confirmed', confirmed_name = ?, decided_at = ?,
               applied_name = ?, applied_at = ?
           WHERE run_id = ? AND resource_id = ?""",
        (
            resource_name, resource_name, version_no, version_id, ppt_path,
            resource_name, ts, resource_name, ts, run_id, resource_id,
        ),
    )


def reconcile_latest_title_governance_title_versions(db: sqlite3.Connection, owner_id: int) -> bool:
    """Lazily settle title corrections committed before reconciliation existed.

    No schema marker was stored for those commits, but the version change note
    created by both title-correction paths carries a stable prefix. Only the
    owner's current ready run is updated, and only when its item still points
    at an older version. This turns the already-written title into "applied"
    on the next poll instead of forcing a destructive re-extraction.
    """
    run = db.execute(
        """SELECT id FROM resource_title_governance_runs
           WHERE owner_id = ? AND status = 'ready' ORDER BY id DESC LIMIT 1""",
        (owner_id,),
    ).fetchone()
    if run is None:
        return False
    rows = db.execute(
        """SELECT i.resource_id, r.name AS resource_name,
                  v.id AS version_id, v.version_no AS version_no, v.ppt_path
           FROM resource_title_governance_items i
           JOIN resource_title_governance_runs rr ON rr.id = i.run_id
           JOIN resources r ON r.id = i.resource_id AND r.deleted_at IS NULL
           JOIN resource_versions v ON v.resource_id = r.id
                AND v.version_no = r.current_version AND v.deleted_at IS NULL
           WHERE i.run_id = ? AND rr.owner_id = ? AND rr.status = 'ready'
             AND i.current_version_no != r.current_version
             AND v.created_by = ?
             AND (v.change_note LIKE '纠正页面标题：%' OR v.change_note LIKE '标准模板重做：%')""",
        (int(run["id"]), owner_id, owner_id),
    ).fetchall()
    for row in rows:
        _settle_title_governance_item(
            db,
            run_id=int(run["id"]),
            resource_id=int(row["resource_id"]),
            resource_name=str(row["resource_name"] or ""),
            version_id=int(row["version_id"]),
            version_no=int(row["version_no"]),
            ppt_path=str(row["ppt_path"] or ""),
        )
    return bool(rows)
