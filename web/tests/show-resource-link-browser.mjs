// A page shown in a show must link to its single-page resource at the version the show pins.
import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './helpers/browser.mjs';

const dist = fileURLToPath(new URL('../../app/static/dist/', import.meta.url));
const stamp = '2026-12-21T10:00:00';
const user = { id: 1, username: 'review', name: '评审用户', role: 'system_admin', session_version: 1, must_change_pwd: false };
const firstToken = 'a'.repeat(40);
const thirdToken = 'b'.repeat(40);
const resources = [
  {
    id: 1, name: '封面页', accessible: true, detail_token: firstToken, version_no: 2, latest_version_no: 3,
    preview_url: '/fixture.png', original_preview_url: '/fixture.png', hidden: false,
  },
  {
    id: 2, name: '无权限页', accessible: false, version_no: 1, managers: [], hidden: false,
  },
  {
    id: 3, name: '结尾页', accessible: true, detail_token: thirdToken, version_no: 1, latest_version_no: 1,
    preview_url: '/fixture.png', original_preview_url: '/fixture.png', hidden: false,
  },
];
const show = {
  id: 1, name: '客户介绍', owner_id: 1, owner: user, subject: '', tags: '', status: 'active',
  visibility_scope: 'public', management_scope: 'private', can_manage: true, is_standard: false,
  series_id: 'series-1', version_no: 1, version_count: 1, latest_version_no: 1, has_other_versions: false,
  created_at: stamp, updated_at: stamp, all_resource_ids: resources.map(r => r.id), resources,
};
const versions = [1, 2, 3].map(no => ({
  id: no, version_no: no, font_names: [], common_remark_html: '', change_note: '',
  created_by: 1, created_at: stamp, preview_url: '/fixture.png', original_preview_url: '/fixture.png',
}));
const resourceDetail = {
  id: 1, detail_token: firstToken, name: '封面页', owner_id: 1, subject: '', tags: '', status: 'active',
  visibility_scope: 'public', management_scope: 'private', current_version: 3, version_count: 3,
  created_at: stamp, updated_at: stamp, owner: user, can_manage: true, is_pinned: false,
  has_personal_remark: false, current: versions[2], versions,
};
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJ1sAAAAASUVORK5CYII=', 'base64');
let browser, server, origin;
let resourceRequests = [];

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
    if (p === '/api/me') return json(res, { user });
    if (p === '/api/config') return json(res, { site_name: 'Slide Flow', resource_status_options: ['active'] });
    if (p === '/api/version') return json(res, { commit: 'browser-test', updated_at: stamp });
    if (p === '/api/user/preferences') return json(res, { preferences: {} });
    if (p === '/api/shows/1') return json(res, { show });
    if (p === '/api/shows/1/versions') return json(res, { versions: [{ ...show, resource_count: resources.length, owner: null }], current_version_no: 1 });
    if (p === '/api/shows/1/check-updates') return json(res, { updates: [] });
    if (p === '/api/resources/by-key/' + firstToken) {
      resourceRequests.push(url.search);
      return json(res, { resource: resourceDetail });
    }
    return json(res, { ok: true, items: [], tags: [], preferences: {}, content_html: '' });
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

test('the active show page links to its pinned single-page resource and hides the link when inaccessible', { timeout: 30_000 }, async t => {
  resourceRequests = [];
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 } });
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(origin + '/shows/1');
  await page.getByRole('heading', { name: '客户介绍' }).waitFor();

  const firstLink = page.getByRole('link', { name: '查看第 1 页对应的单页素材' });
  await firstLink.waitFor();
  assert.equal(await firstLink.getAttribute('href'), `/resources/${firstToken}?version=2`);
  assert.equal(await firstLink.getAttribute('target'), '_blank');
  assert.match(await firstLink.getAttribute('rel') ?? '', /noopener/);
  assert.match(await firstLink.getAttribute('title') ?? '', /v2/);
  assert.equal(await firstLink.textContent(), '查看单页素材');
  if (process.env.SHOW_RESOURCE_LINK_SCREENSHOT) {
    await page.screenshot({ path: process.env.SHOW_RESOURCE_LINK_SCREENSHOT, fullPage: true, animations: 'disabled' });
  }

  // Keyboard/next-page navigation moves the link to the newly selected page.
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await page.getByText('资源 #2 无权限', { exact: true }).waitFor();
  assert.equal(await page.getByRole('link', { name: /查看第 \d+ 页对应的单页素材/ }).count(), 0);
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  const thirdLink = page.getByRole('link', { name: '查看第 3 页对应的单页素材' });
  await thirdLink.waitFor();
  assert.equal(await thirdLink.getAttribute('href'), `/resources/${thirdToken}?version=1`);
  await page.keyboard.press('ArrowLeft');
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await thirdLink.waitFor();
  await page.keyboard.press('ArrowLeft');
  await page.getByText('资源 #2 无权限', { exact: true }).waitFor();

  // Following the link opens the matching resource detail in a new tab with the pinned version.
  await page.getByRole('button', { name: '上一页', exact: true }).click();
  await firstLink.waitFor();
  const popupPromise = context.waitForEvent('page');
  await firstLink.click();
  const popup = await popupPromise;
  await popup.getByRole('heading', { name: '封面页' }).waitFor();
  const popupUrl = new URL(popup.url());
  assert.equal(popupUrl.pathname, `/resources/${firstToken}`);
  assert.equal(popupUrl.searchParams.get('version'), '2');
  assert.ok(resourceRequests.length >= 1);
  assert.ok(resourceRequests.every(query => query === ''), 'the detail API itself never receives the display-only version param');
  // The resource is on v3; the link must keep showing the version pinned by the show (v2).
  await popup.getByText('已固定到 v2', { exact: true }).waitFor();
});
