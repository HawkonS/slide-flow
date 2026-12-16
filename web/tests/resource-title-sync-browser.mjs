// Resource title-sync rename flow against isolated production bundles and API fixtures.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './helpers/browser.mjs';

const dist = fileURLToPath(new URL('../../app/static/dist/', import.meta.url));
const stamp = '2026-12-15T00:00:00Z';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJ1sAAAAASUVORK5CYII=', 'base64');
const user = { id: 1, username: 'title-tester', name: '测试用户', role: 'system_admin', session_version: 1 };
const SESSION_ID = 'b'.repeat(32);
const OLD_TITLE = '客户介绍页面';
const NEW_TITLE = '客户介绍新版';

function gate() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

const baseVersion = {
  id: 11, version_no: 1, preview_url: '/fixture.png', original_preview_url: '/fixture.png',
  common_remark_html: '<p>演示时可参考这里的内容</p>', font_names: [], missing_fonts: [],
  created_at: stamp, created_by: user, change_note: '初始版本',
};
let state;
function resetState() {
  state = {
    resourceName: OLD_TITLE,
    versionNo: 1,
    previewMode: 'ready',
    streamMode: 'ready',
    commitMode: 'ok',
    previewGate: null,
    commitGate: null,
    streamCalls: 0,
    calls: [],
    extractedTitle: '页面上的真实标题',
    extractMode: 'ok',
    extractGate: null,
    templates: [
      { id: 5, name: '标准标题模板', subject: '天谋科技', series: '售前通用', preview_url: '/fixture.png', original_preview_url: '/fixture.png' },
      { id: 6, name: '无标题模板', subject: '天谋科技', series: '售前通用', preview_url: '/fixture.png', original_preview_url: '/fixture.png' },
    ],
  };
}
resetState();

const resource = () => ({
  id: 1, detail_token: 'title-sync-resource', name: state.resourceName, owner_id: 1, owner: user,
  subject: '产品介绍', tags: '对外,精选', status: 'active', visibility_scope: 'public',
  management_scope: 'private', current_version: state.versionNo,
  current: { ...baseVersion, version_no: state.versionNo, id: 10 + state.versionNo },
  versions: [{ ...baseVersion, version_no: state.versionNo, id: 10 + state.versionNo }],
  version_count: state.versionNo, can_manage: true, created_at: stamp, updated_at: stamp,
  visible_user_ids: [], manage_user_ids: [], visible_user_tags: [], manage_user_tags: [],
});
const list = items => ({ items, total: items.length, page: 1, page_size: 20, all_tags: ['对外', '精选'], all_subjects: ['产品介绍'] });

