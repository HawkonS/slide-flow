"""Personal, authenticated year-in-review report."""

from __future__ import annotations

from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, Response

from app.core.permissions import require_user
from app.routers.dependencies import db_read_dep
from app.services.year_in_review import build_year_in_review


router = APIRouter()


@router.get("/me/year-in-review/{year}")
def my_year_in_review(
    year: int,
    response: Response,
    user=Depends(require_user),
    db=Depends(db_read_dep),
) -> dict:
    """Return only the signed-in user's report from existing records."""
    if year < 2000 or year > 2100:
        raise HTTPException(400, "回顾年份无效")
    if year > datetime.now().year:
        raise HTTPException(400, "回顾年份不能晚于今年")
    response.headers["Cache-Control"] = "private, no-store"
    return build_year_in_review(
        db,
        user_id=int(user["id"]),
        user_name=str(user["name"] or user["username"] or ""),
        year=year,
    )
