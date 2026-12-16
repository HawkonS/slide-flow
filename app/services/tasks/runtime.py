"""Services / tasks / runtime."""

from __future__ import annotations

from app.config import settings
import asyncio
import concurrent.futures
import threading


_task_cancel_flags: dict[int, threading.Event] = {}


_pending_task_futures: dict[int, asyncio.Future] = {}  # type: ignore[type-arg]


_split_semaphore = asyncio.Semaphore(settings.max_concurrent_splits)


SPLIT_TASK_TIMEOUT = settings.split_task_timeout


_heavy_executor = concurrent.futures.ThreadPoolExecutor(
    max_workers=2, thread_name_prefix="heavy-task"
)

# AI tagging prepares its preview image on a dedicated pool.  Its network
# waits run asynchronously and the queue loop limits task concurrency per
# process, so a slow model can no longer occupy the PPT/Feishu heavy workers.
_ai_tagging_executor = concurrent.futures.ThreadPoolExecutor(
    max_workers=max(1, settings.ai_tagging_concurrency),
    thread_name_prefix="ai-tagging",
)
