// Exercise the real show download dialog with slow create and a missed socket completion.
import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './helpers/browser.mjs';

const dist = fileURLToPath(new URL('../../app/static/dist/', import.meta.url));
const stamp = '2026-12-16T10:00:00';
const user = { id: 1, username: 'review', name: '评审用户', role: 'system_admin', session_version: 1, must_change_pwd: false };
const resource = {
  id: 1, name: '封面页', version_no: 1, latest_version_no: 1, accessible: true,
  preview_url: '/fixture.png', original_preview_url: '/fixture.png', hidden: false,
};
const show = {
  id: 1, name: '客户介绍', owner_id: 1, owner: user, subject: '', tags: '', status: 'active',
  visibility_scope: 'public', management_scope: 'private', can_manage: true, is_standard: false,
  version_no: 1, version_count: 1, has_other_versions: false, created_at: stamp, updated_at: stamp,
  all_resource_ids: [1], resources: [resource],
};
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJ1sAAAAASUVORK5CYII=', 'base64');
let browser, server, origin;
let creates = [], fileRequests = 0, statusRequests = 0;
let downloadScenario = 'recover';
let nextTaskId = 1;

function json(res, data, status = 200, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(data));
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  if (p.startsWith('/api/')) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString();
    if (p === '/api/me') return json(res, { user });
    if (p === '/api/config') return json(res, { site_name: 'Slide Flow', resource_status_options: ['active'] });
    if (p === '/api/version') return json(res, { commit: 'browser-test', updated_at: stamp });
    if (p === '/api/user/preferences') return json(res, { preferences: {} });
    if (p === '/api/shows/1') return json(res, { show });
    if (p === '/api/shows/1/fonts') return json(res, { font_names: [], font_aliases: {}, missing_fonts: [] });
    if (p === '/api/shows/1/check-updates') return json(res, { updates: [] });
    if (p === '/api/shows/1/versions') return json(res, { versions: [{ ...show, resource_count: 1 }], current_version_no: 1 });
    if (p === '/api/downloads/create' && req.method === 'POST') {
      creates.push(JSON.parse(bodyText));
      const taskId = nextTaskId++;
      await new Promise(resolve => setTimeout(resolve, 350));
      return json(res, {
        task_id: taskId, track_code: `clean${taskId}`, message: 'created', reused: false,
        task: { status: 'pending', progress: 0, message: '已提交，等待处理…' },
      });
    }
    const statusMatch = p.match(/^\/api\/downloads\/(\d+)\/status$/);
    if (statusMatch) {
      const taskId = Number(statusMatch[1]);
      statusRequests += 1;
      if (downloadScenario === 'cancelled') {
        return json(res, {
          task_id: taskId,
          task: statusRequests === 1
            ? { status: 'pending', progress: 0, message: '已提交，等待处理…' }
            : { status: 'cancelled', progress: 30, message: '任务已取消' },
        });
      }
      // A transient gateway failure must keep the task pending with a warning
      // and eventually recover through the backed-off status poll.
      if (statusRequests === 1) return json(res, { detail: 'Service Unavailable' }, 503);
      return json(res, {
        task_id: taskId,
        task: {
          status: 'completed', progress: 100, message: '', file_name: '客户介绍.pdf',
          file_size: 2048, watermark_applied: false,
        },
      });
    }
    if (/^\/api\/downloads\/\d+\/file$/.test(p)) {
      fileRequests += 1;
      const ranged = req.headers.range === 'bytes=0-0';
      res.writeHead(ranged ? 206 : 200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'attachment; filename="show.pdf"',
        'Content-Length': ranged ? '1' : String(png.length),
        'Cache-Control': 'private, no-store',
        ...(ranged ? { 'Content-Range': `bytes 0-0/${png.length}` } : {}),
      });
      res.end(ranged ? png.subarray(0, 1) : png);
      return;
    }
    return json(res, { ok: true, items: [], tags: [], preferences: {} });
  }
  if (p === '/fixture.png') {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(png);
    return;
  }
  const file = path.extname(p) ? p.slice(1) : 'index.html';
  if (file.includes('..')) { res.writeHead(404); res.end(); return; }
  try {
    const body = await readFile(path.join(dist, file));
    res.writeHead(200, {
      'Content-Type': { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }[path.extname(file)] || 'text/html',
    });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end();
  }
}

before(async () => {
  server = http.createServer((req, res) => void handle(req, res).catch(error => {
    res.writeHead(500);
    res.end(String(error));
  }));
  server.on('upgrade', (_req, socket) => socket.destroy());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});

