"""Application startup/shutdown lifecycle."""

from __future__ import annotations

import asyncio
import concurrent.futures
from contextlib import asynccontextmanager

from app.config import settings
from app.db import init_db
from app.services.ai_tagging import ai_tagging_queue_loop
from app.services.backup import backup_loop
from app.services.downloads.cleanup import _download_cleanup_loop
from app.services.files import _init_allowed_file_dirs
from app.services.model_connections import close_model_clients
from app.services.resource_deletion import archive_cleanup_loop
from app.services.resource_import.sessions import _cleanup_expired_resource_imports, _resource_import_cleanup_loop
from app.services.resource_import.render_tasks import cleanup_terminal_render_task_objects, render_task_cleanup_loop
from app.services.tasks.retention import task_archive_loop
from app.services.tasks.feishu_sync import directory_sync_schedule_loop
from app.services.tasks.runtime import _ai_tagging_executor, _heavy_executor
from app.services.resource_title_governance import recover_interrupted_title_governance_runs, shutdown_title_governance


@asynccontextmanager
async def lifespan(app):
    loop = asyncio.get_running_loop()
    loop.set_default_executor(
        concurrent.futures.ThreadPoolExecutor(
            max_workers=settings.thread_pool_size,
            thread_name_prefix="fastapi-worker",
        )
    )
    init_db()
    recover_interrupted_title_governance_runs()
    _cleanup_expired_resource_imports()
    cleanup_terminal_render_task_objects()
    _init_allowed_file_dirs()
    cleanup_tasks = [
        asyncio.create_task(archive_cleanup_loop(), name="resource-archive-cleanup"),
        asyncio.create_task(_download_cleanup_loop(), name="download-cleanup"),
        asyncio.create_task(_resource_import_cleanup_loop(), name="resource-import-cleanup"),
        asyncio.create_task(render_task_cleanup_loop(), name="render-task-object-cleanup"),
        asyncio.create_task(backup_loop(), name="database-backup"),
        asyncio.create_task(task_archive_loop(), name="task-archive"),
        asyncio.create_task(directory_sync_schedule_loop(), name="directory-sync-schedule"),
        asyncio.create_task(ai_tagging_queue_loop(), name="ai-tagging-queue"),
    ]
    try:
        yield
    finally:
        for task in cleanup_tasks:
            task.cancel()
        await asyncio.gather(*cleanup_tasks, return_exceptions=True)
        await close_model_clients()
        _heavy_executor.shutdown(wait=False, cancel_futures=False)
        _ai_tagging_executor.shutdown(wait=False, cancel_futures=False)
        shutdown_title_governance()