let browser, server, origin;
async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  res.setHeader('Cache-Control', 'no-store');
  const json = (data, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  if (p.startsWith('/api/')) {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const rawBody = Buffer.concat(parts).toString();
    let body = {};
    try { body = rawBody ? JSON.parse(rawBody) : {}; } catch { /* ignore */ }
    state.calls.push({ path: p, method: req.method, body });
    if (p === '/api/me') return json({ user });
    if (p === '/api/config') return json({ site_name: 'Slide Flow', resource_status_options: ['active'] });
    if (p === '/api/version') return json({ commit: 'title-sync-test', updated_at: stamp });
    if (p === '/api/user/preferences') return json({ preferences: {} });
    if (p === '/api/tags') return json({ groups: [] });
    if (p === '/api/templates' && req.method === 'GET') {
      return json({ items: state.templates, total: state.templates.length, page: 1, page_size: 500, all_subjects: [], all_series: [] });
    }
    if (p === '/api/resources' && req.method === 'GET') return json(list([resource()]));
    if (p === '/api/resources/1' && req.method === 'GET') return json({ resource: resource() });
    if (p === '/api/resources/1/page-title' && req.method === 'GET') {
      if (state.extractGate) await state.extractGate.promise;
      if (state.extractMode === 'empty') return json({ title: '' });
      if (state.extractMode === 'error') {
        return json({ detail: '找不到当前版本的 PPT 源文件，无法提取标题' }, 404);
      }
      return json({ title: state.extractedTitle });
    }
    if (p === '/api/resources/1/metadata' && req.method === 'PUT') {
      state.resourceName = body.name;
      return json({ resource: resource() });
    }
    if (p === '/api/resources/1/common-remark') return json({ ok: true });
    if (p === '/api/resources/1/title-sync/preview' && req.method === 'POST') {
      if (state.previewMode === 'unsupported') {
        return json({ supported: false, reason: 'source_unavailable', message: '找不到当前版本的 PPT 源文件，无法同步标题' });
      }
      if (state.previewMode === 'no_placeholder' || body.template_id) {
        if (!body.template_id) {
          return json({ supported: false, reason: 'no_title_placeholder', message: '该页没有标准标题占位符，请选择一个带标题占位符的标准模板作为标题样式' });
        }
        const template = state.templates.find(item => item.id === body.template_id);
        if (!template || template.id === 6) {
          return json({ supported: false, reason: 'template_no_title_placeholder', message: '该标准模板没有可用的标题占位符，请换一个' });
        }
        return json({
          supported: true, session_id: SESSION_ID, resource_id: 1,
          base_version_no: state.versionNo, old_title: OLD_TITLE, new_title: body.name,
          template_id: template.id, template_name: template.name, removed_title: OLD_TITLE,
        });
      }
      return json({
        supported: true, session_id: SESSION_ID, resource_id: 1,
        base_version_no: state.versionNo, old_title: OLD_TITLE, new_title: body.name,
      });
    }
    if (p === `/api/resource-import/${SESSION_ID}/previews` && req.method === 'POST') {
      state.streamCalls += 1;
      if (state.previewGate) await state.previewGate.promise;
      const fail = state.streamMode === 'fail_once' && state.streamCalls === 1;
      const events = fail
        ? [
            { type: 'started', total: 1, message: '已提交 Windows 图片渲染任务' },
            { type: 'error', message: 'Windows 图片渲染失败', recoverable: true },
          ]
        : [
            { type: 'started', total: 1, message: '已提交 Windows 图片渲染任务' },
            { type: 'page', index: 0, preview_url: `/api/resource-import/${SESSION_ID}/preview/0?attempt=test` },
            { type: 'completed', preview_status: 'ready', preview_count: 1 },
          ];
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
      return res.end(events.map(event => JSON.stringify(event)).join('\n') + '\n');
    }
    if (p === `/api/resource-import/${SESSION_ID}/preview/0`) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return res.end(png);
    }
    if (p === `/api/resource-import/${SESSION_ID}` && req.method === 'DELETE') return json({ ok: true });
    if (p === `/api/resources/1/title-sync/${SESSION_ID}/commit` && req.method === 'POST') {
      if (state.commitGate) await state.commitGate.promise;
      if (state.commitMode === 'conflict') {
        return json({ detail: '素材版本已更新，请重新生成标题预览' }, 409);
      }
      state.resourceName = body.name;
      state.versionNo += 1;
      return json({ resource_id: 1, version_no: state.versionNo, created: 1, resource: resource() });
    }
    if (p === '/fixture.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return res.end(png);
    }
    return json({ ok: true, items: [], tags: [], preferences: {}, groups: [] });
  }
  if (p === '/fixture.png') {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    return res.end(png);
  }
  const file = path.extname(p) ? p.slice(1) : 'index.html';
  if (file.includes('..')) { res.writeHead(404); res.end(); return; }
  try {
    const content = await readFile(path.join(dist, file));
    res.writeHead(200, { 'Content-Type': { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' }[path.extname(file)] || 'text/html' });
    res.end(content);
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
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await launchBrowser();
});
after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});

