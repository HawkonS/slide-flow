"""Read-only personal year-in-review aggregates and copy.

The report deliberately describes only records that still exist.  It does not
reconstruct missing history or add analytics writes of its own.
"""

from __future__ import annotations

from collections import Counter
from datetime import date, datetime, timedelta
import hashlib
import json
import logging
import sqlite3
from typing import Any, Callable


logger = logging.getLogger(__name__)


LATEST_SHOWS_CTE = """
WITH ranked_shows AS (
    SELECT
        s.*,
        CASE
            WHEN COALESCE(s.series_id, '') = '' THEN 'show:' || s.id
            ELSE 'series:' || s.series_id
        END AS series_key,
        ROW_NUMBER() OVER (
            PARTITION BY CASE
                WHEN COALESCE(s.series_id, '') = '' THEN 'show:' || s.id
                ELSE 'series:' || s.series_id
            END
            ORDER BY s.version_no DESC, s.id DESC
        ) AS series_rank
    FROM shows s
    WHERE s.created_at <= :asof
),
latest_shows AS (
    SELECT * FROM ranked_shows WHERE series_rank = 1
)
"""

MY_PAGES_CTE = """
my_pages AS (
    SELECT r.id, r.name, r.subject
    FROM resources r
    WHERE r.deleted_at IS NULL
      AND EXISTS (
          SELECT 1
          FROM resource_versions v
          WHERE v.resource_id = r.id
            AND v.version_no = 1
            AND v.created_by = :uid
            AND v.deleted_at IS NULL
            AND v.created_at <= :asof
      )
)
"""

WEEKDAY_LABELS = ("周一", "周二", "周三", "周四", "周五", "周六", "周日")

FORMAT_LABELS = {
    "pdf": "PDF",
    "pptx_images": "PPT（纯图）",
    "pptx_pages": "逐页 PPT",
    "pptx": "PPT",
    "zip": "ZIP（逐个 PPT）",
}

WORD_POOLS: dict[str, tuple[str, ...]] = {
    "echo": ("回响", "共鸣", "余音", "回声"),
    "pages": ("种子", "起笔", "长卷", "留痕"),
    "shows": ("成篇", "编排", "搭台", "串联"),
    "exports": ("远行", "出发", "启程", "抵达"),
    "presence": ("在场", "常在", "有迹", "如常"),
    "new": ("新页", "初见", "留白", "待续"),
}


def _stable_index(user_id: int, year: int, salt: str, size: int) -> int:
    if size <= 0:
        return 0
    digest = hashlib.sha256(f"{user_id}:{year}:{salt}".encode("utf-8")).digest()
    return int.from_bytes(digest[:8], "big") % size


def _parse_local(value: Any) -> datetime | None:
    if not value:
        return None
    raw = str(value).strip().replace("Z", "")
    try:
        return datetime.fromisoformat(raw[:19])
    except ValueError:
        return None


def _date_only(value: Any) -> date | None:
    parsed = _parse_local(value)
    return parsed.date() if parsed else None


def _iso(value: Any) -> str | None:
    parsed = _date_only(value)
    return parsed.isoformat() if parsed else None


def _window(since: str | None, to: str, mode: str = "history") -> dict[str, Any]:
    return {"from": since, "to": to, "mode": mode}


def _year_window(year: int, as_of: datetime) -> tuple[str, str, str]:
    start = datetime(year, 1, 1)
    end_exclusive = min(datetime(year + 1, 1, 1), as_of + timedelta(seconds=1))
    period_end = min(date(year, 12, 31), as_of.date())
    return (
        start.strftime("%Y-%m-%dT%H:%M:%S"),
        end_exclusive.strftime("%Y-%m-%dT%H:%M:%S"),
        period_end.isoformat(),
    )


def _metric(
    key: str,
    label: str,
    value: int | None,
    unit: str,
    definition: str,
    source: str,
    *,
    as_of_date: str,
    since: str | None,
    range_start: str | None = None,
    range_end: str | None = None,
    mode: str = "history",
    status: str | None = None,
) -> dict[str, Any]:
    state = status or ("ok" if value is not None else "unavailable")
    return {
        "key": key,
        "label": label,
        "value": value,
        "unit": unit,
        "definition": definition,
        "source": source,
        "status": state,
        "window": _window(range_start or since, range_end or as_of_date, mode),
    }


def _list_metric(
    key: str,
    label: str,
    items: list[dict[str, Any]],
    definition: str,
    source: str,
    *,
    as_of_date: str,
    since: str | None,
    range_start: str | None = None,
    range_end: str | None = None,
    mode: str = "history",
    tied_count: int | None = None,
    status: str = "ok",
) -> dict[str, Any]:
    result: dict[str, Any] = {
        "key": key,
        "label": label,
        "items": items if status == "ok" else [],
        "definition": definition,
        "source": source,
        "status": status,
        "window": _window(range_start or since, range_end or as_of_date, mode),
    }
    if tied_count is not None:
        result["tied_count"] = tied_count
    return result


