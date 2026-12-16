import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { create } from 'zustand';

const source = await readFile(new URL('../src/stores/download-manager.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source.replaceAll('import.meta.env', '({})'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function harness() {
  const sockets = [], downloads = [], statusCalls = [], notices = [], timers = new Map(), storage = new Map();
  const listeners = new Map();
  let online = true;
  let nextTimer = 0;
  let statusResolver = async () => ({ status: 'pending', progress: 0, message: '' });
  let downloadImpl = async () => {};
  class FakeSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    readyState = FakeSocket.CONNECTING;
    constructor(url) { this.url = url; sockets.push(this); }
    open() { this.readyState = FakeSocket.OPEN; this.onopen?.(); }
    message(payload) { this.onmessage?.({ data: JSON.stringify(payload) }); }
    close() { this.readyState = FakeSocket.CLOSED; }
    finishClose() { this.close(); this.onclose?.(); }
    send() {}
  }
  const exports = {};
  vm.runInNewContext(js, {
    exports, console, URLSearchParams, WebSocket: FakeSocket,
    window: {
      location: { host: 'slides.example', protocol: 'https:' },
      sessionStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
      setTimeout: (callback, delay) => {
        const id = ++nextTimer;
        timers.set(id, { callback, delay });
        return id;
      },
      clearTimeout: id => timers.delete(id),
      addEventListener: (type, callback) => {
        const entries = listeners.get(type) ?? [];
        entries.push(callback);
        listeners.set(type, entries);
      },
      removeEventListener: (type, callback) => {
        const entries = listeners.get(type) ?? [];
        listeners.set(type, entries.filter(entry => entry !== callback));
      },
    },
    navigator: { get onLine() { return online; } },
    require: name => {
      if (name === 'zustand') return { create };
      if (name === 'sonner') return { toast: Object.fromEntries(['success', 'error', 'warning'].map(
        type => [type, (message, options) => notices.push({ type, message, options })],
      )) };
      if (name === '@/lib/api') return {
        downloadFile: async (...args) => {
          downloads.push(args);
          return downloadImpl(...args);
        },
        fetchDownloadTaskStatus: async taskId => {
          statusCalls.push(taskId);
          return statusResolver(taskId);
        },
      };
      throw new Error(`Unexpected dependency: ${name}`);
    },
  });
  return {
    store: exports.useDownloadManager, sockets, downloads, statusCalls, notices, timers, storage,
    setStatusResolver: resolver => { statusResolver = resolver; },
    setDownloadImpl: impl => { downloadImpl = impl; },
    setOnline: value => {
      online = value;
      for (const callback of listeners.get(value ? 'online' : 'offline') ?? []) callback();
    },
  };
}

const tick = async (count = 6) => {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
};

function timersAt(harness, delay) {
  return [...harness.timers].filter(([, timer]) => timer.delay === delay);
}

async function runTimersAt(harness, delay) {
  for (const [id, timer] of timersAt(harness, delay)) {
    harness.timers.delete(id);
    timer.callback();
  }
  await tick();
}

const completed = (task_id, extra = {}) => ({
  type: 'download_completed', task_id, file_name: 'slides.pptx', file_size: 100, ...extra,
});

test('account switch clears old tasks and ignores late socket callbacks', async () => {
  const h = harness();
  const { store, sockets, downloads } = h;
  store.getState().connect('alice:1:session-a');
  const old = sockets[0]; old.open();
  store.getState().addTask(1, 'Alice deck', 'a');
  store.getState().connect('bob:1:session-b');
  const current = sockets[1]; current.open();
  assert.equal(store.getState().tasks.size, 0);
  store.getState().addTask(2, 'Bob deck', 'b');
  old.message(completed(1));
  old.finishClose();
  old.open();
  await tick();
  assert.equal(downloads.length, 0);
  assert.equal(timersAt(h, 3000).length, 0);
  assert.equal(store.getState().wsConnected, true);
  assert.equal(store.getState().tasks.size, 1);
  current.message(completed(2));
  await tick();
  assert.equal(downloads.length, 1);
  assert.equal(store.getState().tasks.get(2).status, 'completed');
});