async function openEditDialog(t) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'uncaught browser errors'));
  await page.goto(`${origin}/resources`);
  const card = page.locator('article[role="button"]').first();
  await card.waitFor();
  await card.getByRole('button', { name: '更多操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '编辑', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '编辑信息', exact: true });
  await dialog.waitFor();
  return { page, dialog };
}

async function renameAndPreview(page, dialog, name = NEW_TITLE) {
  await dialog.locator('#res-name').fill(name);
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('heading', { name: '同步页面标题', exact: true }).waitFor();
}

function callCount(pathname, method) {
  return state.calls.filter(call => call.path === pathname && (!method || call.method === method)).length;
}
const previewCall = () => state.calls.find(call => call.path === '/api/resources/1/title-sync/preview');
const metadataCalls = () => state.calls.filter(call => call.path === '/api/resources/1/metadata' && call.method === 'PUT');
const commitCalls = () => state.calls.filter(call => call.path.includes('/title-sync/') && call.path.endsWith('/commit'));
const deleteCalls = () => state.calls.filter(call => call.path === `/api/resource-import/${SESSION_ID}` && call.method === 'DELETE');
const extractCalls = () => state.calls.filter(call => call.path === '/api/resources/1/page-title' && call.method === 'GET');

test('extract title fills the name from the page and saving reuses title sync', { timeout: 40_000 }, async t => {
  resetState();
  state.extractGate = gate();
  t.after(() => state.extractGate?.release());
  const { page, dialog } = await openEditDialog(t);

  await dialog.getByRole('button', { name: '提取标题', exact: true }).click();
  await dialog.getByRole('button', { name: '提取中…', exact: true }).waitFor();
  assert.equal(await dialog.getByRole('button', { name: '提取中…', exact: true }).isDisabled(), true);
  assert.equal(await dialog.locator('#res-name').inputValue(), OLD_TITLE, 'input waits for the extraction result');
  assert.equal(await dialog.getByRole('button', { name: '保存', exact: true }).isDisabled(), true);

  state.extractGate.release();
  await page.waitForFunction(() => document.querySelector('#res-name')?.value === '页面上的真实标题');
  await dialog.getByRole('button', { name: '提取标题', exact: true }).waitFor();
  assert.equal(extractCalls().length, 1);
  assert.equal(metadataCalls().length, 0, 'extraction alone writes nothing');
  assert.equal(previewCall(), undefined, 'extraction alone does not start a preview');

  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('heading', { name: '同步页面标题', exact: true }).waitFor();
  assert.equal(previewCall().body.name, '页面上的真实标题');
});

test('empty or failed extraction keeps the current name and explains why', { timeout: 40_000 }, async t => {
  resetState();
  state.extractMode = 'empty';
  const { page, dialog } = await openEditDialog(t);
  await dialog.getByRole('button', { name: '提取标题', exact: true }).click();
  await page.getByText('未从当前页面识别到标题，请手动填写', { exact: true }).waitFor();
  assert.equal(await dialog.locator('#res-name').inputValue(), OLD_TITLE);
  assert.equal(metadataCalls().length, 0);
  assert.equal(previewCall(), undefined);

  resetState();
  state.extractMode = 'error';
  await dialog.getByRole('button', { name: '提取标题', exact: true }).click();
  await page.getByText('找不到当前版本的 PPT 源文件，无法提取标题', { exact: true }).waitFor();
  assert.equal(await dialog.locator('#res-name').inputValue(), OLD_TITLE);
  assert.equal(metadataCalls().length, 0);
});

test('rename renders a title preview; return keeps the form, only-name saves metadata without iteration', { timeout: 40_000 }, async t => {
  resetState();
  state.previewGate = gate();
  t.after(() => state.previewGate?.release());
  const { page, dialog } = await openEditDialog(t);
  await renameAndPreview(page, dialog);
  const commitButton = page.getByRole('button', { name: '同步标题并迭代', exact: true });
  assert.equal(await commitButton.isDisabled(), true, 'iteration waits for the new preview to be ready');
  await page.getByText(/正在提交后台图片渲染任务|正在转换 PPT/).first().waitFor();
  state.previewGate.release();
  await page.getByAltText(`新标题预览：${NEW_TITLE}`).waitFor();
  await commitButton.waitFor();
  await page.waitForFunction(() => {
    const button = [...document.querySelectorAll('button')].find(item => item.textContent?.includes('同步标题并迭代'));
    return Boolean(button && !button.disabled);
  });
  assert.equal(previewCall().body.name, NEW_TITLE);
  assert.equal(state.calls.filter(call => call.path === '/api/resources/1/metadata').length, 0, 'preview alone writes nothing');

  await page.getByRole('button', { name: '返回修改', exact: true }).click();
  await page.getByRole('dialog', { name: '编辑信息', exact: true }).waitFor();
  assert.equal(await dialog.locator('#res-name').inputValue(), NEW_TITLE, 'form input is preserved');
  await page.waitForFunction(() => true);
  await page.waitForTimeout(50);
  assert.equal(deleteCalls().length, 1, 'returning to the form cancels the preview session');

  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('heading', { name: '同步页面标题', exact: true }).waitFor();
  await page.getByAltText(`新标题预览：${NEW_TITLE}`).waitFor();
  await page.getByRole('button', { name: '仅改名称', exact: true }).click();
  await page.getByText('已仅修改资源名称，页面标题未同步', { exact: true }).waitFor();
  await page.getByRole('dialog', { name: '同步页面标题', exact: true }).waitFor({ state: 'detached' });
  assert.equal(metadataCalls().length, 1);
  assert.equal(metadataCalls()[0].body.name, NEW_TITLE);
  assert.equal(commitCalls().length, 0, 'only-name never creates a version');
  assert.equal(state.versionNo, 1);
  await page.waitForTimeout(100);
  assert.equal(deleteCalls().length, 2, 'saving only the name also releases the preview session');
});

test('sync title commit sends metadata once and creates the next version', { timeout: 30_000 }, async t => {
  resetState();
  const { page, dialog } = await openEditDialog(t);
  await renameAndPreview(page, dialog);
  await page.getByAltText(`新标题预览：${NEW_TITLE}`).waitFor();
  await page.getByRole('button', { name: '同步标题并迭代', exact: true }).click();
  await page.getByText('标题已同步，v2 已创建', { exact: true }).waitFor();
  await page.getByRole('dialog', { name: '同步页面标题', exact: true }).waitFor({ state: 'detached' });
  assert.equal(commitCalls().length, 1);
  assert.equal(commitCalls()[0].body.name, NEW_TITLE);
  assert.equal(commitCalls()[0].body.visibility_scope, 'public');
  assert.equal(commitCalls()[0].body.management_scope, 'private');
  assert.equal(metadataCalls().length, 0, 'the commit endpoint writes metadata and version atomically');
  assert.equal(state.versionNo, 2);
});

test('unsupported title placeholder falls back to metadata-only rename with a notice', { timeout: 30_000 }, async t => {
  resetState();
  state.previewMode = 'unsupported';
  const { page, dialog } = await openEditDialog(t);
  await dialog.locator('#res-name').fill(NEW_TITLE);
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByText('资源已保存；页面标题未同步', { exact: true }).waitFor();
  await page.getByRole('dialog', { name: '编辑信息', exact: true }).waitFor({ state: 'detached' });
  assert.equal(previewCall().body.name, NEW_TITLE);
  assert.equal(metadataCalls().length, 1);
  assert.equal(metadataCalls()[0].body.name, NEW_TITLE);
  assert.equal(commitCalls().length, 0);
  assert.equal(deleteCalls().length, 0, 'no preview session exists for unsupported titles');
});

test('render failure shows retry and a successful retry can be committed', { timeout: 30_000 }, async t => {
  resetState();
  state.streamMode = 'fail_once';
  const { page, dialog } = await openEditDialog(t);
  await renameAndPreview(page, dialog);
  await page.getByText('图片生成失败', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '同步标题并迭代', exact: true }).isDisabled(), true);
  await page.getByRole('button', { name: '重新渲染', exact: true }).click();
  await page.getByAltText(`新标题预览：${NEW_TITLE}`).waitFor();
  await page.getByRole('button', { name: '同步标题并迭代', exact: true }).click();
  await page.getByText('标题已同步，v2 已创建', { exact: true }).waitFor();
  assert.equal(state.streamCalls, 2);
  assert.equal(commitCalls().length, 1);
});

