#!/usr/bin/env python3
"""Preview or apply title-based renames for active single-page resources.

The default mode is read-only: every current source PPTX is read, its visible
title is extracted, and JSON/CSV reports are written under data/reports/. The
tool never changes a PPTX, creates a resource version, or edits tags/scopes.

Applying names is a separate, explicit two-step action:
  python tools/govern_resource_titles.py --report-dir data/reports/<run>
  python tools/govern_resource_titles.py --apply --from-report data/reports/<run>/report.json \
      --confirm-count <ready count> --actor-id <user id> [--include-review]

Before an apply the database is backed up. Each resource is rechecked against
the preview snapshot (name, current version id/no and source reference) and
updated in its own transaction. Rerunning an applied report skips changed rows.
"""

from __future__ import annotations

import argparse
import csv
import json
import re
import sqlite3
import sys
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
from pathlib import Path
from typing import Any, Callable

PROJECT_ROOT = Path(__file__).resolve().parents[1]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from app.config import settings  # noqa: E402
from app.core.oss import StorageConfigurationError, StorageUnavailableError  # noqa: E402
from app.core.ppt_modules.titles import extract_pptx_titles  # noqa: E402
from app.db import get_db, now_iso  # noqa: E402
from app.services.files import _resource_file_abs, materialization_scope  # noqa: E402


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
CSV_FIELDS = [
    "resource_id", "current_name", "extracted_title", "status", "flags", "needs_review",
    "current_version_no", "source_version_id", "ppt_ref", "message",
]


class InspectionFailure(Exception):
    def __init__(self, status: str, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def normalize_title(value: str) -> str:
    text = re.sub(r"[\s\u200b-\u200d\ufeff]+", " ", value or "").strip()
    return text[:120].rstrip()


def extract_titles_for_ref(ppt_ref: str) -> list[str]:
    with materialization_scope():
        source = _resource_file_abs(ppt_ref)
        if source is None or not source.is_file():
            raise InspectionFailure("no_source", "找不到当前版本的原始 PPT 文件")
        return extract_pptx_titles(source)


def title_flags(current_name: str, candidate: str) -> list[str]:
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
    extract_fn: Callable[[str], list[str]] = extract_titles_for_ref,
) -> dict[str, Any]:
    current_name = normalize_title(str(row.get("name") or ""))
    result: dict[str, Any] = {
        "resource_id": int(row["resource_id"]),
        "current_name": current_name,
        "extracted_title": "",
        "status": "",
        "flags": [],
        "needs_review": False,
        "current_version_no": int(row.get("current_version") or 0),
        "source_version_id": int(row["version_id"]) if row.get("version_id") else None,
        "ppt_ref": str(row.get("ppt_path") or ""),
        "message": "",
    }
    ppt_ref = result["ppt_ref"]
    if not result["source_version_id"] or not ppt_ref:
        result["status"] = "no_source"
        result["message"] = "当前版本不存在、已删除或缺少原始 PPT"
        return result
    try:
        titles = extract_fn(ppt_ref)
    except InspectionFailure as exc:
        result["status"] = exc.status
        result["message"] = exc.message
        return result
    except (StorageConfigurationError, StorageUnavailableError) as exc:
        result["status"] = "storage_error"
        result["message"] = str(exc)[:500]
        return result
    except Exception as exc:  # keep one bad source from aborting the inventory
        result["status"] = "extract_error"
        result["message"] = f"{type(exc).__name__}: {exc}"[:500]
        return result
    if len(titles) != 1:
        result["status"] = "unexpected_slide_count" if titles else "no_title_or_unreadable"
        result["message"] = (
            f"源文件包含 {len(titles)} 页，不是单页素材" if titles
            else "未提取到标题（无标题或源文件不可读取）"
        )
        return result
    candidate = normalize_title(titles[0])
    result["extracted_title"] = candidate
    if not candidate:
        result["status"] = "no_title"
        result["message"] = "未提取到可见标题"
        return result
    if candidate == current_name:
        result["status"] = "same"
        result["message"] = "名称已经与提取标题一致"
        return result
    result["status"] = READY
    result["flags"] = title_flags(current_name, candidate)
    result["needs_review"] = bool(result["flags"])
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
        row["needs_review"] = bool(row["flags"])
        for flag in row["flags"]:
            flag_counts[flag] += 1
    status_counts = Counter(row["status"] for row in rows)
    ready = sum(1 for row in rows if row["status"] == READY and not row["needs_review"])
    review = sum(1 for row in rows if row["status"] == READY and row["needs_review"])
    return {
        "total": len(rows),
        "status_counts": dict(sorted(status_counts.items())),
        "flag_counts": dict(sorted(flag_counts.items())),
        "ready_to_rename": ready,
        "needs_review": review,
        "duplicate_current_name_groups": sum(1 for count in current_counts.values() if count > 1),
        "duplicate_candidate_groups": sum(1 for count in candidate_counts.values() if count > 1),
    }