test('temporary disconnection keeps tasks and cursor; logout clears tasks', async () => {
  const h = harness();
  const { store, sockets, downloads, timers } = h;
  store.getState().connect('alice:1:session-a');
  sockets[0].open();
  store.getState().addTask(1, 'Deck', 'a');
  sockets[0].message({ type: 'event_cursor', event_id: 7 });
  store.getState().disconnect(false);
  store.getState().connect('alice:1:session-a');
  sockets[1].open();
  sockets[0].finishClose();
  assert.match(sockets[1].url, /after=7$/);
  assert.equal(store.getState().tasks.size, 1);
  sockets[1].message(completed(1, { event_id: 8 }));
  sockets[1].message(completed(1, { event_id: 8 }));
  await tick();
  assert.equal(downloads.length, 1);
  store.getState().disconnect();
  sockets[1].message(completed(2, { event_id: 9 }));
  sockets[1].finishClose();
  await tick();
  assert.equal(store.getState().tasks.size, 0);
  assert.equal(store.getState().wsConnected, false);
  assert.equal(timers.size, 0);
  assert.equal(downloads.length, 1);
});

test('new login of the same account gets its own cursor and task state', async () => {
  const h = harness();
  const { store, sockets, notices, downloads } = h;
  store.getState().connect('alice:1:session-a');
  sockets[0].open();
  store.getState().addTask(1, 'Deck', 'a');
  sockets[0].message(completed(1, { event_id: 5 }));
  await tick();
  const oldAction = notices.find(notice => notice.type === 'success').options.action;
  store.getState().connect('alice:1:session-b');
  sockets[1].open();
  assert.equal(store.getState().tasks.size, 0);
  assert.equal(new URL(sockets[1].url).search, '');
  oldAction.onClick();
  await tick();
  assert.equal(downloads.length, 1);
});

test('malformed events are ignored and clean exports do not warn about watermarks', () => {
  const { store, sockets, notices } = harness();
  store.getState().connect('alice:1:session-a');
  sockets[0].open();
  store.getState().addTask(1, 'Deck', 'a', { watermarkRequested: false });
  store.getState().addTask(2, 'Deck', 'b', { watermarkRequested: true });
  sockets[0].message(null);
  sockets[0].message(17);
  sockets[0].onmessage({ data: '{' });
  sockets[0].message(completed(1, { watermark_applied: false, watermark_requested: false }));
  assert.equal(notices.filter(notice => notice.type === 'warning').length, 0);
  sockets[0].message(completed(2, { watermark_applied: false, watermark_requested: true }));
  assert.equal(notices.filter(notice => notice.type === 'warning').length, 1);
});

test('network reconnect resumes the event cursor without losing pending tasks', async () => {
  const h = harness();
  const { store, sockets } = h;
  store.getState().connect('alice:1:session-a');
  sockets[0].open();
  store.getState().addTask(1, 'Deck', 'a');
  sockets[0].message({ type: 'event_cursor', event_id: 11 });
  sockets[0].finishClose();
  const reconnect = timersAt(h, 3000);
  assert.equal(reconnect.length, 1);
  const [timerId, timer] = reconnect[0];
  h.timers.delete(timerId); timer.callback();
  sockets[1].open();
  await tick();
  assert.match(sockets[1].url, /after=11$/);
  assert.equal(store.getState().tasks.get(1).status, 'pending');
  sockets[0].finishClose();
  assert.equal(timersAt(h, 3000).length, 0);
  assert.equal(store.getState().wsConnected, true);
});

test('a completion that arrives before its create response is applied once', async () => {
  const h = harness();
  const { store, sockets, downloads } = h;
  store.getState().connect('alice:1:session-a');
  sockets[0].open();
  sockets[0].message(completed(9, { file_name: 'early.pptx' }));
  await tick();
  assert.equal(downloads.length, 0, 'an unknown task must not auto-download before this tab owns it');
  store.getState().addTask(9, 'Deck', 'a', { showId: 1, format: 'pptx' });
  await tick();
  sockets[0].message(completed(9, { file_name: 'early.pptx' }));
  await tick();
  assert.equal(store.getState().tasks.get(9).status, 'completed');
  assert.equal(store.getState().tasks.get(9).fileName, 'early.pptx');
  assert.equal(downloads.length, 1);
});

test('a missed socket completion is recovered by polling and cannot download twice', async () => {
  const h = harness();
  const { store, sockets, downloads } = h;
  store.getState().connect('alice:1:session-a');
  sockets[0].open();
  store.getState().addTask(3, 'Deck', 'a');
  h.setStatusResolver(async () => ({
    status: 'completed', progress: 100, message: '', file_name: 'polled.pdf', file_size: 20,
    watermark_applied: false,
  }));
  await runTimersAt(h, 2500);
  await tick();
  assert.equal(h.statusCalls.length, 1);
  assert.equal(store.getState().tasks.get(3).status, 'completed');
  assert.equal(downloads.length, 1);
  sockets[0].message(completed(3, { file_name: 'polled.pdf' }));
  await tick();
  assert.equal(downloads.length, 1);
});

