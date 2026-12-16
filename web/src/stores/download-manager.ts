import { create } from "zustand";
import { toast } from "sonner";
import {
  downloadFile,
  fetchDownloadTaskStatus,
  type DownloadTaskSnapshotPayload,
} from "@/lib/api";

/* ---------- Types ---------- */

export type DownloadTaskStatus = "pending" | "processing" | "completed" | "failed" | "cancelled";

export interface DownloadTask {
  taskId: number;
  showName: string;
  trackCode: string;
  showId?: number;
  format?: string;
  status: DownloadTaskStatus;
  progress: number;
  message: string;
  fileName?: string;
  fileSize?: number;
  error?: string;
  /** A transient status lookup problem must not be displayed as generation failure. */
  statusWarning?: string;
  watermarkRequested?: boolean;
  watermarkApplied?: boolean;
  /** Whether this browser transfer has started; it cannot prove the OS saved it. */
  fileState?: "idle" | "downloading" | "started" | "error";
  fileError?: string;
}

interface ProgressMessage {
  type: "download_progress";
  task_id: number;
  status: DownloadTaskStatus;
  progress: number;
  message?: string;
}

interface CompletedMessage {
  type: "download_completed";
  task_id: number;
  file_name: string;
  file_size: number;
  watermark_applied?: boolean;
  watermark_requested?: boolean;
}

interface FailedMessage {
  type: "download_failed";
  task_id: number;
  error: string;
}

interface PingMessage { type: "ping" }
interface EventCursorMessage { type: "event_cursor"; event_id: number }
type ServerMessage = ProgressMessage | CompletedMessage | FailedMessage | PingMessage | EventCursorMessage | { type: string; [key: string]: unknown };

export interface AddDownloadTaskOptions {
  showId?: number;
  format?: string;
  watermarkRequested?: boolean;
  task?: DownloadTaskSnapshotPayload;
}

interface DownloadManagerState {
  tasks: Map<number, DownloadTask>;
  wsConnected: boolean;
  connect: (userKey: string) => void;
  disconnect: (clearTasks?: boolean) => void;
  addTask: (taskId: number, showName: string, trackCode: string, options?: AddDownloadTaskOptions) => void;
  removeTask: (taskId: number) => void;
  /** Explicitly retry one file transfer. This never creates another export task. */
  downloadTaskFile: (taskId: number) => Promise<void>;
}

/* ---------- WebSocket connection state (kept outside Zustand to avoid re-renders) ---------- */

const RECONNECT_DELAYS_MS = [3_000, 6_000, 12_000, 24_000, 48_000];
const MAX_RECONNECT_ATTEMPTS = RECONNECT_DELAYS_MS.length;
const POLL_DELAY_MS = 2_500;
const POLL_MAX_DELAY_MS = 30_000;
const STATUS_LOOKUP_WARNING = "暂时无法核对生成进度，任务仍可能继续；请稍后在任务中心查看。";

interface WsRuntime {
  socket: WebSocket | null;
  reconnectAttempts: number;
  reconnectTimer: number | null;
  manuallyClosed: boolean;
  userKey: string;
  lastEventId: number | null;
  givenUp: boolean;
}

const wsRuntime: WsRuntime = {
  socket: null,
  reconnectAttempts: 0,
  reconnectTimer: null,
  manuallyClosed: false,
  userKey: "",
  lastEventId: null,
  givenUp: false,
};

const pollTimers = new Map<number, number>();
const pollFailures = new Map<number, number>();
let offlineByEvent = false;
const fileDownloads = new Map<number, Promise<void>>();
// Terminal/progress events for a just-created task can beat its HTTP response.
const earlySnapshots = new Map<number, Partial<DownloadTask>>();
const autoTriggeredTasks = new Set<number>();
const AUTO_TRIGGERED_MAX = 500;
const EARLY_SNAPSHOT_MAX = 100;

function clearPollTimers(): void {
  for (const timer of pollTimers.values()) window.clearTimeout(timer);
  pollTimers.clear();
}

