"""Preview and apply extracted titles for manageable single-page resources."""

from __future__ import annotations

import sqlite3

from fastapi import APIRouter, Depends, HTTPException

from app.core.permissions import require_user
from app.routers.dependencies import db_dep
from app.schemas.resources import TitleGovernanceApplyPayload, TitleGovernanceBulkDecisionPayload, TitleGovernanceDecisionPayload
from app.services.resource_title_governance import (
    apply_title_governance_items,
    confirm_unflagged_title_governance_items,
    create_title_governance_run,
    decide_title_governance_items_bulk,
    decide_title_governance_item,
    latest_title_governance_run,
    reconcile_latest_title_governance_title_versions,
    refresh_title_governance_runs,
    schedule_title_governance_run,
    serialize_title_governance_run,
)

router = APIRouter()


@router.get("/api/resource-governance/title-runs/latest")
def get_latest_title_governance_run(
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_dep),
):
    refresh_title_governance_runs(db)
    if reconcile_latest_title_governance_title_versions(db, int(user["id"])):
        db.commit()
    return {"run": latest_title_governance_run(db, int(user["id"]))}


@router.post("/api/resource-governance/title-runs", status_code=202)
def start_title_governance_run(
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_dep),
):
    if not db.in_transaction:
        db.execute("BEGIN IMMEDIATE")
    try:
        run_id, _ = create_title_governance_run(db, int(user["id"]))
        db.commit()
    except Exception:
        db.rollback()
        raise
    run = serialize_title_governance_run(db, run_id, int(user["id"]))
    if run and run["status"] == "queued":
        schedule_title_governance_run(run_id)
    return {"run": run}


@router.get("/api/resource-governance/title-runs/{run_id}")
def get_title_governance_run(
    run_id: int,
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_dep),
):
    refresh_title_governance_runs(db)
    if reconcile_latest_title_governance_title_versions(db, int(user["id"])):
        db.commit()
    run = serialize_title_governance_run(db, run_id, int(user["id"]))
    if run is None:
        raise HTTPException(404, "名称提取记录不存在")
    return {"run": run}


@router.post("/api/resource-governance/title-runs/{run_id}/apply")
def apply_title_governance_run(
    run_id: int,
    payload: TitleGovernanceApplyPayload,
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_dep),
):
    if not db.in_transaction:
        db.execute("BEGIN IMMEDIATE")
    try:
        result = apply_title_governance_items(db, run_id, user, payload.resource_ids)
        db.commit()
    except Exception:
        db.rollback()
        raise
    return result


@router.post("/api/resource-governance/title-runs/{run_id}/confirm-unflagged")
def confirm_unflagged_title_governance_run(
    run_id: int,
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_dep),
):
    if not db.in_transaction:
        db.execute("BEGIN IMMEDIATE")
    try:
        run = confirm_unflagged_title_governance_items(db, run_id, user)
        db.commit()
    except Exception:
        db.rollback()
        raise
    return {"run": run}


@router.post("/api/resource-governance/title-runs/{run_id}/items/bulk")
def bulk_decide_title_governance_items(
    run_id: int,
    payload: TitleGovernanceBulkDecisionPayload,
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_dep),
):
    if not db.in_transaction:
        db.execute("BEGIN IMMEDIATE")
    try:
        run = decide_title_governance_items_bulk(
            db,
            run_id,
            user,
            payload.action,
            [item.model_dump() for item in payload.items],
        )
        db.commit()
    except Exception:
        db.rollback()
        raise
    return {"run": run}


@router.patch("/api/resource-governance/title-runs/{run_id}/items/{resource_id}")
def decide_title_governance_item_api(
    run_id: int,
    resource_id: int,
    payload: TitleGovernanceDecisionPayload,
    user: sqlite3.Row = Depends(require_user),
    db: sqlite3.Connection = Depends(db_dep),
):
    if not db.in_transaction:
        db.execute("BEGIN IMMEDIATE")
    try:
        run = decide_title_governance_item(db, run_id, user, resource_id, payload.action, payload.name)
        db.commit()
    except Exception:
        db.rollback()
        raise
    return {"run": run}
