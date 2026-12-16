// Real built task-management chunks against isolated API fixtures.
import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './helpers/browser.mjs';

const dist = fileURLToPath(new URL('../../app/static/dist/', import.meta.url));
const stamp = '2026-12-16T10:00:00Z';
const owner = { id: 1, username: 'admin', name: '管理员' };
const user = { ...owner, role: 'system_admin', session_version: 1 };
const detailToken = 'a'.repeat(32);
const tasks = [
  {
    id: 501, task_type: 'ai_tagging', status: 'completed', owner_id: 1, owner, progress: 1, total: 1,
    message: '已生成标签建议', error_message: null,
    params: {
      target_type: 'resource', target_id: 11, target_name: '待确认素材',
      target_detail_token: detailToken, target_deleted: false, connection_name: '默认模型', model: 'vision-model',
    },
    result_data: {
      suggested_tags: ['行业-能源电力', '技术-AI'], existing_tags: ['精选'], tags_applied: false,
    },
    created_at: stamp, updated_at: stamp, completed_at: stamp,
  },
  {
    id: 502, task_type: 'ai_tagging', status: 'completed', owner_id: 1, owner, progress: 1, total: 1,
    message: '已识别并自动写入 1 个标签', error_message: null,
    params: {
      target_type: 'resource', target_id: 12, target_name: '已自动写入素材',
      target_detail_token: detailToken, target_deleted: false, connection_name: '默认模型', model: 'vision-model',
    },
    result_data: {
      suggested_tags: ['技术-AI'], existing_tags: ['精选'], applied_tags: ['技术-AI'],
      tags_applied: true, auto_applied: true,
    },
    created_at: stamp, updated_at: stamp, completed_at: stamp,
  },
  {
    id: 503, task_type: 'ai_tagging', status: 'completed', owner_id: 1, owner, progress: 1, total: 1,
    message: '已生成标签建议', error_message: null,
    params: {
      target_type: 'resource', target_id: 13, target_name: '另一条待确认素材',
      target_detail_token: detailToken, target_deleted: false, connection_name: '默认模型', model: 'vision-model',
    },
    result_data: {
      suggested_tags: ['背景-时序数据'], existing_tags: [], tags_applied: false,
    },
    created_at: stamp, updated_at: stamp, completed_at: stamp,
  },
];

let browser, server, origin;

before(async () => {
  server = http.createServer(async (req, res) => {
    const p = new URL(req.url, 'http://localhost').pathname;
    const file = path.extname(p) ? p.slice(1) : 'index.html';
    if (file.includes('..')) { res.writeHead(404); res.end(); return; }
    try {
      const body = await readFile(path.join(dist, file));
      res.setHeader('Content-Type', { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }[path.extname(file)] || 'text/html');
      res.end(body);
    } catch { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
  browser = await launchBrowser();
});
after(async () => { await browser?.close(); server?.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });

async function openTasks(t) {
  const context = await browser.newContext({ viewport: { width: 1600, height: 1050 }, serviceWorkers: 'block' });
  t.after(() => context.close());
  const batchRequests = [];
  const applyAllRequests = [];
  await context.route('**/api/**', async route => {
    const request = route.request(), p = new URL(request.url()).pathname;
    const json = (data, status = 200) => route.fulfill({ status, json: data });
    if (p === '/api/me') return json({ user });
    if (p === '/api/config') return json({ site_name: 'Slide Flow', tag_defaults: { resource_list: { subject: '产品', status: '正式', resource_tags: [] } } });
    if (p === '/api/version') return json({ commit: 'test', updated_at: stamp });
    if (p === '/api/user/preferences') return json({ preferences: {} });
    if (p === '/api/tasks' && request.method() === 'GET') return json({ items: tasks, total: tasks.length, page: 1, page_size: 20 });
    if (p === '/api/me/notifications/unread-count') return json({ count: 0 });
    if (p.startsWith('/api/me/notifications')) return json({ items: [], unread_count: 0, has_more: false, next_cursor: null });
    if (p === '/api/ai-tagging/tasks/batch-apply' && request.method() === 'POST') {
      batchRequests.push(request.postDataJSON());
      return json({ applied: 1, skipped: 0, failed: 0, errors: [] });
    }
    if (p === '/api/ai-tagging/tasks/apply-pending' && request.method() === 'POST') {
      applyAllRequests.push(request.postDataJSON());
      return json({ matched: 2, applied: 2, skipped: 0, failed: 0, errors: [] });
    }
    return json({ items: [], tags: [], users: [], resources: [], shows: [], pins: [], preferences: {} });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'uncaught browser errors'));
  await page.goto(origin + '/manage/tasks?tab=tagging');
  await page.getByText('待确认素材', { exact: true }).waitFor();
  return { page, batchRequests, applyAllRequests };
}

test('task page exposes auto-applied state and applies selected pending suggestions in a batch', { timeout: 30_000 }, async t => {
  const { page, batchRequests, applyAllRequests } = await openTasks(t);

  const appliedRow = page.locator('tbody tr').filter({ hasText: '#502' });
  await appliedRow.getByText(/已自动写入 1 个/).waitFor();
  assert.equal(await appliedRow.getByRole('button', { name: '应用建议', exact: true }).count(), 0);

  const pendingRow = page.locator('tbody tr').filter({ hasText: '#501' });
  await pendingRow.getByText('待确认', { exact: true }).waitFor();
  await pendingRow.getByRole('checkbox').click();
  const applySelected = page.getByRole('button', { name: '应用选中（1）', exact: true });
  assert.equal(await applySelected.isEnabled(), true);
  await applySelected.click();
  await page.getByRole('button', { name: '应用 1 条', exact: true }).click();
  await page.getByText('已写入 1 条任务的标签', { exact: false }).waitFor();
  assert.deepEqual(batchRequests, [{ task_ids: [501] }]);

  await page.getByRole('button', { name: '应用全部待确认', exact: true }).click();
  await page.getByRole('button', { name: '全部应用', exact: true }).click();
  await page.getByText('已写入 2 条任务的标签', { exact: false }).waitFor();
  assert.deepEqual(applyAllRequests, [{}]);
});