function clearPollTimer(taskId: number): void {
  const timer = pollTimers.get(taskId);
  if (timer == null) return;
  window.clearTimeout(timer);
  pollTimers.delete(taskId);
}

function isActiveDownloadStatus(status: DownloadTaskStatus | undefined): boolean {
  return status === "pending" || status === "processing";
}

function isTerminalDownloadStatus(status: DownloadTaskStatus | undefined): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function isBrowserOffline(): boolean {
  if (offlineByEvent) return true;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  return typeof window !== "undefined" && window.navigator?.onLine === false;
}

/** 4xx responses other than timeout/rate-limit will not become healthy on their own. */
function isPermanentStatusError(error: unknown): boolean {
  const status = error && typeof error === "object" && "status" in error
    ? (error as { status?: unknown }).status
    : undefined;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/** Retry transient failures with capped backoff; the first retry stays at the normal cadence. */
function pollDelayForFailures(failures: number): number {
  return Math.min(POLL_MAX_DELAY_MS, POLL_DELAY_MS * 2 ** Math.max(0, failures));
}

function eventCursorStorageKey(userKey: string): string {
  return `slide-flow:task-event-cursor:${userKey}`;
}

function loadEventCursor(userKey: string): number | null {
  try {
    const raw = window.sessionStorage.getItem(eventCursorStorageKey(userKey));
    if (raw == null) return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

function saveEventCursor(userKey: string, eventId: number): void {
  if (!userKey) return;
  try {
    window.sessionStorage.setItem(eventCursorStorageKey(userKey), String(eventId));
  } catch {
    // Session storage may be unavailable in restricted browser contexts.
  }
}

function buildWsUrl(): string {
  const override = (import.meta.env?.VITE_WS_BACKEND as string | undefined) || "";
  let origin: string;
  if (override && import.meta.env?.DEV) {
    if (/^wss?:\/\//i.test(override)) {
      origin = override.replace(/\/$/, "");
    } else {
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      origin = `${protocol}//${override.replace(/\/$/, "")}`;
    }
  } else {
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    origin = `${protocol}//${window.location.host}`;
  }
  const base = `${origin}/ws/tasks`;
  const params = new URLSearchParams();
  if (wsRuntime.lastEventId != null) params.set("after", String(wsRuntime.lastEventId));
  const query = params.toString();
  return query ? `${base}?${query}` : base;
}

function maybeShrinkAutoTriggered(currentTaskIds: Iterable<number>) {
  if (autoTriggeredTasks.size <= AUTO_TRIGGERED_MAX) return;
  const alive = new Set(currentTaskIds);
  for (const id of autoTriggeredTasks) {
    if (!alive.has(id)) autoTriggeredTasks.delete(id);
  }
}

function rememberEarlySnapshot(taskId: number, patch: Partial<DownloadTask>): void {
  const previous = earlySnapshots.get(taskId);
  earlySnapshots.set(taskId, mergeServerPatch(previous ?? {}, patch));
  while (earlySnapshots.size > EARLY_SNAPSHOT_MAX) {
    const oldest = earlySnapshots.keys().next().value;
    if (oldest === undefined) break;
    earlySnapshots.delete(oldest);
  }
}

function statusRank(status: DownloadTaskStatus | undefined): number {
  if (isTerminalDownloadStatus(status)) return 3;
  if (status === "processing") return 2;
  return 1;
}

/** Server state never moves backwards, even if a poll and socket reply cross. */
function mergeServerPatch(existing: Partial<DownloadTask>, incoming: Partial<DownloadTask>): Partial<DownloadTask> {
  const merged = { ...existing, ...incoming };
  if (!existing.status) return merged;
  if (isTerminalDownloadStatus(existing.status)) {
    // A terminal task never changes state. A snapshot with the same terminal
    // state may still fill in details that an earlier event did not carry.
    return incoming.status === existing.status ? merged : { ...existing };
  }
  if (incoming.status && statusRank(incoming.status) < statusRank(existing.status)) {
    return { ...existing };
  }
  if (incoming.status === existing.status && incoming.progress != null && existing.progress != null
      && incoming.progress < existing.progress) {
    return { ...existing };
  }
  return merged;
}

function snapshotPatch(snapshot: DownloadTaskSnapshotPayload): Partial<DownloadTask> {
  const patch: Partial<DownloadTask> = {
    status: snapshot.status,
    progress: snapshot.progress ?? 0,
    message: snapshot.message ?? "",
  };
  if (snapshot.status === "completed") {
    patch.fileName = snapshot.file_name;
    patch.fileSize = snapshot.file_size;
    patch.watermarkApplied = snapshot.watermark_applied;
  }
  if (snapshot.status === "failed") patch.error = snapshot.error || "下载任务处理失败";
  return patch;
}

/* ---------- Store ---------- */

export const useDownloadManager = create<DownloadManagerState>((set, get) => {
  function startFileDownload(taskId: number): Promise<void> {
    const inFlight = fileDownloads.get(taskId);
    if (inFlight) return inFlight;
    const task = get().tasks.get(taskId);
    if (!task || task.status !== "completed") return Promise.resolve();
    const userKey = wsRuntime.userKey;
    const promise = (async () => {
      set((state) => {
        const current = state.tasks.get(taskId);
        if (!current) return {};
        const next = new Map(state.tasks);
        next.set(taskId, { ...current, fileState: "downloading", fileError: undefined });
        return { tasks: next };
      });
      try {
        await downloadFile(`/api/downloads/${taskId}/file`, task.fileName);
        if (wsRuntime.userKey === userKey) {
          set((state) => {
            const current = state.tasks.get(taskId);
            if (!current) return {};
            const next = new Map(state.tasks);
            next.set(taskId, { ...current, fileState: "started", fileError: undefined });
            return { tasks: next };
          });
        }
      } catch (err) {
        if (wsRuntime.userKey === userKey) {
          set((state) => {
            const current = state.tasks.get(taskId);
            if (!current) return {};
            const next = new Map(state.tasks);
            next.set(taskId, {
              ...current,
              fileState: "error",
              fileError: err instanceof Error ? err.message : "下载失败",
            });
            return { tasks: next };
          });
        }
        throw err;
      } finally {
        fileDownloads.delete(taskId);
      }
    })();
    fileDownloads.set(taskId, promise);
    return promise;
  }

  function notifyCompleted(taskId: number): void {
    if (autoTriggeredTasks.has(taskId)) return;
    autoTriggeredTasks.add(taskId);
    const task = get().tasks.get(taskId);
    if (!task) return;
    toast.success("文件已生成，正在发起浏览器下载", {
      description: task.showName ? `${task.showName} · ${task.fileName || "下载文件"}` : task.fileName,
      duration: 8000,
      action: {
        label: "再次下载文件",
        onClick: () => {
          void startFileDownload(taskId).catch((err) => {
            toast.error(err instanceof Error ? err.message : "下载失败");
          });
        },
      },
    });
    if (task.watermarkRequested === true && task.watermarkApplied === false) {
      toast.warning("下载已完成，但水印添加失败，文件不包含水印");
    }
    void startFileDownload(taskId).catch((err) => {
      if (wsRuntime.userKey && get().tasks.has(taskId)) {
        toast.error(err instanceof Error ? err.message : "下载失败，可在下载窗口中重试");
      }
    });
    maybeShrinkAutoTriggered(get().tasks.keys());
  }

  function removeEarly(taskId: number): void {
    earlySnapshots.delete(taskId);
  }

  function setTasks(mutator: (next: Map<number, DownloadTask>, state: DownloadTask[]) => void): void {
    set((state) => {
      const next = new Map(state.tasks);
      mutator(next, [...state.tasks.values()]);
      return { tasks: next };
    });
  }

  function applySnapshot(taskId: number, patch: Partial<DownloadTask>, clearWarning = false): void {
    const current = get().tasks.get(taskId);
    if (!current) {
      rememberEarlySnapshot(taskId, patch);
      return;
    }
    const merged = mergeServerPatch(current, patch);
    if (isActiveDownloadStatus(merged.status ?? current.status)) pollFailures.delete(taskId);
    const nextTask: DownloadTask = {
      ...current,
      ...merged,
      fileState: current.fileState,
      fileError: current.fileError,
      statusWarning: clearWarning ? undefined : current.statusWarning,
    };
    if (nextTask.status === current.status && nextTask.progress === current.progress
        && nextTask.message === current.message && nextTask.fileName === current.fileName
        && nextTask.error === current.error && nextTask.statusWarning === current.statusWarning) {
      return;
    }
    setTasks((next) => { next.set(taskId, nextTask); });
    if (isTerminalDownloadStatus(nextTask.status)) {
      clearPollTimer(taskId);
      pollFailures.delete(taskId);
      if (nextTask.status === "completed") notifyCompleted(taskId);
    } else {
      schedulePoll(taskId);
    }
  }

  function schedulePoll(taskId: number, delay = POLL_DELAY_MS): void {
    const current = get().tasks.get(taskId);
    if (!current || !isActiveDownloadStatus(current.status)) return;
    if (isBrowserOffline()) return;
    if (pollTimers.has(taskId)) return;
    const timer = window.setTimeout(() => {
      pollTimers.delete(taskId);
      void refreshTask(taskId);
    }, delay);
    pollTimers.set(taskId, timer);
  }

  function warnStatusLookup(taskId: number): void {
    setTasks((tasks) => {
      const current = tasks.get(taskId);
      if (!current || !isActiveDownloadStatus(current.status)) return;
      tasks.set(taskId, { ...current, statusWarning: STATUS_LOOKUP_WARNING });
    });
  }

  async function refreshTask(taskId: number): Promise<void> {
    const userKey = wsRuntime.userKey;
    const current = get().tasks.get(taskId);
    if (!current || !isActiveDownloadStatus(current.status)) return;
    let nextDelay: number | null = null;
    try {
      const snapshot = await fetchDownloadTaskStatus(taskId);
      if (wsRuntime.userKey !== userKey) return;
      const latest = get().tasks.get(taskId);
      if (!latest || !isActiveDownloadStatus(latest.status)) return;
      pollFailures.delete(taskId);
      applySnapshot(taskId, snapshotPatch(snapshot), true);
      // applySnapshot may skip scheduling when a poll result is unchanged.
      nextDelay = POLL_DELAY_MS;
    } catch (err) {
      if (wsRuntime.userKey !== userKey) return;
      // A status lookup can be missing during a rolling deployment, lose its
      // connection, or briefly reject access without the export itself failing.
      // Only an actual task event/snapshot may turn the task into a failure.
      const latest = get().tasks.get(taskId);
      if (!latest || !isActiveDownloadStatus(latest.status)) return;
      if (isPermanentStatusError(err)) {
        // 403/404/410 等说明状态接口无法再核对这个任务。停止轮询，但不要
        // 把它误报成生成失败；WebSocket 终态事件仍可正常更新。
        clearPollTimer(taskId);
        warnStatusLookup(taskId);
      } else {
        const failures = (pollFailures.get(taskId) ?? 0) + 1;
        pollFailures.set(taskId, failures);
        warnStatusLookup(taskId);
        nextDelay = pollDelayForFailures(failures);
      }
    } finally {
      // Never let an in-flight lookup restart polling after the browser went
      // offline, the task became terminal, or the account changed.
      if (nextDelay != null && wsRuntime.userKey === userKey && !isBrowserOffline()) {
        const latest = get().tasks.get(taskId);
        if (latest && isActiveDownloadStatus(latest.status)) schedulePoll(taskId, nextDelay);
      }
    }
  }

  function scheduleActivePolls(): void {
    for (const task of get().tasks.values()) {
      if (isActiveDownloadStatus(task.status)) schedulePoll(task.taskId);
    }
  }

  function handleMessage(raw: string) {
    let msg: ServerMessage;
    try {
      msg = JSON.parse(raw) as ServerMessage;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;

    const eventId = (msg as { event_id?: unknown }).event_id;
    if (typeof eventId === "number" && Number.isInteger(eventId) && eventId >= 0) {
      if (msg.type !== "event_cursor" && wsRuntime.lastEventId != null && eventId <= wsRuntime.lastEventId) return;
      wsRuntime.lastEventId = Math.max(wsRuntime.lastEventId ?? 0, eventId);
      saveEventCursor(wsRuntime.userKey, wsRuntime.lastEventId);
    }

    switch (msg.type) {
      case "event_cursor":
        break;
      case "ping": {
        const sock = wsRuntime.socket;
        if (sock && sock.readyState === WebSocket.OPEN) {
          try { sock.send(JSON.stringify({ type: "pong" })); } catch { /* ignore */ }
        }
        break;
      }
      case "pong":
        break;
      case "download_progress": {
        const m = msg as ProgressMessage;
        applySnapshot(m.task_id, { status: m.status, progress: m.progress ?? 0, message: m.message ?? "" }, true);
        break;
      }
      case "download_completed": {
        const m = msg as CompletedMessage;
        applySnapshot(m.task_id, {
          status: "completed",
          progress: 100,
          message: "",
          fileName: m.file_name,
          fileSize: m.file_size,
          watermarkApplied: m.watermark_applied,
          ...(typeof m.watermark_requested === "boolean" ? { watermarkRequested: m.watermark_requested } : {}),
        }, true);
        break;
      }
      case "download_failed": {
        const m = msg as FailedMessage;
        const known = get().tasks.has(m.task_id);
        applySnapshot(m.task_id, { status: "failed", error: m.error || "服务端处理出错，请稍后重试" }, true);
        if (known) {
          const task = get().tasks.get(m.task_id);
          toast.error(`下载失败${task?.showName ? `：${task.showName}` : ""}`, {
            description: m.error || "服务端处理出错，请稍后重试",
          });
        }
        break;
      }
      default:
        break;
    }
  }

  function scheduleReconnect() {
    if (wsRuntime.manuallyClosed || wsRuntime.givenUp) return;
    if (wsRuntime.reconnectTimer != null) return;
    if (wsRuntime.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      wsRuntime.givenUp = true;
      return;
    }
    const delay = RECONNECT_DELAYS_MS[wsRuntime.reconnectAttempts] ?? RECONNECT_DELAYS_MS[RECONNECT_DELAYS_MS.length - 1];
    wsRuntime.reconnectAttempts += 1;
    wsRuntime.reconnectTimer = window.setTimeout(() => {
      wsRuntime.reconnectTimer = null;
      openSocket();
    }, delay);
  }

  function openSocket() {
    if (wsRuntime.givenUp) return;
    if (wsRuntime.socket) {
      const rs = wsRuntime.socket.readyState;
      if (rs === WebSocket.OPEN || rs === WebSocket.CONNECTING) return;
    }
    let socket: WebSocket;
    try {
      socket = new WebSocket(buildWsUrl());
    } catch {
      scheduleReconnect();
      return;
    }
    wsRuntime.socket = socket;
    const userKey = wsRuntime.userKey;
    const isCurrent = () => wsRuntime.socket === socket && !wsRuntime.manuallyClosed && wsRuntime.userKey === userKey;

    socket.onopen = () => {
      if (!isCurrent()) return;
      wsRuntime.reconnectAttempts = 0;
      wsRuntime.givenUp = false;
      set({ wsConnected: true });
      scheduleActivePolls();
      for (const task of get().tasks.values()) {
        if (isActiveDownloadStatus(task.status)) void refreshTask(task.taskId);
      }
    };
    socket.onmessage = (event) => {
      if (isCurrent() && typeof event.data === "string") handleMessage(event.data);
    };
    socket.onclose = () => {
      if (!isCurrent()) return;
      wsRuntime.socket = null;
      set({ wsConnected: false });
      scheduleReconnect();
    };
    socket.onerror = () => {
      if (!isCurrent()) return;
      try { socket.close(); } catch { /* ignore */ }
    };
  }

  // Browsers pause timers and network requests while offline. Stop waiting on
  // the old timer, then resume active tasks once connectivity returns instead of
  // leaving an in-flight request's finally handler in charge of retries.
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("offline", () => {
      offlineByEvent = true;
      clearPollTimers();
    });
    window.addEventListener("online", () => {
      offlineByEvent = false;
      scheduleActivePolls();
    });
  }

  return {
    tasks: new Map<number, DownloadTask>(),
    wsConnected: false,

    connect: (userKey: string) => {
      if (wsRuntime.userKey !== userKey) {
        get().disconnect();
        clearPollTimers();
        pollFailures.clear();
        earlySnapshots.clear();
        autoTriggeredTasks.clear();
        set({ tasks: new Map() });
        wsRuntime.lastEventId = loadEventCursor(userKey);
      }
      wsRuntime.manuallyClosed = false;
      wsRuntime.userKey = userKey;
      wsRuntime.givenUp = false;
      if (wsRuntime.reconnectTimer != null) {
        window.clearTimeout(wsRuntime.reconnectTimer);
        wsRuntime.reconnectTimer = null;
      }
      const existing = wsRuntime.socket;
      if (existing && (existing.readyState === WebSocket.OPEN || existing.readyState === WebSocket.CONNECTING)) {
        scheduleActivePolls();
        return;
      }
      wsRuntime.reconnectAttempts = 0;
      openSocket();
    },

    disconnect: (clearTasks = true) => {
      wsRuntime.manuallyClosed = true;
      wsRuntime.givenUp = false;
      wsRuntime.reconnectAttempts = 0;
      clearPollTimers();
      pollFailures.clear();
      if (wsRuntime.reconnectTimer != null) {
        window.clearTimeout(wsRuntime.reconnectTimer);
        wsRuntime.reconnectTimer = null;
      }
      const sock = wsRuntime.socket;
      wsRuntime.socket = null;
      if (sock) {
        try { sock.close(); } catch { /* ignore */ }
      }
      if (clearTasks) {
        earlySnapshots.clear();
        autoTriggeredTasks.clear();
        set({ wsConnected: false, tasks: new Map() });
      } else {
        set({ wsConnected: false });
      }
    },

    addTask: (taskId, showName, trackCode, options = {}) => {
      const existing = get().tasks.get(taskId);
      if (existing) return;
      const early = earlySnapshots.get(taskId);
      removeEarly(taskId);
      const initial: DownloadTask = {
        taskId,
        showName,
        trackCode,
        showId: options.showId,
        format: options.format,
        watermarkRequested: options.watermarkRequested,
        status: "pending",
        progress: 0,
        message: "已提交，等待处理…",
        fileState: "idle",
      };
      let next = { ...initial, ...mergeServerPatch(initial, early ?? {}) };
      if (options.task) next = { ...next, ...mergeServerPatch(next, snapshotPatch(options.task)) };
      setTasks((tasks) => { tasks.set(taskId, next); });
      if (next.status === "completed") notifyCompleted(taskId);
      else if (isActiveDownloadStatus(next.status)) schedulePoll(taskId);
    },

    removeTask: (taskId) => {
      clearPollTimer(taskId);
      pollFailures.delete(taskId);
      autoTriggeredTasks.delete(taskId);
      removeEarly(taskId);
      setTasks((tasks) => { tasks.delete(taskId); });
    },

    downloadTaskFile: (taskId) => startFileDownload(taskId),
  };
});
