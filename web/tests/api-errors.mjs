import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';
const source = await readFile(new URL('../src/lib/api.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const { api, apiWithTimeout, apiUploadWithProgress, downloadFile, responseErrorMessage, uploadErrorMessage, ApiError, ApiTransportError, advanceApiSession, setUnauthorizedHandler } = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));

test('validation messages describe fields without echoing rejected secrets or internal errors', () => {
  const detail = [{ loc: ['body', 'password'], input: 'secret-password', msg: 'secret-password failed' }];
  assert.equal(responseErrorMessage(422, { detail }), '请检查密码的填写内容和长度');
  assert.equal(responseErrorMessage(500, { detail: 'SQL error /private/path with secret-password' }), '服务暂时出现问题，请稍后重试');
  assert.equal(responseErrorMessage(403, { detail: '无权修改此素材' }), '无权修改此素材');
});

test('transport failures stay distinguishable from application failures', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
  await assert.rejects(api('/api/me'), error => error instanceof ApiTransportError && error.message.includes('检查网络'));
  globalThis.fetch = async () => new Response('Internal Server Error', { status: 500 });
  await assert.rejects(api('/api/shows'), error => !(error instanceof ApiTransportError) && !error.message.includes('Internal'));
});

test('API requests stay on this origin and encode path and query data', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let requested = '';
  globalThis.fetch = async (url) => { requested = String(url); return Response.json({ ok: true }); };

  await api('/api/shows/42?scope=mine');
  assert.equal(requested, '/api/shows/42?scope=mine');
  await api('/api/notifications/task%3A1/read');
  assert.equal(requested, '/api/notifications/task%3A1/read');
  await api('/api/shows/42', { params: { search: 'a&b=c d', page: 2 } });
  assert.equal(requested, '/api/shows/42?search=a%26b%3Dc%20d&page=2');
  await api('/api/..\\admin');
  assert.equal(requested, '/api/..%5Cadmin');

  let calls = 0;
  globalThis.fetch = async () => { calls++; return Response.json({ ok: true }); };
  for (const target of ['https://evil.test/api/me', '//evil.test/api/me', '/api/../admin', '/api/%2e%2e/admin', 'javascript:alert(1)']) {
    await assert.rejects(api(target), /接口地址/);
  }
  assert.equal(calls, 0);
});

test('upload failures distinguish a broken connection from a server response', async t => {
  const originalXhr = globalThis.XMLHttpRequest;
  class FakeXHR {
    static mode = 'error';
    upload = {};
    status = FakeXHR.mode === 'server' ? 500 : 0;
    responseText = FakeXHR.mode === 'server' ? '{"detail":"internal details"}' : '';
    open() {}
    getResponseHeader(name) { return name.toLowerCase() === 'content-type' ? 'application/json' : null; }
    send() {
      queueMicrotask(() => {
        if (FakeXHR.mode === 'server') this.onload?.();
        else this.onerror?.();
      });
    }
  }
  globalThis.XMLHttpRequest = FakeXHR;
  t.after(() => { globalThis.XMLHttpRequest = originalXhr; });

  await assert.rejects(
    apiUploadWithProgress('/api/tasks/split-import', new FormData()),
    error => error instanceof ApiTransportError && uploadErrorMessage(error).startsWith('上传连接已中断')
      && uploadErrorMessage(error).includes('任务管理'),
  );

  FakeXHR.mode = 'server';
  await assert.rejects(
    apiUploadWithProgress('/api/tasks/split-import', new FormData()),
    error => error instanceof ApiError && error.status === 500
      && uploadErrorMessage(error).startsWith('服务器暂时无法处理上传')
      && !uploadErrorMessage(error).includes('可能已经创建'),
  );
});

test('late unauthorized response cannot log out a newer session', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; setUnauthorizedHandler(null); });
  let resolve, unauthorized = 0;
  setUnauthorizedHandler(() => unauthorized++);
  globalThis.fetch = () => new Promise(r => { resolve = r; });
  const pending = api('/api/shows');
  advanceApiSession();
  resolve(new Response('{}', { status: 401 }));
  await assert.rejects(pending);
  assert.equal(unauthorized, 0);
});

test('download preflight cannot trigger a browser download in a later login session', async t => {
  const originalFetch = globalThis.fetch, originalDocument = globalThis.document;
  t.after(() => { globalThis.fetch = originalFetch; globalThis.document = originalDocument; });
  let resolve, clicks = 0;
  globalThis.document = {
    body: { appendChild() {} },
    createElement: () => ({ click() { clicks++; }, remove() {} }),
  };
  globalThis.fetch = () => new Promise(r => { resolve = r; });
  const pending = downloadFile('/api/downloads/1/file', 'slides.pptx');
  advanceApiSession();
  resolve(new Response('x', { status: 206 }));
  await pending;
  assert.equal(clicks, 0);
  globalThis.fetch = async () => new Response('x', { status: 206 });
  await downloadFile('/api/downloads/2/file', 'current.pptx');
  assert.equal(clicks, 1);
});


test('request timeout aborts a stalled fetch with a retryable network message', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let signal;
  globalThis.fetch = async (_url, options) => {
    signal = options.signal;
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  };
  await assert.rejects(apiWithTimeout('/api/resources', {}, 20), error => error instanceof ApiTransportError && error.message === '请求超时，请检查网络后重试');
  assert.equal(signal.aborted, true);
});

test('request timeout covers a body that stalls after successful headers', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (_url, { signal }) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"items":'));
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    },
  }), { headers: { 'Content-Type': 'application/json' } });
  await assert.rejects(apiWithTimeout('/api/resources', {}, 20), error => error instanceof ApiTransportError && error.message.includes('请求超时'));
});

test('parent cancellation stays cancellation and an already cancelled request never starts', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let calls = 0;
  globalThis.fetch = async (_url, { signal }) => {
    calls++;
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  };
  const controller = new AbortController();
  const reason = new DOMException('Switched filters', 'AbortError');
  const pending = apiWithTimeout('/api/resources', { signal: controller.signal }, 1000);
  controller.abort(reason);
  await assert.rejects(pending, error => error === reason);
  await assert.rejects(apiWithTimeout('/api/resources', { signal: controller.signal }, 1000), error => error === reason);
  assert.equal(calls, 1);
});