def _first_ts(db: sqlite3.Connection, sql: str, params: tuple[Any, ...]) -> str | None:
    row = db.execute(sql, params).fetchone()
    value = row[0] if row else None
    return str(value) if value else None


def _format_label(download_type: str, with_fonts: bool, embed_fonts: bool = False) -> str | None:
    if download_type == "pptx" and with_fonts:
        return "PPT + 字体包"
    if download_type == "pptx" and embed_fonts:
        return "PPT（内嵌字体）"
    if download_type == "zip" and with_fonts:
        return "ZIP（PPT + 字体包）"
    return FORMAT_LABELS.get(download_type)


def _json_object(raw: Any) -> dict[str, Any]:
    try:
        value = json.loads(raw or "{}")
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _band_label(band: int) -> str:
    start = band * 2
    return f"{start:02d}:00–{start + 1:02d}:59"


def _month_label(month: str) -> str:
    try:
        year, month_no = month.split("-", 1)
        return f"{int(year)}年{int(month_no)}月"
    except (TypeError, ValueError):
        return month


def _top_ties(
    items: list[dict[str, Any]],
    *,
    limit: int,
    key_name: str = "label",
) -> tuple[list[dict[str, Any]], int]:
    if not items:
        return [], 0
    maximum = items[0]["count"]
    tied = [item for item in items if item["count"] == maximum]
    trimmed = []
    for item in tied[:limit]:
        trimmed.append({key_name: item.get(key_name, item.get("label")), "count": item["count"]})
    return trimmed, len(tied)