def source_rows(
    db: sqlite3.Connection,
    *,
    limit: int | None = None,
    resource_ids: list[int] | None = None,
) -> list[dict[str, Any]]:
    params: list[Any] = []
    where = "r.deleted_at IS NULL"
    if resource_ids:
        where += f" AND r.id IN ({','.join('?' for _ in resource_ids)})"
        params.extend(resource_ids)
    sql = f"""
        SELECT r.id AS resource_id, r.name, r.current_version,
               v.id AS version_id, v.version_no, v.ppt_path
        FROM resources r
        LEFT JOIN resource_versions v
          ON v.resource_id = r.id AND v.version_no = r.current_version AND v.deleted_at IS NULL
        WHERE {where}
        ORDER BY r.id
    """
    if limit:
        sql += " LIMIT ?"
        params.append(limit)
    return [dict(row) for row in db.execute(sql, params).fetchall()]


def scan_resources(
    rows: list[dict[str, Any]],
    workers: int,
    progress_every: int = 20,
) -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        futures = {pool.submit(inspect_resource, row): row["resource_id"] for row in rows}
        for index, future in enumerate(as_completed(futures), start=1):
            results.append(future.result())
            if index % max(1, progress_every) == 0 or index == len(futures):
                print(f"[{index}/{len(futures)}] 已读取源文件", flush=True)
    results.sort(key=lambda item: item["resource_id"])
    return results


