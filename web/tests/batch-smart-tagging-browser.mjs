// Real production chunks for the batch AI tagging dialog against isolated API fixtures.
import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './helpers/browser.mjs';

const dist = fileURLToPath(new URL('../../app/static/dist/', import.meta.url));
const stamp = '2026-12-16T10:00:00Z';
const user = { id: 1, username: 'admin', name: '管理员', role: 'system_admin', session_version: 1 };
const version = { id: 11, version_no: 1, preview_url: null, original_preview_url: null, font_names: [], created_at: stamp };
const resource = {
  id: 1, detail_token: 'a'.repeat(32), name: '加载测试素材', subject: '产品', status: '正式',
  tags: '精选,手工新增', current_version: 1, current: version, can_manage: true, owner_id: 1,
  owner: user, visibility_scope: 'public', management_scope: 'private', created_at: stamp, updated_at: stamp,
};
const listState = { q: '', sub: 'all', sta: 'all', tags: [], tm: 'all', p: 1, view: 'list' };
const encode = state => Buffer.from(JSON.stringify(state)).toString('base64url');
let browser, server, origin;

before(async () => {
  server = http.createServer(async (req, res) => {
    const p = new URL(req.url, 'http://localhost').pathname;
    const file = path.extname(p) ? p.slice(1) : 'index.html';
    if (file.includes('..')) { res.writeHead(404); res.end(); return; }
    try {
      const body = await readFile(path.join(dist, file));
      res.setHeader('Content-Type', { '.js': 'text/javascript', '.css': 'text/css' }[path.extname(file)] || 'text/html');
      res.end(body);
    } catch { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
  browser = await launchBrowser();
});
after(async () => { await browser?.close(); server?.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });

async function fixture(t, { startError = null, applyResponses = [], autoApplied = false } = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
  t.after(() => context.close());
  const applyRequests = [];
  let batchRequests = 0;
  await context.route('**/api/**', async route => {
    const request = route.request(), p = new URL(request.url()).pathname;
    const json = (data, status = 200) => route.fulfill({ status, json: data });
    if (p === '/api/me') return json({ user });
    if (p === '/api/config') return json({
      site_name: 'Slide Flow',
      tag_defaults: { resource_list: { subject: '产品', status: '正式', resource_tags: ['精选'] } },
    });
    if (p === '/api/version') return json({ commit: 'test', updated_at: stamp });
    if (p === '/api/user/preferences') return json({ preferences: {} });
    if (p === '/api/me/home/stats') return json({ resources: {}, shows: {}, templates: {}, fonts: {} });
    if (p === '/api/tags') return json({ groups: [] });
    if (p === '/api/subject-tags') return json({ groups: [], can_create: true });
    if (p === '/api/resources') return json({
      items: [resource], total: 1, page: 1, page_size: 20,
      all_tags: ['精选'], all_subjects: ['产品'],
    });
    if (p === '/api/resources/1') return json({ resource: { ...resource, versions: [version] } });
    if (p === '/api/shows') return json({ items: [], total: 0, page: 1, page_size: 20, all_tags: [], all_subjects: [] });
    if (p === '/api/templates') return json({ items: [], total: 0, page: 1, page_size: 20 });
    if (p === '/api/ai-tagging/resources/batch' && request.method() === 'POST') {
      batchRequests += 1;
      if (startError) return json({ detail: startError }, 400);
      return json({ tasks: [{ resource_id: 1, task_id: 301 }], status: 'pending' });
    }
    if (p === '/api/tasks/301') return json({
      id: 301,
      status: 'completed',
      message: '',
      result_data: {
        // The task started when the resource only had 精选. A manual tag was
        // added while it was running, so result_data.existing_tags is stale.
        suggested_tags: ['精选', '对外'],
        existing_tags: ['精选'],
        tags_applied: autoApplied,
        auto_applied: autoApplied,
        applied_tags: autoApplied ? ['精选', '对外'] : undefined,
      },
    });
    if (p === '/api/ai-tagging/tasks/301/apply' && request.method() === 'POST') {
      applyRequests.push(request.postDataJSON());
      const response = applyResponses.shift() ?? {
        status: 200,
        body: { ok: true, tags: ['精选', '手工新增', '对外'], applied_tags: ['对外'] },
      };
      return json(response.body, response.status);
    }
    return json({ items: [], tags: [], users: [], resources: [], shows: [], pins: [], preferences: {} });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'uncaught browser errors'));
  return { page, applyRequests, get batchRequests() { return batchRequests; } };
}

async function openTaggingDialog(page) {
  await page.goto(origin + '/resources?s=' + encode(listState));
  await page.getByRole('checkbox', { name: '选择素材 加载测试素材', exact: true }).click();
  await page.getByRole('button', { name: '智能识别', exact: true }).click();
  const dialog = page.getByRole('dialog').filter({ hasText: '批量智能识别' });
  await dialog.waitFor();
  await dialog.getByRole('button', { name: '开始识别', exact: true }).click();
  return dialog;
}

test('batch tagging apply sends only selected tags and shows conflicts without losing the dialog', { timeout: 30_000 }, async t => {
  const { page, applyRequests } = await fixture(t, {
    applyResponses: [
      { status: 409, body: { detail: '素材标签已发生变化，请刷新后重试' } },
      { status: 200, body: { ok: true, tags: ['精选', '手工新增', '对外'], applied_tags: ['对外'] } },
    ],
  });
  const dialog = await openTaggingDialog(page);

  await dialog.locator('label').filter({ hasText: '对外' }).getByRole('checkbox').click();
  const confirm = dialog.getByRole('button', { name: '确认并完成', exact: true });
  await confirm.click();
  await page.getByText('素材标签已发生变化，请刷新后重试', { exact: true }).first().waitFor();
  assert.equal(applyRequests.length, 1);
  assert.deepEqual(applyRequests[0], { tags: ['对外'] }, 'stale existing tags must not be sent as final_tags');
  assert.equal(await dialog.isVisible(), true, 'a conflict keeps the dialog open for a retry');
  assert.equal(await dialog.getByText('本页已确认', { exact: false }).count(), 0);

  await confirm.click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(applyRequests.length, 2);
  assert.deepEqual(applyRequests[1], { tags: ['对外'] });
});

test('editing existing tags sends the full desired set for conflict-checked replacement', { timeout: 30_000 }, async t => {
  const { page, applyRequests } = await fixture(t);
  const dialog = await openTaggingDialog(page);

  await dialog.getByRole('button', { name: '移除 精选', exact: true }).click();
  await dialog.locator('label').filter({ hasText: '对外' }).getByRole('checkbox').click();
  await dialog.getByRole('button', { name: '确认并完成', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });

  assert.equal(applyRequests.length, 1);
  assert.deepEqual(applyRequests[0], {
    tags: ['对外'],
    final_tags: ['对外'],
  });
});

test('a batch tagging start 400 error is shown in the dialog instead of being swallowed', { timeout: 30_000 }, async t => {
  const result = await fixture(t, { startError: '没有可标注的素材或无权操作' });
  const { page, applyRequests } = result;
  const dialog = await openTaggingDialog(page);
  await dialog.getByText('没有可标注的素材或无权操作', { exact: false }).waitFor();
  assert.equal(result.batchRequests, 1);
  assert.equal(await dialog.getByRole('button', { name: '重试本页', exact: true }).isVisible(), true);
  assert.equal(applyRequests.length, 0);
});

test('an auto-applied result is shown as written and needs no extra confirmation', { timeout: 30_000 }, async t => {
  const { page, applyRequests } = await fixture(t, { autoApplied: true });
  const dialog = await openTaggingDialog(page);

  await dialog.getByText('本页已自动写入', { exact: false }).waitFor();
  assert.equal(await dialog.getByRole('button', { name: '确认并完成', exact: true }).count(), 0);
  await dialog.getByRole('button', { name: '完成', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(applyRequests.length, 0);
});