test('stale version conflict keeps the preview open for a re-preview', { timeout: 30_000 }, async t => {
  resetState();
  state.commitMode = 'conflict';
  const { page, dialog } = await openEditDialog(t);
  await renameAndPreview(page, dialog);
  await page.getByAltText(`新标题预览：${NEW_TITLE}`).waitFor();
  await page.getByRole('button', { name: '同步标题并迭代', exact: true }).click();
  await page.getByText('素材版本已更新，请重新生成标题预览', { exact: true }).waitFor();
  await page.getByRole('heading', { name: '同步页面标题', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '同步标题并迭代', exact: true }).isEnabled(), true);
  assert.equal(metadataCalls().length, 0);
  assert.equal(state.versionNo, 1);
});

test('closing the preview cancels the temporary session without saving', { timeout: 30_000 }, async t => {
  resetState();
  const { page, dialog } = await openEditDialog(t);
  await renameAndPreview(page, dialog);
  await page.getByAltText(`新标题预览：${NEW_TITLE}`).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog', { name: '同步页面标题', exact: true }).waitFor({ state: 'detached' });
  await page.waitForTimeout(100);
  assert.equal(deleteCalls().length, 1);
  assert.equal(state.calls.filter(call => call.path === '/api/resources/1/metadata').length, 0);
  assert.equal(commitCalls().length, 0);
});