def _account_and_milestones(
    db: sqlite3.Connection,
    *,
    user_id: int,
    created_at: Any,
    as_of: datetime,
    as_of_ts: str,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    as_of_date = as_of.date()
    created = _date_only(created_at) or as_of_date
    days = max(1, (as_of_date - created).days + 1)

    first_page = _first_ts(
        db,
        """SELECT MIN(v.created_at) FROM resource_versions v
           JOIN resources r ON r.id = v.resource_id
           WHERE v.created_by = ? AND v.deleted_at IS NULL AND r.deleted_at IS NULL
             AND v.created_at <= ?""",
        (user_id, as_of_ts),
    )
    first_show = _first_ts(
        db,
        "SELECT MIN(created_at) FROM shows WHERE owner_id = ? AND created_at <= ?",
        (user_id, as_of_ts),
    )
    first_export = _first_ts(
        db,
        """SELECT MIN(completed_at) FROM tasks
           WHERE owner_id = ? AND task_type = 'download' AND status = 'completed'
             AND completed_at IS NOT NULL AND completed_at <= ?""",
        (user_id, as_of_ts),
    )
    first_login = _first_ts(
        db,
        "SELECT MIN(occurred_at) FROM user_login_events WHERE user_id = ? AND occurred_at <= ?",
        (user_id, as_of_ts),
    )

    milestones: list[dict[str, Any]] = []
    for key, label, value, definition in (
        (
            "first_page",
            "第一次留下页面",
            first_page,
            "现有记录里，你最早保存素材版本的日期。",
        ),
        (
            "first_show",
            "第一次搭出放映",
            first_show,
            "现有记录里，最早由你负责的放映系列的创建日期。",
        ),
        (
            "first_export",
            "第一次完成导出",
            first_export,
            "现有记录里，最早一条由你完成且未被清理的导出任务日期。",
        ),
    ):
        when = _date_only(value)
        if when:
            milestones.append(
                {"key": key, "label": label, "date": when.isoformat(), "definition": definition}
            )

    milestones.sort(key=lambda item: (item["date"], item["key"]))

    milestone_dates = [item["date"] for item in milestones]
    login_date = _iso(first_login)
    if login_date:
        milestone_dates.append(login_date)
    first_record_on = min(milestone_dates) if milestone_dates else None

    account = {
        "created_on": created.isoformat(),
        "days": days,
        "first_record_on": first_record_on,
        "definition": "相识天数按账号创建日期到打开页面的当日计算；不代表首次登录。",
    }
    return account, milestones


def _memory(db: sqlite3.Connection, as_of_ts: str) -> list[dict[str, Any]]:
    def earliest(sql: str) -> str | None:
        row = db.execute(sql, (as_of_ts,)).fetchone()
        return _iso(row[0]) if row and row[0] else None

    material = earliest(
        """SELECT MIN(v.created_at)
           FROM resource_versions v
           JOIN resources r ON r.id = v.resource_id
           WHERE v.deleted_at IS NULL AND r.deleted_at IS NULL AND v.created_at <= ?"""
    )
    shows = earliest("SELECT MIN(created_at) FROM shows WHERE created_at <= ?")
    exports = earliest(
        """SELECT MIN(completed_at) FROM tasks
           WHERE task_type = 'download' AND status = 'completed'
             AND completed_at IS NOT NULL AND completed_at <= ?"""
    )
    logins = earliest(
        "SELECT MIN(occurred_at) FROM user_login_events WHERE occurred_at <= ?"
    )
    return [
        {
            "key": "material",
            "label": "素材与版本",
            "since": material,
            "mode": "history",
            "definition": "目前保留的素材版本里，最早一条创建记录。",
        },
        {
            "key": "shows",
            "label": "放映与版本",
            "since": shows,
            "mode": "history",
            "definition": "当前库里最早一条放映记录；已删除的放映无法回看。",
        },
        {
            "key": "exports",
            "label": "导出完成",
            "since": exports,
            "mode": "history",
            "definition": "当前留存的已完成导出任务里，最早完成的那一次。",
        },
        {
            "key": "logins",
            "label": "登录足迹",
            "since": logins,
            "mode": "history",
            "definition": "成功登录事件里最早的一条；更早的登录没有被逐次记录。",
        },
        {
            "key": "adoption",
            "label": "放映采用",
            "since": None,
            "mode": "snapshot",
            "definition": "采用关系只保留此刻，没有历史流水可回看。",
        },
    ]


def _coverage_since(memory: list[dict[str, Any]], key: str) -> str | None:
    for item in memory:
        if item["key"] == key and item["mode"] == "history":
            return item["since"]
    return None


def _creation(
    db: sqlite3.Connection,
    *,
    user_id: int,
    as_of_date: str,
    period_start: str,
    period_end_exclusive: str,
    period_end: str,
    memory: list[dict[str, Any]],
) -> dict[str, Any]:
    base = (
        "FROM resource_versions v JOIN resources r ON r.id = v.resource_id "
        "WHERE v.created_by = ? AND v.deleted_at IS NULL AND r.deleted_at IS NULL "
        "AND v.created_at >= ? AND v.created_at < ?"
    )
    pages = int(
        db.execute(
            """SELECT COUNT(*)
               FROM resource_versions v
               JOIN resources r ON r.id = v.resource_id
               WHERE v.created_by = ? AND v.version_no = 1
                 AND v.deleted_at IS NULL AND r.deleted_at IS NULL
                 AND v.created_at >= ? AND v.created_at < ?""",
            (user_id, period_start, period_end_exclusive),
        ).fetchone()[0]
    )
    versions = int(db.execute(f"SELECT COUNT(*) {base}", (user_id, period_start, period_end_exclusive)).fetchone()[0])
    iterations = int(
        db.execute(
            f"SELECT COUNT(*) {base} AND v.version_no > 1",
            (user_id, period_start, period_end_exclusive),
        ).fetchone()[0]
    )
    show_series = int(
        db.execute(
            """SELECT COUNT(DISTINCT CASE
                    WHEN COALESCE(series_id, '') = '' THEN 'show:' || id
                    ELSE 'series:' || series_id
                END)
               FROM shows WHERE owner_id = ? AND created_at >= ? AND created_at < ?""",
            (user_id, period_start, period_end_exclusive),
        ).fetchone()[0]
    )
    subject_rows = db.execute(
        """SELECT TRIM(r.subject) AS label, COUNT(*) AS count
           FROM resource_versions v
           JOIN resources r ON r.id = v.resource_id
           WHERE v.created_by = ? AND v.version_no = 1
             AND v.deleted_at IS NULL AND r.deleted_at IS NULL
             AND v.created_at >= ? AND v.created_at < ?
             AND TRIM(r.subject) <> ''
           GROUP BY TRIM(r.subject)
           ORDER BY count DESC, label COLLATE NOCASE ASC""",
        (user_id, period_start, period_end_exclusive),
    ).fetchall()
    subject_items = [
        {"label": str(row["label"]), "count": int(row["count"])} for row in subject_rows
    ]
    top_subjects, tied_subjects = _top_ties(subject_items, limit=4)

    material_since = _coverage_since(memory, "material")
    shows_since = _coverage_since(memory, "shows")
    return {
        "pages": _metric(
            "pages",
            "还在库里的页",
            pages,
            "页",
            "你在本年度创建首版、目前仍留在素材库里的页面；一页只算一次。",
            "素材首版记录",
            as_of_date=as_of_date,
            since=material_since,
            range_start=period_start[:10],
            range_end=period_end,
        ),
        "versions": _metric(
            "versions",
            "保存过的页面版本",
            versions,
            "个",
            "由你保存、仍挂在在库素材下的版本记录；同一页的多个版本分别计数。",
            "素材版本记录",
            as_of_date=as_of_date,
            since=material_since,
            range_start=period_start[:10],
            range_end=period_end,
        ),
        "iterations": _metric(
            "iterations",
            "后续迭代",
            iterations,
            "个",
            "保存过的页面版本中，版本号大于 1 的记录。",
            "素材版本记录",
            as_of_date=as_of_date,
            since=material_since,
            range_start=period_start[:10],
            range_end=period_end,
        ),
        "shows": _metric(
            "shows",
            "你负责的放映系列",
            show_series,
            "个",
            "你在本年度创建、目前仍在的放映系列；同一系列的多个版本只算一个，没有系列标识的老放映按各自记录计。",
            "放映创建记录与负责人",
            as_of_date=as_of_date,
            since=shows_since,
            range_start=period_start[:10],
            range_end=period_end,
        ),
        "top_subjects": _list_metric(
            "top_subjects",
            "最常出现的主题",
            top_subjects,
            "你在本年度创建首版的在库页面里，已填写主题中页数最多的那一组；只展示并列最多的主题。",
            "素材的主题字段",
            as_of_date=as_of_date,
            since=material_since,
            range_start=period_start[:10],
            range_end=period_end,
            tied_count=tied_subjects,
        ),
    }


def _echo(
    db: sqlite3.Connection,
    *,
    user_id: int,
    as_of_ts: str,
    as_of_date: str,
    memory: list[dict[str, Any]],
) -> dict[str, Any]:
    params = {"uid": user_id, "asof": as_of_ts}
    adoption_condition = """
        EXISTS (
            SELECT 1
            FROM show_resources sr
            JOIN my_pages p ON p.id = sr.resource_id
            WHERE sr.show_id = l.id AND sr.is_hidden = 0
        )
    """
    adopted = int(
        db.execute(
            f"{LATEST_SHOWS_CTE}, {MY_PAGES_CTE} "
            f"SELECT COUNT(*) FROM latest_shows l WHERE {adoption_condition}",
            params,
        ).fetchone()[0]
    )
    adopted_by_others = int(
        db.execute(
            f"{LATEST_SHOWS_CTE}, {MY_PAGES_CTE} "
            f"SELECT COUNT(*) FROM latest_shows l "
            f"WHERE l.owner_id <> :uid AND {adoption_condition}",
            params,
        ).fetchone()[0]
    )
    co_creators = int(
        db.execute(
            f"""{LATEST_SHOWS_CTE}
                SELECT COUNT(DISTINCT v.created_by)
                FROM latest_shows l
                JOIN show_resources sr ON sr.show_id = l.id AND sr.is_hidden = 0
                JOIN resource_versions v
                  ON v.resource_id = sr.resource_id
                 AND v.version_no = 1
                 AND v.deleted_at IS NULL
                JOIN resources r ON r.id = sr.resource_id AND r.deleted_at IS NULL
                WHERE l.owner_id = :uid
                  AND v.created_by IS NOT NULL
                  AND v.created_by <> :uid""",
            params,
        ).fetchone()[0]
    )
    page_rows = db.execute(
        f"""{LATEST_SHOWS_CTE}, {MY_PAGES_CTE}
            SELECT p.id, p.name, COUNT(*) AS count
            FROM my_pages p
            JOIN show_resources sr ON sr.resource_id = p.id AND sr.is_hidden = 0
            JOIN latest_shows l ON l.id = sr.show_id
            GROUP BY p.id, p.name
            ORDER BY count DESC, p.name COLLATE NOCASE ASC""",
        params,
    ).fetchall()
    ranked_pages = [
        {"name": str(row["name"] or "未命名页面"), "count": int(row["count"])}
        for row in page_rows
    ]
    top_pages: list[dict[str, Any]] = []
    tied_pages = 0
    if ranked_pages:
        maximum = ranked_pages[0]["count"]
        tied = [item for item in ranked_pages if item["count"] == maximum]
        top_pages = tied[:5]
        tied_pages = len(tied)

    return {
        "adopted_series": _metric(
            "adopted_series",
            "正在用你页面的放映系列",
            adopted,
            "个",
            "最新版放映中仍展示着你创建首版的页面；同一系列只算一次，隐藏页不算。",
            "当前放映的页面关系与最新版",
            as_of_date=as_of_date,
            since=None,
            mode="snapshot",
        ),
        "adopted_by_others": _metric(
            "adopted_by_others",
            "来自别人的放映",
            adopted_by_others,
            "个",
            "上述仍在采用你页面的放映系列中，负责人不是你的系列数。",
            "当前放映关系与负责人",
            as_of_date=as_of_date,
            since=None,
            mode="snapshot",
        ),
        "other_creators": _metric(
            "other_creators",
            "你放映里的其他创作者",
            co_creators,
            "位",
            "你负责的放映系列最新版中，页面首版作者不是你的其他创作者人数；隐藏页不算。",
            "当前放映页面关系与页面首版作者",
            as_of_date=as_of_date,
            since=None,
            mode="snapshot",
        ),
        "top_pages": _list_metric(
            "top_pages",
            "被最多放映采用的页",
            top_pages,
            "当前被最多放映系列采用的一页；并列最多时一起列出，旧版本和隐藏页不重复算。",
            "当前放映采用关系",
            as_of_date=as_of_date,
            since=None,
            mode="snapshot",
            tied_count=tied_pages,
        ),
    }


def _exports(
    db: sqlite3.Connection,
    *,
    user_id: int,
    as_of_date: str,
    period_start: str,
    period_end_exclusive: str,
    period_end: str,
    memory: list[dict[str, Any]],
) -> dict[str, Any]:
    rows = db.execute(
        """SELECT params FROM tasks
           WHERE owner_id = ? AND task_type = 'download' AND status = 'completed'
             AND completed_at IS NOT NULL AND completed_at >= ? AND completed_at < ?""",
        (user_id, period_start, period_end_exclusive),
    ).fetchall()
    show_ids: set[int] = set()
    format_counts: Counter[str] = Counter()
    for row in rows:
        params = _json_object(row["params"])
        try:
            show_id = int(params.get("show_id"))
        except (TypeError, ValueError):
            show_id = 0
        if show_id > 0:
            show_ids.add(show_id)
        label = _format_label(
            str(params.get("download_type") or ""),
            bool(params.get("with_fonts")),
            bool(params.get("embed_fonts")),
        )
        if label:
            format_counts[label] += 1
    formats = [
        {"label": label, "count": count}
        for label, count in sorted(format_counts.items(), key=lambda item: (-item[1], item[0]))
    ]
    export_since = _coverage_since(memory, "exports")
    return {
        "completed": _metric(
            "completed",
            "完成导出",
            len(rows),
            "次",
            "由你发起并已完成的导出任务数；失败或取消不算，每次完成分别计数。",
            "已完成导出任务",
            as_of_date=as_of_date,
            since=export_since,
            range_start=period_start[:10],
            range_end=period_end,
        ),
        "distinct_shows": _metric(
            "distinct_shows",
            "导出过的不同放映",
            len(show_ids),
            "个",
            "上述已完成导出任务中，记录里出现过的不同放映 ID 数；同一放映多次导出只算一个。",
            "已完成导出任务的参数",
            as_of_date=as_of_date,
            since=export_since,
            range_start=period_start[:10],
            range_end=period_end,
        ),
        "formats": _list_metric(
            "formats",
            "导出格式",
            formats,
            "已完成导出任务里出现过的格式及次数；同一任务只计一种格式。",
            "已完成导出任务的格式参数",
            as_of_date=as_of_date,
            since=export_since,
            range_start=period_start[:10],
            range_end=period_end,
        ),
    }


def _presence(
    db: sqlite3.Connection,
    *,
    user_id: int,
    as_of_date: str,
    period_start: str,
    period_end_exclusive: str,
    period_end: str,
    memory: list[dict[str, Any]],
) -> dict[str, Any]:
    params = {"uid": user_id, "start": period_start, "end": period_end_exclusive}
    rows = db.execute(
        """
        SELECT substr(v.created_at, 1, 10) AS day, substr(v.created_at, 12, 2) AS hour
        FROM resource_versions v
        JOIN resources r ON r.id = v.resource_id
        WHERE v.created_by = :uid AND v.deleted_at IS NULL AND r.deleted_at IS NULL
          AND v.created_at >= :start AND v.created_at < :end
        UNION ALL
        SELECT substr(s.created_at, 1, 10), substr(s.created_at, 12, 2)
        FROM shows s
        WHERE s.owner_id = :uid AND s.created_at >= :start AND s.created_at < :end
        UNION ALL
        SELECT substr(t.completed_at, 1, 10), substr(t.completed_at, 12, 2)
        FROM tasks t
        WHERE t.owner_id = :uid AND t.task_type = 'download' AND t.status = 'completed'
          AND t.completed_at IS NOT NULL AND t.completed_at >= :start AND t.completed_at < :end
        UNION ALL
        SELECT substr(l.occurred_at, 1, 10), substr(l.occurred_at, 12, 2)
        FROM user_login_events l
        WHERE l.user_id = :uid AND l.occurred_at >= :start AND l.occurred_at < :end
        """,
        params,
    ).fetchall()

    days: set[str] = set()
    hour_counts: Counter[int] = Counter()
    band_counts: Counter[int] = Counter()
    seen_hours: set[tuple[str, int]] = set()
    seen_bands: set[tuple[str, int]] = set()
    for row in rows:
        day = _iso(row["day"])
        hour_value = str(row["hour"] or "")
        if day is None or not hour_value.isdigit():
            continue
        hour = int(hour_value)
        if hour < 0 or hour > 23:
            continue
        days.add(day)
        if (day, hour) not in seen_hours:
            seen_hours.add((day, hour))
            hour_counts[hour] += 1
        band = hour // 2
        if (day, band) not in seen_bands:
            seen_bands.add((day, band))
            band_counts[band] += 1

    ordered_days = sorted(days)
    months = Counter(day[:7] for day in ordered_days)
    weekday_counts = Counter(date.fromisoformat(day).weekday() for day in ordered_days)
    weekend_days = sum(weekday_counts[index] for index in (5, 6))
    active_days = len(ordered_days)
    login_count = int(
        db.execute(
            """SELECT COUNT(*) FROM user_login_events
               WHERE user_id = ? AND occurred_at >= ? AND occurred_at < ?""",
            (user_id, period_start, period_end_exclusive),
        ).fetchone()[0]
    )
    first_day = ordered_days[0] if ordered_days else None
    last_day = ordered_days[-1] if ordered_days else None

    month_items = [
        {"month": month, "label": _month_label(month), "count": count}
        for month, count in sorted(months.items(), key=lambda item: (-item[1], item[0]))
    ]
    peak_months: list[dict[str, Any]] = []
    tied_months = 0
    if month_items:
        maximum = month_items[0]["count"]
        tied = [item for item in month_items if item["count"] == maximum]
        peak_months = [
            {"label": item["label"], "month": item["month"], "count": item["count"]}
            for item in tied
        ]
        tied_months = len(tied)

    band_items = [
        {"band": band, "label": _band_label(band), "count": band_counts.get(band, 0)}
        for band in range(12)
    ]
    top_bands: list[dict[str, Any]] = []
    tied_bands = 0
    if band_counts:
        maximum = max(band_counts.values())
        bands = [item for item in band_items if item["count"] == maximum and item["count"] > 0]
        top_bands = [
            {"band": item["band"], "label": item["label"], "count": item["count"]}
            for item in bands
        ]
        tied_bands = len(bands)

    weekday_items = [
        {"weekday": weekday, "label": WEEKDAY_LABELS[weekday], "count": weekday_counts[weekday]}
        for weekday in range(7)
    ]
    peak_weekdays: list[dict[str, Any]] = []
    if weekday_counts:
        maximum = max(weekday_counts.values())
        peak_weekdays = [
            weekday_items[weekday]
            for weekday in range(7)
            if weekday_counts[weekday] == maximum
        ]

    since = first_day
    time_source = "登录事件、素材版本、放映创建与已完成导出的时间戳"
    return {
        "active_days": _metric(
            "active_days",
            "有记录的活跃日",
            active_days,
            "天",
            "登录、创建素材版本、搭出放映或完成导出中，至少有一条记录的日期；按本地日期去重，不表示在线时长。",
            time_source,
            as_of_date=as_of_date,
            since=since,
            range_start=period_start[:10],
            range_end=period_end,
        ),
        "active_months": _metric(
            "active_months",
            "留下记录的月份",
            len(months),
            "个",
            "有记录的活跃日落在多少个不同的自然月里。",
            time_source,
            as_of_date=as_of_date,
            since=since,
            range_start=period_start[:10],
            range_end=period_end,
        ),
        "login_count": _metric(
            "login_count",
            "成功登录记录",
            login_count,
            "次",
            "成功登录事件总数；多次登录分别计数，只从开始记录登录事件之后才有。",
            "成功登录事件",
            as_of_date=as_of_date,
            since=_coverage_since(memory, "logins"),
            range_start=period_start[:10],
            range_end=period_end,
        ),
        "first_day": first_day,
        "last_day": last_day,
        "peak_months": _list_metric(
            "peak_months",
            "记录最多的月份",
            peak_months,
            "有记录的活跃天数最多的自然月；并列时一起列出。",
            time_source,
            as_of_date=as_of_date,
            since=since,
            range_start=period_start[:10],
            range_end=period_end,
            tied_count=tied_months,
        ),
        "weekday_days": weekday_items,
        "weekend": {
            "days": weekend_days,
            "total_days": active_days,
            "percent": round(100 * weekend_days / active_days, 1) if active_days else None,
        },
        "peak_weekdays": peak_weekdays,
        "hours": [{"hour": hour, "count": hour_counts.get(hour, 0)} for hour in range(24)],
        "top_bands": _list_metric(
            "top_bands",
            "最常出现的时段",
            top_bands,
            "把一天分成两小时一格；在同一格内有记录的日期只算一次，再取日期数最多的时段，并列时一起列出。",
            time_source,
            as_of_date=as_of_date,
            since=since,
            range_start=period_start[:10],
            range_end=period_end,
            tied_count=tied_bands,
        ),
    }


def _value(section: dict[str, Any] | None, key: str) -> int | None:
    if not section:
        return None
    metric = section.get(key)
    if not metric or metric.get("status") != "ok":
        return None
    value = metric.get("value")
    return int(value) if isinstance(value, (int, float)) else None


def _items(section: dict[str, Any] | None, key: str) -> list[dict[str, Any]]:
    if not section:
        return []
    listing = section.get(key)
    if not listing or listing.get("status") != "ok":
        return []
    items = listing.get("items")
    return items if isinstance(items, list) else []


def _join_cn(values: list[str]) -> str:
    if len(values) <= 1:
        return "".join(values)
    if len(values) == 2:
        return f"{values[0]} 和 {values[1]}"
    return "、".join(values)


def _word_category(
    creation: dict[str, Any] | None,
    echo: dict[str, Any] | None,
    exports: dict[str, Any] | None,
    presence: dict[str, Any] | None,
) -> str:
    if _value(echo, "adopted_series"):
        return "echo"
    if _value(creation, "pages"):
        return "pages"
    if _value(creation, "shows"):
        return "shows"
    if _value(exports, "completed"):
        return "exports"
    if _value(presence, "active_days"):
        return "presence"
    return "new"


def _sentence_candidates(
    category: str,
    *,
    creation: dict[str, Any] | None,
    echo: dict[str, Any] | None,
    exports: dict[str, Any] | None,
    presence: dict[str, Any] | None,
) -> list[str]:
    pages = _value(creation, "pages")
    versions = _value(creation, "versions")
    iterations = _value(creation, "iterations")
    shows = _value(creation, "shows")
    adopted = _value(echo, "adopted_series")
    adopted_by_others = _value(echo, "adopted_by_others")
    other_creators = _value(echo, "other_creators")
    completed = _value(exports, "completed")
    exported_shows = _value(exports, "distinct_shows")
    active_days = _value(presence, "active_days")
    login_count = _value(presence, "login_count")

    subjects = _items(creation, "top_subjects")
    top_subject = subjects[0] if subjects else None
    top_pages = _items(echo, "top_pages")
    top_page = top_pages[0] if top_pages else None
    top_formats = _items(exports, "formats")
    time_bands = _items(presence, "top_bands")
    time_labels = [str(item["label"]) for item in time_bands if item.get("label")]
    weekend = (presence or {}).get("weekend") or {}

    result: list[str] = []

    def add(value: str | None) -> None:
        if value and value not in result:
            result.append(value)

    if category == "echo" and adopted:
        if pages is not None:
            first = f"这一年，你创建并留下 {pages} 页；此刻，你的页面出现在 {adopted} 个放映系列里。"
            if adopted_by_others is not None:
                first += (
                    f"其中 {adopted_by_others} 个由别人负责。"
                    if adopted_by_others
                    else "它们都由你负责的放映在用。"
                )
            add(first)
        else:
            add(f"此刻，有 {adopted} 个放映系列正用着你带来的页面。")
        if top_page:
            add(
                f"被最多放映采用的是《{top_page['name']}》，"
                f"此刻有 {top_page['count']} 个放映系列在用它。"
            )
        else:
            add("被用到的页面，此刻还在放映里继续出现。")
        if time_labels:
            add(
                f"有记录的时刻，最常落在{_join_cn(time_labels)}；"
                f"你带来的页面，此刻还在 {adopted} 个放映系列里。"
            )
        else:
            add(f"页面离开你的手之后，还在 {adopted} 个放映系列里继续出现。")
        if other_creators:
            add(f"此刻，你负责的放映里，还出现了 {other_creators} 位其他创作者的页面。")

    elif category == "pages" and pages is not None:
        first = f"你带来了 {pages} 页，仍然留在库里。"
        if versions is not None:
            first += f"你为它们保存过 {versions} 个页面版本。"
        if iterations:
            first += f"其中 {iterations} 个，是回头又写了一遍。"
        elif versions is not None:
            first += "它们都还是最初那一次落笔。"
        add(first)
        if top_subject:
            add(
                f"你带来的 {pages} 页里，最常出现的主题是"
                f"「{top_subject['label']}」，一共 {top_subject['count']} 页。"
            )
        else:
            add(f"主题栏还空着，{pages} 页已经在库里。")
        if time_labels:
            add(
                f"有记录的时刻，最常落在{_join_cn(time_labels)}；"
                f"{pages} 页就是这样一页页留下来的。"
            )
        else:
            add(f"{pages} 页先放在这里，故事还没有翻到下一页。")
        if shows:
            add(f"你还搭出了 {shows} 个放映系列。")

    elif category == "shows" and shows is not None:
        add(f"你搭出了 {shows} 个放映系列，把散着的页面排成了先后。")
        if other_creators:
            add(
                f"你的放映里，出现了 {other_creators} 位其他创作者带来的页面；"
                "它们在你的排列里有了新的顺序。"
            )
        else:
            add(f"在这些放映里，每一页的次序都有你的安排。")
        if time_labels:
            add(
                f"有记录的时刻，最常落在{_join_cn(time_labels)}；"
                "那些页面，也在你的排列里有了先后。"
            )
        else:
            add("把页面排成一场放映，本身就是一种表达。")
        add("一个放映系列，就是一次完整的讲述。")

    elif category == "exports" and completed is not None:
        first = f"你完成了 {completed} 次导出。"
        if exported_shows:
            first += f"它们覆盖了 {exported_shows} 个不同的放映。"
        add(first)
        if top_formats:
            first_count = int(top_formats[0]["count"])
            top_labels = [str(item["label"]) for item in top_formats if item["count"] == first_count]
            if len(top_labels) > 1:
                add(
                    f"你最常带走的格式是{_join_cn(top_labels)}，"
                    f"各 {first_count} 次。"
                )
            else:
                add(f"你最常带走的格式是{top_labels[0]}，共 {first_count} 次。")
        else:
            add("每一次导出，都把整理好的内容变成了一份可以带走的文件。")
        if time_labels:
            add(f"有记录的时刻，最常落在{_join_cn(time_labels)}。")
        else:
            add("每一次导出，都把整理好的内容变成了一份可以带走的文件。")
        add("带走，是把这一页交给下一页。")

    elif category == "presence" and active_days is not None:
        add(f"有 {active_days} 天，你在这里留下了记录。")
        if login_count:
            add(f"其中，{login_count} 次成功登录留下了清楚的一笔。")
        else:
            add("不是每一次出现都要留下作品；你来过，这条记录就成立。")
        if time_labels:
            add(f"有记录的时刻，最常落在{_join_cn(time_labels)}。")
        else:
            add("不是每一次出现都要留下作品；你来过，这条记录就成立。")
        if weekend.get("days"):
            add(
                f"有记录的 {active_days} 天里，{weekend['days']} 天落在周末。"
            )
        add("有些年份的关键词，不是完成了什么，而是还在。")

    else:
        add("这一年的记录，还只写到开头。")
        add("先把今天留在这里，往后的页面再慢慢写。")
        add("下一次回到这里，这一页会多出新的数字。")

    # Never let an unavailable optional fact leave the final card with no copy.
    for fallback in (
        "你的年度词，来自这一页上留下的真实记录。",
        "换一种说法，这些数字仍是同一段经历。",
        "故事还在继续，下一页也会被记下来。",
    ):
        add(fallback)
        if len(result) >= 3:
            break
    return result


def _copy(
    *,
    user_id: int,
    year: int,
    creation: dict[str, Any] | None,
    echo: dict[str, Any] | None,
    exports: dict[str, Any] | None,
    presence: dict[str, Any] | None,
) -> dict[str, Any]:
    category = _word_category(creation, echo, exports, presence)
    pool = WORD_POOLS[category]
    word = pool[_stable_index(user_id, year, "word", len(pool))]
    sentences = _sentence_candidates(
        category,
        creation=creation,
        echo=echo,
        exports=exports,
        presence=presence,
    )
    offset = _stable_index(user_id, year, "sentence-order", len(sentences))
    rotated = sentences[offset:] + sentences[:offset]
    return {"word": word, "category": category, "sentences": rotated}


def build_year_in_review(
    db: sqlite3.Connection,
    *,
    user_id: int,
    user_name: str,
    year: int,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Build one user's report from current records.

    A failing aggregate only loses its chapter; the rest of the report remains
    readable and never turns missing evidence into a zero.
    """

    moment = (now or datetime.now()).replace(microsecond=0)
    as_of_ts = moment.strftime("%Y-%m-%dT%H:%M:%S")
    as_of_limit = (moment + timedelta(seconds=1)).strftime("%Y-%m-%dT%H:%M:%S")
    as_of_date = moment.date().isoformat()
    period_start, period_end_exclusive, period_end = _year_window(year, moment)
    user_row = db.execute("SELECT created_at FROM users WHERE id = ?", (user_id,)).fetchone()
    if user_row is None:
        raise LookupError("user not found")

    account, milestones = _account_and_milestones(
        db,
        user_id=user_id,
        created_at=user_row["created_at"],
        as_of=moment,
        as_of_ts=as_of_limit,
    )
    try:
        memory = _memory(db, as_of_limit)
    except sqlite3.DatabaseError:
        logger.exception("year-in-review memory coverage query failed")
        memory = []

    def section(name: str, build: Callable[[], dict[str, Any]]) -> dict[str, Any] | None:
        try:
            return build()
        except sqlite3.DatabaseError:
            logger.exception("year-in-review section %s failed", name)
            return None

    creation = section(
        "creation",
        lambda: _creation(
            db,
            user_id=user_id,
            as_of_date=as_of_date,
            period_start=period_start,
            period_end_exclusive=period_end_exclusive,
            period_end=period_end,
            memory=memory,
        ),
    )
    echo = section(
        "echo",
        lambda: _echo(
            db,
            user_id=user_id,
            as_of_ts=as_of_limit,
            as_of_date=as_of_date,
            memory=memory,
        ),
    )
    exports = section(
        "exports",
        lambda: _exports(
            db,
            user_id=user_id,
            as_of_date=as_of_date,
            period_start=period_start,
            period_end_exclusive=period_end_exclusive,
            period_end=period_end,
            memory=memory,
        ),
    )
    presence = section(
        "presence",
        lambda: _presence(
            db,
            user_id=user_id,
            as_of_date=as_of_date,
            period_start=period_start,
            period_end_exclusive=period_end_exclusive,
            period_end=period_end,
            memory=memory,
        ),
    )
    copy = _copy(
        user_id=user_id,
        year=year,
        creation=creation,
        echo=echo,
        exports=exports,
        presence=presence,
    )
    return {
        "edition": year,
        "as_of": as_of_ts,
        "as_of_date": as_of_date,
        "user": {"name": user_name},
        "account": account,
        "memory": memory,
        "milestones": milestones,
        "creation": creation,
        "echo": echo,
        "exports": exports,
        "presence": presence,
        "copy": copy,
    }