test('late progress cannot downgrade a terminal snapshot', async () => {
  const h = harness();
  const { store, sockets, downloads } = h;
  store.getState().connect('alice:1:session-a');
  sockets[0].open();
  store.getState().addTask(4, 'Deck', 'a');
  h.setStatusResolver(async () => ({ status: 'completed', progress: 100, message: '', file_name: 'a.pdf' }));
  await runTimersAt(h, 2500);
  sockets[0].message({ type: 'download_progress', task_id: 4, status: 'processing', progress: 50, message: 'late' });
  await tick();
  assert.equal(store.getState().tasks.get(4).status, 'completed');
  assert.equal(downloads.length, 1);
});

test('a transient status lookup warns, backs off, and recovers without inventing a failure', async () => {
  const h = harness();
  const { store, sockets, downloads } = h;
  store.getState().connect('alice:1:session-a');
  sockets[0].open();
  store.getState().addTask(8, 'Deck', 'a');
  h.setStatusResolver(async () => { throw new TypeError('Failed to fetch'); });
  await runTimersAt(h, 2500);
  assert.equal(h.statusCalls.length, 1);
  assert.equal(store.getState().tasks.get(8).status, 'pending');
  assert.match(store.getState().tasks.get(8).statusWarning, /无法核对生成进度/);
  assert.equal(downloads.length, 0);
  assert.equal(timersAt(h, 2500).length, 0, 'a failed lookup must not keep the 2.5s cadence');
  assert.equal(timersAt(h, 5000).length, 1, 'the next lookup is backed off');

  await runTimersAt(h, 5000);
  assert.equal(h.statusCalls.length, 2);
  assert.equal(store.getState().tasks.get(8).status, 'pending');
  assert.equal(timersAt(h, 10000).length, 1, 'repeated transient failures keep backing off');

  h.setStatusResolver(async () => ({ status: 'completed', progress: 100, message: '', file_name: 'finished.pdf' }));
  await runTimersAt(h, 10000);
  assert.equal(store.getState().tasks.get(8).status, 'completed');
  assert.equal(store.getState().tasks.get(8).statusWarning, undefined);
  assert.equal(downloads.length, 1);
  assert.equal(h.timers.size, 0);
});

test('a 404 status lookup stops polling without turning the task into a failure', async () => {
  const h = harness();
  const { store, sockets, downloads } = h;
  store.getState().connect('alice:1:session-a');
  sockets[0].open();
  store.getState().addTask(9, 'Deck', 'a');
  h.setStatusResolver(async () => { throw Object.assign(new Error('Not Found'), { status: 404 }); });
  await runTimersAt(h, 2500);
  assert.equal(h.statusCalls.length, 1);
  assert.equal(store.getState().tasks.get(9).status, 'pending');
  assert.match(store.getState().tasks.get(9).statusWarning, /无法核对生成进度/);
  assert.equal(h.timers.size, 0, 'a permanent lookup error must stop the poll loop');
  assert.equal(downloads.length, 0);

  // A real terminal socket event can still complete a task whose status route
  // is unavailable, without restarting status polling.
  sockets[0].message(completed(9, { file_name: 'finished.pdf' }));
  await tick();
  assert.equal(store.getState().tasks.get(9).status, 'completed');
  assert.equal(store.getState().tasks.get(9).statusWarning, undefined);
  assert.equal(downloads.length, 1);
  assert.equal(h.timers.size, 0);
});