test('dialog cannot close while the iteration is being saved', { timeout: 30_000 }, async t => {
  resetState();
  state.commitGate = gate();
  t.after(() => state.commitGate?.release());
  const { page, dialog } = await openEditDialog(t);
  await renameAndPreview(page, dialog);
  await page.getByAltText(`新标题预览：${NEW_TITLE}`).waitFor();
  await page.getByRole('button', { name: '同步标题并迭代', exact: true }).click();
  await page.waitForFunction(() => {
    const button = [...document.querySelectorAll('button')].find(item => item.textContent?.includes('同步标题并迭代'));
    return Boolean(button && button.disabled);
  });
  await page.keyboard.press('Escape');
  await page.getByText('正在保存新版本，请稍候', { exact: true }).waitFor();
  await page.getByRole('heading', { name: '同步页面标题', exact: true }).waitFor();
  state.commitGate.release();
  await page.getByText('标题已同步，v2 已创建', { exact: true }).waitFor();
  await page.getByRole('dialog', { name: '同步页面标题', exact: true }).waitFor({ state: 'detached' });
});

test('no title placeholder opens the standard-template picker and supports switching templates', { timeout: 30_000 }, async t => {
  resetState();
  state.previewMode = 'no_placeholder';
  const { page, dialog } = await openEditDialog(t);
  await dialog.locator('#res-name').fill(NEW_TITLE);
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('heading', { name: '选择标题模板', exact: true }).waitFor();
  assert.equal(previewCall().body.template_id, undefined);
  assert.equal(state.calls.filter(call => call.path === '/api/templates').length, 1);

  const templateButton = page.getByRole('button', { name: '选择标题模板 标准标题模板', exact: true });
  await templateButton.waitFor();
  await templateButton.click();
  await page.getByRole('heading', { name: '同步页面标题', exact: true }).waitFor();
  await page.getByAltText(`新标题预览：${NEW_TITLE}`).waitFor();
  await page.getByText(/标题样式来自标准模板/).waitFor();
  await page.getByText(new RegExp(`移除旧标题.*${OLD_TITLE}`)).waitFor();
  const templateCalls = state.calls.filter(call => call.path === '/api/resources/1/title-sync/preview' && call.method === 'POST');
  assert.equal(templateCalls.length, 2);
  assert.equal(templateCalls[1].body.template_id, 5);

  await page.getByRole('button', { name: '更换模板', exact: true }).click();
  await page.getByRole('heading', { name: '选择标题模板', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '选择标题模板 标准标题模板', exact: true }).isVisible(), true);
  assert.equal(page.url().includes('/resources'), true);
  assert.equal(state.calls.filter(call => call.path === '/api/resources/1/metadata').length, 0);

  await page.getByRole('button', { name: '同步标题并迭代' }).count();
  await page.getByRole('button', { name: '选择标题模板 标准标题模板', exact: true }).click();
  await page.getByAltText(`新标题预览：${NEW_TITLE}`).waitFor();
  await page.getByRole('button', { name: '同步标题并迭代', exact: true }).click();
  await page.getByText('标题已同步，v2 已创建', { exact: true }).waitFor();
  assert.equal(commitCalls().length, 1);
  assert.equal(state.versionNo, 2);
});

test('template without a title placeholder reports an error and stays in the picker', { timeout: 30_000 }, async t => {
  resetState();
  state.previewMode = 'no_placeholder';
  const { page, dialog } = await openEditDialog(t);
  await dialog.locator('#res-name').fill(NEW_TITLE);
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('heading', { name: '选择标题模板', exact: true }).waitFor();
  await page.getByRole('button', { name: '选择标题模板 无标题模板', exact: true }).click();
  await page.getByRole('alert').filter({ hasText: '该标准模板没有可用的标题占位符' }).waitFor();
  await page.getByRole('heading', { name: '选择标题模板', exact: true }).waitFor();
  await page.getByRole('button', { name: '选择标题模板 标准标题模板', exact: true }).waitFor();
  assert.equal(commitCalls().length, 0);
  assert.equal(state.calls.filter(call => call.path === '/api/resources/1/metadata').length, 0);
});