def write_report(report_dir: Path, rows: list[dict[str, Any]], summary: dict[str, Any]) -> tuple[Path, Path]:
    report_dir.mkdir(parents=True, exist_ok=True)
    report_json = report_dir / "report.json"
    report_csv = report_dir / "report.csv"
    report_json.write_text(json.dumps({
        "schema_version": 1,
        "generated_at": now_iso(),
        "summary": summary,
        "rows": rows,
    }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    with report_csv.open("w", encoding="utf-8-sig", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=CSV_FIELDS)
        writer.writeheader()
        for row in rows:
            values = {
                **{key: row.get(key) for key in CSV_FIELDS},
                "flags": ";".join(FLAG_LABELS.get(flag, flag) for flag in row.get("flags", [])),
                "needs_review": "是" if row.get("needs_review") else "",
            }
            writer.writerow({
                key: f"'{value}" if isinstance(value, str) and value.startswith(("=", "+", "-", "@", "\t", "\r")) else value
                for key, value in values.items()
            })
    lines = [
        f"扫描总数：{summary['total']}",
        f"可直接改名：{summary['ready_to_rename']}",
        f"待人工确认：{summary['needs_review']}",
        f"当前重名分组：{summary['duplicate_current_name_groups']}",
        f"提取标题重名分组：{summary['duplicate_candidate_groups']}",
        "",
        "状态分布：",
        *[f"  {key}: {value}" for key, value in summary["status_counts"].items()],
        "",
        "待确认原因：",
        *[f"  {FLAG_LABELS.get(key, key)}: {value}" for key, value in summary["flag_counts"].items()],
        "",
        f"报告：{report_csv}",
    ]
    (report_dir / "summary.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
    return report_json, report_csv


def applicable_rows(rows: list[dict[str, Any]], include_review: bool = False) -> list[dict[str, Any]]:
    return [
        row for row in rows
        if row.get("status") == READY and (include_review or not row.get("needs_review"))
        and normalize_title(str(row.get("extracted_title") or ""))
        and normalize_title(str(row.get("current_name") or ""))
    ]


def backup_database(db_path: Path, destination: Path) -> None:
    destination.parent.mkdir(parents=True, exist_ok=True)
    source = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    target = sqlite3.connect(str(destination))
    try:
        source.backup(target)
        check = target.execute("PRAGMA quick_check").fetchone()[0]
        if check != "ok":
            raise RuntimeError(f"备份完整性检查失败：{check}")
    finally:
        target.close()
        source.close()


def apply_report(rows: list[dict[str, Any]], db: sqlite3.Connection, actor_id: int) -> dict[str, Any]:
    applied: list[dict[str, Any]] = []
    skipped: list[dict[str, Any]] = []
    for row in rows:
        new_name = normalize_title(str(row["extracted_title"]))
        old_name = normalize_title(str(row["current_name"]))
        if not db.in_transaction:
            db.execute("BEGIN IMMEDIATE")
        current = db.execute(
            """SELECT r.name, r.current_version, r.deleted_at,
                      v.id AS version_id, v.ppt_path, v.deleted_at AS version_deleted_at
               FROM resources r
               LEFT JOIN resource_versions v
                 ON v.resource_id = r.id AND v.version_no = r.current_version
               WHERE r.id = ?""",
            (int(row["resource_id"]),),
        ).fetchone()
        reason = ""
        if current is None or current["deleted_at"]:
            reason = "素材已删除"
        elif normalize_title(str(current["name"])) != old_name:
            reason = "名称在预演后已变化"
        elif int(current["current_version"]) != int(row["current_version_no"]):
            reason = "当前版本在预演后已变化"
        elif current["version_id"] != row.get("source_version_id") or current["version_deleted_at"]:
            reason = "源版本在预演后已变化或删除"
        elif str(current["ppt_path"] or "") != str(row.get("ppt_ref") or ""):
            reason = "源文件引用在预演后已变化"
        if reason:
            db.rollback()
            skipped.append({"resource_id": row["resource_id"], "reason": reason})
            continue
        cursor = db.execute(
            """UPDATE resources
               SET name = ?, updated_by = ?, updated_at = ?
               WHERE id = ? AND name = ? AND current_version = ? AND deleted_at IS NULL""",
            (new_name, actor_id, now_iso(), int(row["resource_id"]), current["name"], current["current_version"]),
        )
        if cursor.rowcount != 1:
            db.rollback()
            skipped.append({"resource_id": row["resource_id"], "reason": "更新条件已变化"})
            continue
        db.commit()
        applied.append({
            "resource_id": int(row["resource_id"]),
            "old_name": old_name,
            "new_name": new_name,
            "version_no": int(row["current_version_no"]),
        })
    return {"applied": applied, "skipped": skipped}


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="只读取并生成报告（默认行为）")
    mode.add_argument("--apply", action="store_true", help="按已生成的报告修改素材名称（需显式确认）")
    parser.add_argument("--from-report", type=Path, help="要应用的 report.json 或其所在目录")
    parser.add_argument("--confirm-count", type=int, help="必须等于报告中的可应用条数")
    parser.add_argument("--include-review", action="store_true", help="连同待人工确认的候选一起应用")
    parser.add_argument("--actor-id", type=int, help="写入 updated_by 的操作人用户 ID")
    parser.add_argument("--report-dir", type=Path, help="报告输出目录（默认 data/reports/ 下新建）")
    parser.add_argument("--workers", type=int, default=4, help="并发读取/解析数（默认 4）")
    parser.add_argument("--limit", type=int, help="只扫描前 N 个素材（用于小范围预演）")
    parser.add_argument("--resource-id", type=int, action="append", help="只预演指定素材，可重复")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    if args.apply:
        if not args.from_report or args.confirm_count is None or not args.actor_id:
            print("--apply 必须同时提供 --from-report、--confirm-count、--actor-id", file=sys.stderr)
            return 2
        report_path = args.from_report / "report.json" if args.from_report.is_dir() else args.from_report
        report = json.loads(report_path.read_text(encoding="utf-8"))
        rows = report.get("rows") or []
        selected = applicable_rows(rows, include_review=args.include_review)
        if args.confirm_count < 1 or args.confirm_count != len(selected):
            print(f"确认数量不一致：报告中可应用 {len(selected)} 条，--confirm-count={args.confirm_count}", file=sys.stderr)
            return 2
        db = get_db()
        try:
            actor = db.execute("SELECT id, name, username FROM users WHERE id = ?", (args.actor_id,)).fetchone()
            if actor is None:
                print(f"操作人不存在：{args.actor_id}", file=sys.stderr)
                return 2
            stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
            backup = settings.db_path.parent / "backups" / f"before-resource-title-governance-{stamp}.db"
            backup_database(settings.db_path, backup)
            print(f"数据库已备份：{backup}")
            result = apply_report(selected, db, args.actor_id)
        finally:
            db.close()
        audit = {
            "applied_at": now_iso(),
            "actor_id": args.actor_id,
            "include_review": bool(args.include_review),
            "database_backup": str(backup),
            "source_report": str(report_path),
            **result,
        }
        audit_path = report_path.parent / f"applied-{stamp}.json"
        audit_path.write_text(json.dumps(audit, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"已应用 {len(result['applied'])} 条，跳过 {len(result['skipped'])} 条；审计记录：{audit_path}")
        return 0

    report_dir = args.report_dir or (
        settings.db_path.parent.parent / "reports" / f"resource-title-governance-{datetime.now().strftime('%Y%m%d-%H%M%S')}"
    )
    db = get_db()
    try:
        rows = source_rows(db, limit=args.limit, resource_ids=args.resource_id)
    finally:
        db.close()
    started = time.time()
    results = scan_resources(rows, args.workers)
    summary = finalize_results(results)
    report_json, report_csv = write_report(report_dir, results, summary)
    summary["elapsed_seconds"] = round(time.time() - started, 1)
    print("\n".join([
        f"预演完成（未修改数据库）：{summary['total']} 个素材",
        f"可直接改名 {summary['ready_to_rename']}；待人工确认 {summary['needs_review']}",
        f"状态：{summary['status_counts']}",
        f"报告：{report_json}",
        f"CSV：{report_csv}",
    ]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