test('pending and processing cancellations are applied and stop polling', async () => {
  const h = harness();
  const { store, sockets, downloads, notices } = h;
  store.getState().connect('alice:1:session-a');
  sockets[0].open();

  // Pending cancellation only observable through the status snapshot.
  store.getState().addTask(11, 'Deck', 'a');
  h.setStatusResolver(async id => id === 11
    ? { status: 'cancelled', progress: 0, message: '任务已取消' }
    : { status: 'completed', progress: 100, message: '', file_name: 'other.pdf' });
  await runTimersAt(h, 2500);
  assert.equal(h.statusCalls.length, 1);
  assert.equal(store.getState().tasks.get(11).status, 'cancelled');
  assert.equal(store.getState().tasks.get(11).message, '任务已取消');
  assert.equal(h.timers.size, 0, 'a cancelled task is terminal and must not be polled again');
  assert.equal(downloads.length, 0);

  // Processing -> cancelled through a socket progress event.
  store.getState().addTask(12, 'Deck', 'b');
  sockets[0].message({ type: 'download_progress', task_id: 12, status: 'processing', progress: 30, message: '正在生成文件...' });
  assert.equal(store.getState().tasks.get(12).status, 'processing');
  sockets[0].message({ type: 'download_progress', task_id: 12, status: 'cancelled', progress: 30, message: '任务已取消' });
  await tick();
  assert.equal(store.getState().tasks.get(12).status, 'cancelled', 'cancelled must not be dropped by the no-regression rank');
  assert.equal(h.timers.size, 0);
  assert.equal(downloads.length, 0);
  assert.equal(notices.filter(notice => notice.type === 'success').length, 0, 'a cancelled task creates no completed notice');

  // Late processing/completed events must not revive a cancelled task.
  sockets[0].message({ type: 'download_progress', task_id: 12, status: 'processing', progress: 70, message: 'late' });
  sockets[0].message(completed(12, { file_name: 'late.pdf' }));
  await tick();
  assert.equal(store.getState().tasks.get(12).status, 'cancelled');
  assert.equal(downloads.length, 0);
  assert.equal(h.timers.size, 0);
});

test('going offline during an in-flight status lookup does not restart polling', async () => {
  const h = harness();
  const { store, sockets, downloads } = h;
  store.getState().connect('alice:1:session-a');
  sockets[0].open();
  store.getState().addTask(13, 'Deck', 'a');
  let rejectLookup;
  h.setStatusResolver(() => new Promise((_, reject) => { rejectLookup = reject; }));
  await runTimersAt(h, 2500);
  assert.equal(h.statusCalls.length, 1);

  h.setOnline(false);
  rejectLookup(new TypeError('Failed to fetch'));
  await tick();
  assert.equal(store.getState().tasks.get(13).status, 'pending');
  assert.match(store.getState().tasks.get(13).statusWarning, /无法核对生成进度/);
  assert.equal(h.timers.size, 0, 'the in-flight finally must see offline and not schedule a retry');
  assert.equal(downloads.length, 0);

  h.setStatusResolver(async () => ({ status: 'completed', progress: 100, message: '', file_name: 'back-online.pdf' }));
  h.setOnline(true);
  assert.equal(timersAt(h, 2500).length, 1, 'coming back online resumes active task polling');
  await runTimersAt(h, 2500);
  assert.equal(store.getState().tasks.get(13).status, 'completed');
  assert.equal(store.getState().tasks.get(13).statusWarning, undefined);
  assert.equal(downloads.length, 1);
  assert.equal(h.timers.size, 0);
});

test('a file transfer is single-flight, retry does not create work, and failure can be retried', async () => {
  const h = harness();
  const { store, sockets, downloads } = h;
  let finishDownload;
  h.setDownloadImpl(() => new Promise(resolve => { finishDownload = resolve; }));
  store.getState().connect('alice:1:session-a');
  sockets[0].open();
  store.getState().addTask(5, 'Deck', 'a');
  sockets[0].message(completed(5, { file_name: 'a.pdf' }));
  await tick();
  assert.equal(downloads.length, 1);
  assert.equal(store.getState().tasks.get(5).fileState, 'downloading');
  const retry = store.getState().downloadTaskFile(5);
  assert.equal(downloads.length, 1);
  finishDownload();
  await retry;
  assert.equal(store.getState().tasks.get(5).fileState, 'started');
  h.setDownloadImpl(() => Promise.reject(new Error('blocked')));
  await assert.rejects(() => store.getState().downloadTaskFile(5), /blocked/);
  assert.equal(store.getState().tasks.get(5).fileState, 'error');
  assert.equal(downloads.length, 2);
  assert.equal(store.getState().tasks.get(5).status, 'completed');
});

test('a completed snapshot returned by create starts one transfer immediately', async () => {
  const h = harness();
  const { store, sockets, downloads } = h;
  store.getState().connect('alice:1:session-a');
  sockets[0].open();
  store.getState().addTask(6, 'Deck', 'a', {
    task: { status: 'completed', progress: 100, message: '', file_name: 'reused.pdf', file_size: 1 },
  });
  await tick();
  assert.equal(store.getState().tasks.get(6).status, 'completed');
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0][0], '/api/downloads/6/file');
});