test('clean default, rapid clicks, slow create, and recovered completion stay in one dialog', { timeout: 30_000 }, async t => {
  creates = [];
  fileRequests = 0;
  statusRequests = 0;
  downloadScenario = 'recover';
  nextTaskId = 1;
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(origin + '/shows/1');
  await page.getByRole('button', { name: '资源下载', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();

  const watermark = dialog.getByRole('checkbox', { name: '添加下载水印' });
  assert.equal(await watermark.isChecked(), false, 'watermark must start off');
  await dialog.getByText('默认导出无水印', { exact: false }).waitFor();

  const pdfRow = dialog.locator('div.group').filter({ hasText: 'PDF（纯图）' });
  const start = pdfRow.getByRole('button', { name: '开始下载' });
  await start.evaluate(button => {
    button.click();
    button.click();
    button.click();
  });
  await dialog.getByText(/正在提交 PDF/).waitFor();
  assert.equal(creates.length, 1, 'three synchronous clicks create exactly one request');
  assert.equal(creates[0].watermark, '', 'the clean export explicitly sends no watermark');

  await dialog.getByText('已排队，等待生成').waitFor({ timeout: 3000 });
  assert.equal(await start.isDisabled(), true);
  // No socket event arrives. A transient status lookup failure must not turn
  // the pending export into "生成失败", and polling must recover afterwards.
  await dialog.getByText(/暂时无法核对生成进度/).waitFor({ timeout: 5000 });
  assert.equal(await dialog.getByText('生成失败', { exact: true }).count(), 0);
  await dialog.getByText('文件已生成', { exact: true }).waitFor({ timeout: 10000 });
  const retry = dialog.getByRole('button', { name: /再次下载文件|重试下载文件/ });
  await retry.waitFor({ timeout: 3000 });
  assert.equal(creates.length, 1);
  assert.ok(fileRequests >= 1, 'automatic file transfer was attempted');

  const beforeRetry = fileRequests;
  await retry.click();
  for (let attempt = 0; attempt < 30 && fileRequests <= beforeRetry; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  await dialog.getByRole('button', { name: /再次下载文件/ }).waitFor({ timeout: 3000 });
  assert.equal(creates.length, 1, 'manual retry downloads the same file and never creates another task');
  assert.ok(fileRequests > beforeRetry, 'manual retry reaches the existing file endpoint');

  await dialog.getByRole('button', { name: '关闭', exact: true }).first().click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '资源下载', exact: true }).click();
  await dialog.waitFor();
  assert.equal(await dialog.getByRole('checkbox', { name: '添加下载水印' }).isChecked(), false, 'reopening resets the watermark to off');
});

test('a cancelled download shows its cancelled state and can be regenerated', { timeout: 30_000 }, async t => {
  creates = [];
  fileRequests = 0;
  statusRequests = 0;
  downloadScenario = 'cancelled';
  nextTaskId = 1;
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(origin + '/shows/1');
  await page.getByRole('button', { name: '资源下载', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();

  const pdfRow = dialog.locator('div.group').filter({ hasText: 'PDF（纯图）' });
  await pdfRow.getByRole('button', { name: '开始下载' }).click();
  await dialog.getByText('已排队，等待生成').waitFor({ timeout: 3000 });

  // Only polling observes the cancellation; no socket terminal event arrives.
  await dialog.getByText('已取消', { exact: true }).waitFor({ timeout: 8000 });
  assert.equal(await dialog.getByText('文件已生成', { exact: true }).count(), 0);
  assert.equal(await dialog.getByText(/正在准备下载文件/).count(), 0);
  assert.equal(await dialog.getByText('生成失败', { exact: true }).count(), 0);
  assert.equal(fileRequests, 0, 'a cancelled task offers no file download');
  const pollsAfterCancel = statusRequests;
  await new Promise(resolve => setTimeout(resolve, 3000));
  assert.equal(statusRequests, pollsAfterCancel, 'polling stops after cancellation');

  const regenerate = dialog.getByRole('button', { name: '重新生成', exact: true });
  assert.equal(await regenerate.isVisible(), true);
  const secondCreate = page.waitForRequest(request => request.method() === 'POST'
    && new URL(request.url()).pathname === '/api/downloads/create');
  await regenerate.click();
  await secondCreate;
  await dialog.getByText('已排队，等待生成').waitFor({ timeout: 3000 });
  assert.equal(creates.length, 2, 'regeneration creates a fresh download task');
  assert.equal(creates[1].download_type, 'pdf');
  assert.equal(fileRequests, 0);
});
