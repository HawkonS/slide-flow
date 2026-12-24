// Real production chunks and list requests against an isolated server; no deployed data is changed.
import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './helpers/browser.mjs';

const dist = fileURLToPath(new URL('../../app/static/dist/', import.meta.url));
const stamp = '2026-10-12T00:00:00Z';
const user = { id: 1, username: 'admin', name: '管理员', role: 'system_admin', session_version: 1 };
const version = { id: 11, version_no: 1, preview_url: null, original_preview_url: null, font_names: [], created_at: stamp };
const resource = { id: 1, detail_token: 'a'.repeat(32), name: '加载测试素材', subject: '产品', status: '正式', tags: '精选', current_version: 1, current: version, can_manage: true, owner_id: 1, owner: user, visibility_scope: 'public', management_scope: 'private', created_at: stamp, updated_at: stamp };
const show = { ...resource, id: 36, name: '布局测试放映', is_standard: false, version_no: 1, latest_version_no: 1, version_count: 1, has_other_versions: false, all_resource_ids: [resource.id], resources: [{ ...resource, version_no: 1, latest_version_no: 1, accessible: true }] };
const config = { site_name: 'Slide Flow', tag_defaults: { resource_list: { subject: '产品', status: '正式', resource_tags: ['精选'] } } };
const list = (query, name = resource.name) => ({ items: [{ ...resource, name }], total: 1, page: Number(query.page), page_size: Number(query.page_size), all_tags: ['精选'], all_subjects: ['产品'] });
const gate = () => { let release; const promise = new Promise(resolve => { release = resolve; }); return { promise, release }; };
const encode = state => Buffer.from(JSON.stringify(state)).toString('base64url');
const explicitState = { q: '', sub: 'all', sta: 'all', tags: [], tm: 'all', p: 1, view: 'card' };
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

async function fixture(t, {
  width = 390,
  configGate,
  onList,
  shows = [],
  templates = [],
  tasks = [],
  configExtra = {},
  adminConfig = null,
  resourceTagGroups = [],
  subjectTags = [],
  standardOrder = { category: '', groups: [] },
  currentUser = user,
  initialLibraryMode = 'self',
} = {}) {
  const context = await browser.newContext({ viewport: { width, height: width < 768 ? 844 : 1000 }, serviceWorkers: 'block' });
  t.after(() => context.close());
  if (configGate) t.after(() => configGate.release());
  const requests = [], chunks = [], configSaves = [], standardOrderSaves = [], batchEdits = [], libraryVisibilitySaves = [];
  let libraryMode = initialLibraryMode;
  await context.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url()), p = url.pathname;
    const query = Object.fromEntries(url.searchParams);
    requests.push({ p, query });
    const json = data => route.fulfill({ json: data });
    if (p === '/api/me') return json({ user: currentUser });
    if (p === '/api/user/library-visibility') {
      if (request.method() === 'PUT') {
        libraryMode = request.postDataJSON().mode;
        libraryVisibilitySaves.push(libraryMode);
      }
      return json({ mode: libraryMode });
    }
    if (p === '/api/config') { if (configGate) await configGate.promise; return json({ ...config, ...configExtra }); }
    if (p === '/api/tags') return json({ groups: resourceTagGroups });
    if (p === '/api/subject-tags') return json({
      groups: subjectTags.length ? [{
        category: '主体',
        tags: subjectTags.map((name, index) => ({ id: index + 1, name, label: name, sort_order: index })),
      }] : [],
      can_create: true,
    });
    if (p === '/api/admin/config') {
      if (request.method() === 'PUT') {
        const body = request.postDataJSON();
        configSaves.push(body);
        return json({ applied: Object.keys(body.items ?? {}), pending_restart: [] });
      }
      if (adminConfig) return json(adminConfig);
    }
    if (p === '/api/version') return json({ commit: 'test', updated_at: stamp });
    if (p === '/api/resources') return onList ? onList(route, query) : json(list(query));
    if (p === '/api/resources/batch' && request.method() === 'PUT') {
      const body = request.postDataJSON();
      batchEdits.push(body);
      return json({ updated: body.resource_ids?.length ?? 0 });
    }
    if (p === '/api/resources/1') return json({ resource: { ...resource, versions: [version] } });
    if (p === '/api/resources/duplicates/scan') return json({
      status: 'ready', total: 2, checked: 2, remaining: 0,
      groups: [{
        resources: [
          { id: 1, name: resource.name, version_no: 1, preview_url: '/fixture.png', owner_name: '管理员', used_by_shows: 2, created_at: stamp },
          { id: 2, name: '重复封面', version_no: 1, preview_url: '/fixture.png', owner_name: '管理员', used_by_shows: 0, created_at: stamp },
        ],
        show_count: 1, mergeable: true, reason: null,
      }],
    });
    if (p === '/api/resources/duplicates/ignores') {
      if (request.method() === 'POST') return json({ ok: true, id: 1, ignored_count: 1 });
      return json({
        items: [{
          id: 1, group_key: 'fixture-group', resource_ids: [1, 2], created_at: stamp,
          resources: [
            { id: 1, name: resource.name, preview_url: '/fixture.png' },
            { id: 2, name: '重复封面', preview_url: '/fixture.png' },
          ],
        }], total: 1,
      });
    }
    if (p.startsWith('/api/resources/duplicates/ignores/')) return json({ ok: true, ignored_count: 0 });
    if (p === '/api/resources/delete-preview') return json({ targets: [{ id: 1, name: resource.name, version_count: 1, selected_version_count: 1, version_nos: [1], delete_resource: true }], has_references: false, show_count: 0, share_count: 0, shows: [], confirmation_token: 'test', available_actions: ['remove'] });
    if (p === '/api/me/home/stats') return json({ resources: {}, shows: {}, templates: {}, fonts: {} });
    if (p === '/api/shows') return json({ items: shows, total: shows.length, page: 1, page_size: 20, all_tags: [], all_subjects: [] });
    if (p === '/api/shows/standard-order') return json(standardOrder);
    if (p === '/api/admin/shows/standard-order' && request.method() === 'PUT') {
      const body = request.postDataJSON();
      standardOrderSaves.push(body);
      const ids = new Set((body.groups ?? []).flatMap(group => group.show_ids ?? []));
      return json({ ok: true, category: body.category ?? '', ordered: ids.size, groups: body.groups ?? [] });
    }
    if (p === '/api/templates') return json({ items: templates, total: templates.length, page: 1, page_size: 500, all_tags: [], all_subjects: [], all_series: [] });
    if (p === '/api/tasks') {
      const type = query.task_type;
      const status = query.status;
      const items = tasks.filter((task) => (!type || task.task_type === type) && (!status || task.status === status));
      return json({ items, total: items.length, page: 1, page_size: 20 });
    }
    if (p.startsWith('/api/tasks/') && request.method() === 'GET') {
      const id = Number(p.split('/').pop());
      const task = tasks.find((item) => item.id === id);
      return task ? json(task) : route.fulfill({ status: 404, json: { detail: '任务不存在' } });
    }
    if (p.startsWith('/api/ai-tagging/tasks/') && p.endsWith('/apply')) return json({ ok: true });
    if (p === '/api/shows/36') return json({ show: shows[0] ?? null });
    if (p === '/api/shows/36/check-updates') return json({ updates: [] });
    return json({ items: [], tags: [], users: [], resources: [], shows: [], pins: [], preferences: {} });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  page.on('request', request => { if (request.url().includes('/assets/')) chunks.push(new URL(request.url()).pathname); });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'uncaught browser errors'));
  return { page, requests, chunks, configSaves, standardOrderSaves, batchEdits, libraryVisibilitySaves };
}
async function menu(page, action) {
  await page.getByRole('button', { name: /更多操作$/ }).click();
  await page.getByRole('menuitem', { name: action, exact: true }).click();
}
/** URL updates before React commits the new location; poll the attribute. */
async function waitForCurrent(locator, expected, message) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (await locator.getAttribute('aria-current') === expected) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(await locator.getAttribute('aria-current'), expected, message);
}
const modalChunk = /\/(?:Resource(?:Edit|Download|Deletion|Preview)Dialog|BatchEditDialog)-/;

for (const width of [320, 390, 768, 1024, 1440]) {
  test(`first entry waits for defaults and dimensions, then sends one list request at ${width}px`, async t => {
    const configGate = gate();
    const { page, requests, chunks } = await fixture(t, { width, configGate });
    await page.goto(origin + '/resources');
    if (width < 640) {
      await page.getByRole('button', { name: /^筛选/ }).waitFor();
    } else {
      await page.getByPlaceholder('搜索标题、关键词').waitFor();
    }
    await page.getByRole('status', { name: '正在加载列表' }).waitFor();
    assert.equal(requests.filter(r => r.p === '/api/resources').length, 0);
    assert.equal(await page.getByText('没有匹配的资源', { exact: true }).count(), 0);
    configGate.release();
    await page.getByRole('button', { name: /更多操作$/ }).waitFor();
    // Allow ResizeObserver and the pagination footer to settle after the response.
    await page.waitForTimeout(200);
    const lists = requests.filter(r => r.p === '/api/resources');
    assert.equal(lists.length, 1, JSON.stringify(lists));
    assert.equal(lists[0].query.subject, '产品');
    assert.equal(lists[0].query.status, '正式');
    assert.equal(lists[0].query.tags, '精选');
    if (width === 390) assert.equal(lists[0].query.page_size, '6');
    assert.deepEqual(chunks.filter(chunk => modalChunk.test(chunk)), []);
  });
}

test('show lists wait for the measured grid before their first request', async t => {
  const { page, requests } = await fixture(t, { width: 1024 });
  await page.goto(origin + '/manage/shows');
  await page.getByRole('heading', { name: '放映素材', exact: true }).waitFor();
  await page.waitForTimeout(600);
  const lists = requests.filter(r => r.p === '/api/shows');
  assert.equal(lists.length, 1, JSON.stringify(lists));
  assert.ok(Number(lists[0].query.page_size) >= 6, JSON.stringify(lists[0]));
});

test('show cards use the same responsive grid as single-page resources', async t => {
  for (const width of [1024, 1440]) {
    const { page } = await fixture(t, { width, shows: [show] });
    const measure = async path => {
      await page.goto(origin + path);
      const card = page.locator('[data-list-scroll="results"] article').first();
      await card.waitFor();
      return card.evaluate(element => {
        const grid = element.parentElement;
        const rect = element.getBoundingClientRect();
        return {
          columns: getComputedStyle(grid).gridTemplateColumns,
          columnGap: getComputedStyle(grid).columnGap,
          width: Math.round(rect.width * 100) / 100,
        };
      });
    };
    const resources = await measure('/resources');
    const shows = await measure('/manage/shows');
    assert.deepEqual(shows, resources, `show cards must match resource cards at ${width}px`);
  }
});

const standardShow = (id, name, tags) => ({
  ...show,
  id,
  name,
  tags,
  is_standard: true,
  resources: [{ ...show.resources[0], name }],
});

test('standard shows split by secondary tags with section headings and template card size', async t => {
  const listShows = [
    standardShow(101, '汇报一', '场景-汇报,行业-制造'),
    standardShow(102, '培训一', '场景-培训'),
    standardShow(103, '汇报与培训', '场景-汇报,场景-培训'),
    standardShow(104, '其他分类', '行业-制造'),
  ];
  const template = {
    id: 7,
    name: '标准模板样例',
    subject: '产品',
    series: '默认系列',
    platform: null,
    ratio: '16:9',
    template_type: null,
    preview_url: null,
    original_preview_url: null,
    download_url: null,
    font_names: [],
    missing_fonts: [],
    updated_at: stamp,
    created_at: stamp,
  };
  const { page, requests, standardOrderSaves } = await fixture(t, {
    width: 1440,
    shows: listShows,
    templates: [template],
    configExtra: { standard_show_category: '场景' },
  });
  await page.goto(origin + '/shows');
  const results = page.locator('[data-list-scroll="results"]');
  await results.getByRole('heading', { name: '汇报', exact: true }).waitFor();
  await page.getByText('共 4 条', { exact: true }).waitFor();
  await page.getByText('由组织确认的对外标准版本，按「场景」的二级标签浏览标准放映。', { exact: true }).waitFor();
  await page.getByRole('button', { name: /自定义排序 · 顺序/ }).waitFor();
  assert.equal(await page.getByText('由组织精选的标准放映', { exact: true }).count(), 0);
  const metrics = page.getByRole('region', { name: '标准放映统计' });
  await metrics.waitFor();
  await metrics.getByText('放映', { exact: true }).waitFor();
  await metrics.getByText('主体', { exact: true }).waitFor();
  await metrics.getByText('标签', { exact: true }).waitFor();
  await metrics.getByText('4', { exact: true }).waitFor();

  const sortButton = page.getByRole('button', { name: '排序', exact: true });
  await sortButton.waitFor();
  const viewAllLink = page.getByRole('link', { name: '查看全部放映', exact: true });
  await viewAllLink.waitFor();
  assert.equal(await viewAllLink.getAttribute('href'), '/manage/shows');
  await sortButton.click();
  const sortDialog = page.getByRole('dialog', { name: '排序' });
  await sortDialog.getByText('拖动标签和放映调整顺序，保存后标准放映页默认按自定义顺序展示。', { exact: true }).waitFor();
  await sortDialog.locator('[data-sort-item="group"]').first().waitFor();
  const dialogGroupNames = await sortDialog
    .locator('[data-sort-item="group"] > div:first-child strong')
    .allTextContents();
  assert.deepEqual([...dialogGroupNames].sort(), ['汇报', '培训', '未分类'].sort());
  await sortDialog.getByRole('button', { name: '保存排序' }).click();
  await sortDialog.waitFor({ state: 'hidden' });
  await page.getByText('排序已更新', { exact: true }).waitFor();
  assert.equal(standardOrderSaves.length, 1);
  assert.equal(standardOrderSaves[0].category, '场景');
  assert.deepEqual(
    standardOrderSaves[0].groups.map(group => group.label),
    dialogGroupNames,
  );
  const savedGroupMap = Object.fromEntries(
    standardOrderSaves[0].groups.map(group => [group.label, group.show_ids]),
  );
  assert.deepEqual([...savedGroupMap['汇报']].sort(), [101, 103]);
  assert.deepEqual([...savedGroupMap['培训']].sort(), [102, 103]);
  assert.deepEqual(savedGroupMap['未分类'], [104]);

  // 每个二级标签都是独立的大标题分组，不再出现外层一级分类标题或小字分组标题。
  assert.equal(await results.getByRole('heading', { name: '场景', exact: true }).count(), 0);
  const groupNames = await results.locator('section h2').allTextContents();
  assert.deepEqual([...groupNames].sort(), ['汇报', '培训', '未分类'].sort());
  assert.equal(groupNames.at(-1), '未分类', JSON.stringify(groupNames));

  const groupCards = async name => results
    .getByRole('heading', { name, exact: true })
    .locator('xpath=ancestor::section[1]')
    .locator('article')
    .count();
  assert.equal(await groupCards('汇报'), 2);
  assert.equal(await groupCards('培训'), 2);
  assert.equal(await groupCards('未分类'), 1);
  assert.equal(await results.locator('article').count(), 5);

  const showRequests = requests.filter(request => request.p === '/api/shows');
  assert.ok(showRequests.length >= 1);
  assert.ok(
    showRequests.every(request =>
      request.query.standard_only === 'true'
      && request.query.page_size === '200'
      && request.query.sort === 'custom_asc'),
    JSON.stringify(showRequests),
  );

  const measureCard = async path => {
    await page.goto(origin + path);
    const card = page.locator('main article').first();
    await card.waitFor();
    return card.evaluate(element => {
      const rect = element.getBoundingClientRect();
      const grid = element.parentElement;
      return {
        width: Math.round(rect.width * 100) / 100,
        height: Math.round(rect.height * 100) / 100,
        columns: getComputedStyle(grid).gridTemplateColumns.split(' ').length,
      };
    });
  };
  const showCard = await measureCard('/shows');
  const templateCard = await measureCard('/templates');
  assert.deepEqual(showCard, templateCard);
});

test('standard shows stay flat when no category is configured', async t => {
  const { page, requests } = await fixture(t, {
    width: 1280,
    shows: [standardShow(101, '平铺放映', '场景-汇报')],
    configExtra: { standard_show_category: '' },
  });
  await page.goto(origin + '/shows');
  await page.locator('[data-list-scroll="results"] article').first().waitFor();
  assert.equal(await page.locator('[data-list-scroll="results"] section section').count(), 0);
  assert.equal(await page.getByRole('heading', { name: '场景', exact: true }).count(), 0);
  const showRequests = requests.filter(request => request.p === '/api/shows');
  assert.equal(showRequests.length, 1, JSON.stringify(showRequests));
  assert.notEqual(showRequests[0].query.page_size, '200');
  assert.equal(showRequests[0].query.sort, 'custom_asc');
});

test('standard show groups follow saved custom order', async t => {
  const listShows = [
    standardShow(101, '汇报一', '场景-汇报'),
    standardShow(102, '培训一', '场景-培训'),
    standardShow(103, '汇报与培训', '场景-汇报,场景-培训'),
  ];
  const { page } = await fixture(t, {
    width: 1440,
    shows: listShows,
    configExtra: { standard_show_category: '场景' },
    standardOrder: {
      category: '场景',
      groups: [
        { label: '培训', show_ids: [103, 102] },
        { label: '汇报', show_ids: [103, 101] },
      ],
    },
  });
  await page.goto(origin + '/shows');
  const results = page.locator('[data-list-scroll="results"]');
  await results.getByRole('heading', { name: '汇报', exact: true }).waitFor();
  const groupNames = await results.locator('section h2').allTextContents();
  assert.deepEqual(groupNames, ['培训', '汇报']);

  const namesInGroup = async name => results
    .getByRole('heading', { name, exact: true })
    .locator('xpath=ancestor::section[1]')
    .locator('article h3')
    .allTextContents();
  assert.deepEqual(await namesInGroup('培训'), ['汇报与培训', '培训一']);
  assert.deepEqual(await namesInGroup('汇报'), ['汇报与培训', '汇报一']);
});

test('standard show sort dialog saves dragged tag and show order', async t => {
  const listShows = [
    standardShow(101, '汇报一', '场景-汇报'),
    standardShow(102, '汇报二', '场景-汇报'),
    standardShow(103, '培训一', '场景-培训'),
  ];
  const { page, standardOrderSaves } = await fixture(t, {
    width: 1440,
    shows: listShows,
    configExtra: { standard_show_category: '场景' },
  });
  await page.goto(origin + '/shows');
  await page.getByRole('heading', { name: '汇报', exact: true }).waitFor();
  await page.getByRole('button', { name: '排序', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '排序' });
  await dialog.locator('[data-sort-item="show"]').first().waitFor();
  const groups = dialog.locator('[data-sort-item="group"]');
  const reportRows = groups.first().locator('[data-sort-item="show"]');
  await reportRows.nth(0).dragTo(reportRows.nth(1));
  const groupHeaders = dialog.locator('[data-sort-item="group"] > div:first-child');
  await groupHeaders.nth(0).dragTo(groups.nth(1), { targetPosition: { x: 20, y: 60 } });
  await dialog.getByRole('button', { name: '保存排序' }).click();
  await page.getByText('排序已更新', { exact: true }).waitFor();
  assert.equal(standardOrderSaves.length, 1);
  assert.deepEqual(standardOrderSaves[0], {
    category: '场景',
    groups: [
      { label: '培训', show_ids: [103] },
      { label: '汇报', show_ids: [102, 101] },
    ],
  });
});

for (const [label, category] of [['grouped', '场景'], ['flat', '']]) {
  test(`leaving ${label} standard shows through the sidebar updates the page`, async t => {
    const { page } = await fixture(t, {
      width: 1280,
      shows: [standardShow(101, '导航测试', '场景-汇报')],
      configExtra: { standard_show_category: category },
    });
    await page.goto(origin + '/shows');
    await page.locator('[data-list-scroll="results"] article').first().waitFor();
    if (category) await page.getByRole('heading', { name: '汇报', exact: true }).waitFor();

    await page.getByRole('link', { name: '标准模板', exact: true }).click();
    await page.waitForURL('**/templates');
    await page.getByRole('heading', { name: '标准模板', exact: true }).waitFor();

    await page.getByRole('link', { name: '单页素材', exact: true }).click();
    await page.waitForURL('**/resources');
    await page.getByRole('heading', { name: '单页素材', exact: true }).waitFor();
  });
}

test('admin config renders the standard show category field and saves a suggestion', async t => {
  const adminConfig = {
    groups: [{ key: 'app', label: '应用配置' }],
    config: {
      'app.standard_show_category': {
        value: '',
        label: '标准放映分类展示',
        group: 'app',
        hot_reload: true,
        type: 'str',
        secret: false,
        desc: '填写标准放映分类标签的一级分类名称（如「场景」）',
      },
    },
  };
  const { page, configSaves } = await fixture(t, {
    width: 1280,
    adminConfig,
    resourceTagGroups: [
      { category: '场景', tags: [] },
      { category: '未分类', tags: [] },
    ],
  });
  await page.goto(origin + '/admin/config');
  const input = page.getByLabel('标准放映分类展示', { exact: true });
  await input.waitFor();
  await page.getByRole('button', { name: '场景', exact: true }).click();
  assert.equal(await input.inputValue(), '场景');
  await page.getByRole('button', { name: '保存更改' }).click();
  await page.getByText('保存成功', { exact: true }).waitFor();
  assert.deepEqual(configSaves, [{ items: { 'app.standard_show_category': '场景' } }]);
});

test('invalid URL state still waits for defaults; explicit list state does not', async t => {
  const configGate = gate();
  const { page, requests } = await fixture(t, { configGate });
  await page.goto(origin + '/resources?s=malformed');
  await page.getByRole('button', { name: /^筛选/ }).waitFor();
  assert.equal(requests.filter(r => r.p === '/api/resources').length, 0);
  await page.goto(origin + '/resources?s=' + encode({ ...explicitState, view: 'list' }));
  await page.getByRole('button', { name: /更多操作$/ }).waitFor();
  configGate.release();
  await page.waitForTimeout(200);
  const lists = requests.filter(r => r.p === '/api/resources');
  assert.equal(lists.length, 1, JSON.stringify(lists));
  assert.equal(lists[0].query.status, undefined);
});

test('switching sections keeps the current page until the next chunk is ready', async t => {
  const { page } = await fixture(t, { width: 1280 });
  const chunkGate = gate();
  t.after(() => chunkGate.release());
  await page.route('**/assets/ResourcesPage-*.js', async route => { await chunkGate.promise; await route.continue(); });
  await page.goto(origin + '/home');
  await page.locator('main h1').first().waitFor();
  const homeTitle = await page.locator('main h1').first().textContent();

  await page.getByRole('link', { name: '单页素材', exact: true }).click();
  await page.waitForURL('**/resources');
  await page.waitForTimeout(300);
  assert.equal(await page.getByRole('status', { name: '正在加载列表' }).count(), 0, 'no full-page skeleton while the chunk loads');
  assert.equal(await page.locator('main h1').first().textContent(), homeTitle, 'the previous page stays visible until the next one is ready');

  chunkGate.release();
  await page.getByRole('heading', { name: '单页素材', exact: true }).waitFor({ timeout: 10_000 });
});

test('the sidebar keeps its position and DOM while sections change', async t => {
  const { page } = await fixture(t, { width: 1280 });
  await page.goto(origin + '/home');
  await page.locator('main h1').first().waitFor();
  const before = await page.evaluate(() => {
    const aside = document.querySelector('aside');
    aside.dataset.probe = 'kept';
    const rect = aside.getBoundingClientRect();
    return { x: Math.round(rect.x), width: Math.round(rect.width) };
  });

  await page.getByRole('link', { name: '放映素材', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('main h1')?.textContent?.trim() === '放映素材');
  const after = await page.evaluate(() => {
    const aside = document.querySelector('aside');
    const rect = aside.getBoundingClientRect();
    return {
      x: Math.round(rect.x),
      width: Math.round(rect.width),
      kept: aside.dataset.probe === 'kept',
      active: aside.querySelector('a[aria-current="page"]')?.textContent ?? null,
    };
  });

  assert.deepEqual({ x: after.x, width: after.width, kept: after.kept }, { ...before, kept: true });
  assert.equal(after.active, '放映素材');
});

test('duplicate scan can ignore and restore a group', async t => {
  const { page } = await fixture(t, { width: 1280 });
  const ignored = [];
  const restored = [];
  await page.route('**/api/resources/duplicates/ignores', route => {
    const method = route.request().method();
    if (method === 'POST') {
      ignored.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true, id: 1, ignored_count: 1 } });
    }
    return route.fulfill({
      json: {
        items: [{
          id: 1, group_key: 'fixture-group', resource_ids: [1, 2], created_at: stamp,
          resources: [
            { id: 1, name: resource.name, preview_url: '/fixture.png' },
            { id: 2, name: '重复封面', preview_url: '/fixture.png' },
          ],
        }], total: 1,
      },
    });
  });
  await page.route('**/api/resources/duplicates/ignores/*', route => {
    restored.push(route.request().url());
    return route.fulfill({ json: { ok: true, ignored_count: 0 } });
  });

  await page.goto(origin + '/resources/duplicates');
  await page.getByRole('heading', { name: '查重', exact: true }).waitFor();
  await page.getByText('2 个素材疑似相同').waitFor();
  await page.getByRole('button', { name: '忽略此组', exact: true }).click();
  await page.getByText(/已忽略此组/).waitFor();
  assert.deepEqual(ignored, [{ resource_ids: [1, 2] }]);
  await page.getByRole('button', { name: /已忽略 1/ }).click();
  await page.getByRole('dialog').getByText('重复封面').waitFor();
  await page.getByRole('button', { name: '恢复', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal(restored.length, 1);
  await page.getByText('2 个素材疑似相同').waitFor();
});

test('duplicate scan merges a group into the selected resource', async t => {
  const { page } = await fixture(t, { width: 1280 });
  const merges = [];
  await page.route('**/api/resources/duplicates/merge', route => {
    merges.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true, merged: 1, deleted: [1], moved_pages: 1, collapsed_pages: 0 } });
  });
  await page.goto(origin + '/resources/duplicates');
  await page.getByRole('heading', { name: '查重', exact: true }).waitFor();
  await page.getByText('2 个素材疑似相同').waitFor();

  await page.getByRole('button', { name: /重复封面/ }).click();
  await page.getByRole('button', { name: /保留《重复封面》并合并其余/ }).click();
  await page.getByText(/确定继续吗/).waitFor();
  await page.getByRole('button', { name: '确认合并', exact: true }).click();
  await page.getByText(/已合并 1 个重复素材/).waitFor();
  assert.deepEqual(merges, [{ canonical_id: 2, duplicate_ids: [1] }]);
});

test('show detail keeps the sidebar entry of the list that opened it', async t => {
  const navShow = {
    id: 36, name: '导航测试放映', owner_id: 1, owner: user, subject: '产品', tags: '', status: 'active',
    visibility_scope: 'public', management_scope: 'private', can_manage: true, is_standard: false,
    series_id: 'nav', version_no: 1, version_count: 1, has_other_versions: false,
    created_at: stamp, updated_at: stamp, all_resource_ids: [], resources: [],
  };
  const { page } = await fixture(t, { width: 1360, shows: [navShow] });
  const showResources = page.getByRole('link', { name: '放映素材', exact: true });
  const standardShows = page.getByRole('link', { name: '标准放映', exact: true });

  await page.goto(origin + '/manage/shows');
  await waitForCurrent(showResources, 'page', '放映素材 list');
  await waitForCurrent(standardShows, null, '标准放映 must stay idle on the 放映素材 list');

  await page.getByRole('button', { name: /导航测试放映/ }).click();
  await page.waitForURL('**/shows/36');
  await waitForCurrent(showResources, 'page', 'opened from 放映素材');
  await waitForCurrent(standardShows, null, '标准放映 must stay idle after opening from 放映素材');

  await standardShows.click();
  await page.waitForURL('**/shows');
  await waitForCurrent(standardShows, 'page', 'standard list');

  await page.getByRole('button', { name: /导航测试放映/ }).click();
  await page.waitForURL('**/shows/36');
  await waitForCurrent(standardShows, 'page', 'opened from 标准放映');
  await waitForCurrent(showResources, null, '放映素材 must stay idle after opening from 标准放映');
});

test('order tab reorders pages and saves the order without a new version', async t => {
  const iterationShow = {
    id: 36, name: '顺序测试放映', owner_id: 1, owner: user, subject: '产品', tags: '', status: 'active',
    visibility_scope: 'public', management_scope: 'private', can_manage: true, is_standard: false,
    series_id: 'order', version_no: 1, version_count: 1, has_other_versions: false,
    created_at: stamp, updated_at: stamp, all_resource_ids: [1, 2, 3],
    resources: [1, 2, 3].map(id => ({
      id, name: ['第一页', '第二页', '第三页'][id - 1], version_no: 1, latest_version_no: 1,
      accessible: true, preview_url: null, original_preview_url: null, hidden: false,
    })),
  };
  const { page } = await fixture(t, { width: 1200, shows: [iterationShow] });
  let saved = null;
  await page.route('**/api/shows/36/resources', async route => {
    if (route.request().method() !== 'PUT') return route.fallback();
    saved = route.request().postDataJSON();
    return route.fulfill({ json: { show: iterationShow } });
  });

  await page.goto(origin + '/shows/36/iterate');
  await page.getByRole('heading', { name: '版本迭代', exact: true }).waitFor();

  await page.getByRole('button', { name: /组织页面/ }).click();
  await page.getByRole('button', { name: /调整顺序/ }).waitFor();
  assert.equal(await page.getByRole('button', { name: /拖动第 \d+ 页调整顺序/ }).count(), 0, 'card grid is not mounted on 组织页面');

  await page.getByRole('button', { name: /调整顺序/ }).click();
  const grid = page.getByRole('list', { name: '调整播放顺序' });
  await grid.waitFor();
  const rows = () => grid.locator('li[data-sort-resource-id]');
  const names = () => rows().evaluateAll(nodes => nodes.map(node => node.querySelector('p')?.textContent ?? ''));
  assert.deepEqual(await names(), ['第一页', '第二页', '第三页']);

  await page.getByLabel('当前页码', { exact: true }).fill('1');
  await page.getByLabel('目标位置', { exact: true }).fill('3');
  await page.getByRole('button', { name: '移动', exact: true }).click();
  assert.deepEqual(await names(), ['第二页', '第三页', '第一页']);

  // Native card drag: drop on the target centre inserts before it.
  await page.dragAndDrop('li[data-sort-resource-id="1"]', 'li[data-sort-resource-id="3"]');
  assert.deepEqual(await names(), ['第二页', '第一页', '第三页']);

  await page.getByRole('button', { name: '保存播放顺序（不创建新版本）', exact: true }).click();
  await page.waitForURL('**/shows/36');
  assert.deepEqual(saved?.resource_ids, [2, 1, 3]);
});

test('organize tab thumbnails can be dragged to reorder', async t => {
  const iterationShow = {
    id: 36, name: '缩略图排序放映', owner_id: 1, owner: user, subject: '产品', tags: '', status: 'active',
    visibility_scope: 'public', management_scope: 'private', can_manage: true, is_standard: false,
    series_id: 'thumb', version_no: 1, version_count: 1, has_other_versions: false,
    created_at: stamp, updated_at: stamp, all_resource_ids: [1, 2, 3],
    resources: [1, 2, 3].map(id => ({
      id, name: ['第一页', '第二页', '第三页'][id - 1], version_no: 1, latest_version_no: 1,
      accessible: true, preview_url: null, original_preview_url: null, hidden: false,
    })),
  };
  const { page } = await fixture(t, { width: 1280, shows: [iterationShow] });
  await page.route('**/api/resources/pick', async route => {
    return route.fulfill({
      json: {
        items: iterationShow.resources.map((entry) => ({ ...entry, tags: "", subject: "产品" })),
        total: 3, page: 1, page_size: 30, all_tags: [], all_subjects: ["产品"],
      },
    });
  });
  await page.goto(origin + '/shows/36/iterate?tab=reorganize');
  await page.getByRole('heading', { name: '版本迭代', exact: true }).waitFor();
  await page.getByText(/已选 3/).waitFor();
  const selectedIds = () => page.locator('[data-selected-resource-id]').evaluateAll(nodes => nodes.map(node => Number(node.dataset.selectedResourceId)));
  assert.deepEqual(await selectedIds(), [1, 2, 3]);

  const source = await page.locator('[data-selected-resource-id="1"]').boundingBox();
  const target = await page.locator('[data-selected-resource-id="3"]').boundingBox();
  await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
  await page.mouse.down();
  await page.mouse.move(target.x + target.width - 6, target.y + target.height / 2, { steps: 8 });
  await page.mouse.up();

  assert.deepEqual(await selectedIds(), [2, 3, 1]);
  await page.getByRole('button', { name: '保存播放顺序（不创建新版本）', exact: true }).waitFor();
});

test('creating a version asks for the change note in a dialog', async t => {
  const iterationShow = {
    id: 36, name: '迭代弹窗放映', owner_id: 1, owner: user, subject: '产品', tags: '', status: 'active',
    visibility_scope: 'public', management_scope: 'private', can_manage: true, is_standard: false,
    series_id: 'dialog', version_no: 1, version_count: 1, has_other_versions: false,
    created_at: stamp, updated_at: stamp, all_resource_ids: [1, 2, 3],
    resources: [1, 2, 3].map(id => ({
      id, name: ['第一页', '第二页', '第三页'][id - 1], version_no: 1, latest_version_no: 1,
      accessible: true, preview_url: null, original_preview_url: null, hidden: false,
    })),
  };
  const { page } = await fixture(t, { width: 1280, shows: [iterationShow] });
  let iterated = null;
  await page.route('**/api/shows/36/iterate', async route => {
    iterated = route.request().postDataJSON();
    return route.fulfill({ json: { show: iterationShow } });
  });

  await page.goto(origin + '/shows/36/iterate?tab=reorganize');
  await page.getByRole('heading', { name: '版本迭代', exact: true }).waitFor();
  await page.getByRole('button', { name: '移除 第三页', exact: true }).click();

  await page.getByRole('button', { name: '创建新版本并应用资源调整', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '创建新版本', exact: true });
  await dialog.waitFor();
  const confirm = dialog.getByRole('button', { name: '创建新版本', exact: true });
  assert.equal(await confirm.isDisabled(), true);

  await dialog.getByPlaceholder('说明本次新增、删除或升级的内容').fill('删除一页');
  assert.equal(await confirm.isDisabled(), false);
  await confirm.click();

  await page.waitForURL('**/shows/36');
  assert.equal(iterated?.change_note, '删除一页');
  assert.deepEqual(iterated?.resource_ids, [1, 2]);
});

test('download loads its own dialog without edit, deletion, batch-edit or detail requests', async t => {
  const { page, requests, chunks } = await fixture(t);
  await page.goto(origin + '/resources');
  await menu(page, '下载');
  await page.getByRole('dialog', { name: '选择下载格式' }).waitFor();
  assert.equal(requests.filter(r => r.p === '/api/resources/1').length, 0);
  assert.equal(chunks.filter(chunk => /\/ResourceDownloadDialog-/.test(chunk)).length, 1);
  assert.deepEqual(chunks.filter(chunk => /\/(?:Resource(?:Edit|Deletion|Preview)Dialog|BatchEditDialog)-/.test(chunk)), []);
});

test('deletion loads its own dialog and checks references after fetching version metadata', async t => {
  const { page, requests, chunks } = await fixture(t);
  await page.goto(origin + '/resources');
  await menu(page, '删除');
  const dialog = page.getByRole('dialog', { name: '删除素材', exact: true });
  await dialog.getByRole('button', { name: '确认删除', exact: true }).waitFor();
  assert.equal(requests.filter(r => r.p === '/api/resources/1').length, 1);
  assert.equal(requests.filter(r => r.p === '/api/resources/delete-preview').length, 1);
  assert.equal(chunks.filter(chunk => /\/ResourceDeletionDialog-/.test(chunk)).length, 1);
  assert.deepEqual(chunks.filter(chunk => /\/(?:Resource(?:Edit|Download|Preview)Dialog|BatchEditDialog)-/.test(chunk)), []);
});

test('edit fetches metadata alongside its chunk and cancelling suppresses a late dialog', async t => {
  const { page, requests } = await fixture(t);
  const chunkGate = gate();
  t.after(() => chunkGate.release());
  await page.route('**/assets/ResourceEditDialog-*.js', async route => { await chunkGate.promise; await route.continue(); });
  await page.goto(origin + '/resources');
  const detailResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/resources/1');
  await menu(page, '编辑');
  const waiting = page.getByRole('dialog', { name: '正在打开编辑窗口' });
  await waiting.waitFor();
  await detailResponse;
  assert.equal(requests.filter(r => r.p === '/api/resources/1').length, 1);
  const loaded = page.waitForResponse(response => /\/ResourceEditDialog-/.test(response.url()));
  await waiting.getByRole('button', { name: '取消', exact: true }).click();
  chunkGate.release();
  await loaded;
  await page.waitForTimeout(200);
  assert.equal(await page.getByRole('dialog').count(), 0);
  await menu(page, '编辑');
  await page.getByRole('dialog', { name: '编辑信息' }).waitFor();
});

test('batch edit and preview work as the first dialog action in list mode', async t => {
  const { page, chunks } = await fixture(t, { width: 1440 });
  await page.goto(origin + '/resources?s=' + encode({ ...explicitState, view: 'list' }));
  await page.getByRole('checkbox', { name: `选择素材 ${resource.name}`, exact: true }).click();
  await page.getByRole('button', { name: '批量编辑', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '批量编辑单页素材' });
  await dialog.waitFor();
  assert.equal(chunks.filter(chunk => /\/BatchEditDialog-/.test(chunk)).length, 1);
  assert.deepEqual(chunks.filter(chunk => /\/Resource(?:Edit|Download|Deletion|Preview)Dialog-/.test(chunk)), []);
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('button', { name: `放大查看 ${resource.name}` }).click();
  // The previous dialog can remain mounted during its exit animation.
  await page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: resource.name, exact: true }) }).waitFor();
  assert.equal(chunks.filter(chunk => /\/ResourcePreviewDialog-/.test(chunk)).length, 1);
});

test('batch edit changes the subject of selected resources', async t => {
  const { page, batchEdits } = await fixture(t, { width: 1440, subjectTags: ['产品', '市场'] });
  await page.goto(origin + '/resources?s=' + encode({ ...explicitState, view: 'list' }));
  await page.getByRole('checkbox', { name: `选择素材 ${resource.name}`, exact: true }).click();
  await page.getByRole('button', { name: '批量编辑', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '批量编辑单页素材' });
  await dialog.waitFor();
  const subjectSection = dialog.locator('#batch-subject').locator('xpath=ancestor::section');
  assert.match(await subjectSection.innerText(), /产品 1 项/);
  await dialog.locator('#batch-subject').click();
  const subjectSelect = subjectSection.getByRole('combobox');
  await subjectSelect.getByText('产品', { exact: true }).waitFor();
  await subjectSelect.click();
  await page.getByRole('option', { name: '市场', exact: true }).click();
  await dialog.getByRole('button', { name: '应用到 1 项', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(batchEdits, [{
    resource_ids: [1],
    fields: { subject: '市场' },
  }]);
});

test('a stalled list times out and a manual retry succeeds with one fresh request', { timeout: 30_000 }, async t => {
  const stalled = gate();
  t.after(() => stalled.release());
  let count = 0;
  const { page } = await fixture(t, { onList: async (route, query) => {
    count++;
    if (count === 1) await stalled.promise;
    await route.fulfill({ json: list(query) }).catch(() => {});
  } });
  const pending = page.waitForRequest(request => new URL(request.url()).pathname === '/api/resources');
  await page.goto(origin + '/resources');
  await pending;
  await page.getByRole('alert').filter({ hasText: '请求超时，请检查网络后重试' }).waitFor({ timeout: 15_000 });
  assert.equal(count, 1);
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await page.getByRole('button', { name: /更多操作$/ }).waitFor();
  assert.equal(count, 2);
  stalled.release();
});

test('changing filters cancels the previous request and ignores its late result', async t => {
  const stalled = gate();
  t.after(() => stalled.release());
  const { page } = await fixture(t, { onList: async (route, query) => {
    if (query.search === '旧筛选') await stalled.promise;
    await route.fulfill({ json: list(query, query.search || resource.name) }).catch(() => {});
  } });
  await page.goto(origin + '/resources');
  await page.getByRole('button', { name: /更多操作$/ }).waitFor();
  await page.getByRole('button', { name: /^筛选/ }).click();
  const dialog = page.getByRole('dialog');
  const pending = page.waitForRequest(request => new URL(request.url()).searchParams.get('search') === '旧筛选');
  await dialog.getByPlaceholder('搜索标题、关键词').fill('旧筛选');
  await pending;
  const cancelled = page.waitForEvent('requestfailed', { predicate: request => new URL(request.url()).searchParams.get('search') === '旧筛选' });
  await dialog.getByPlaceholder('搜索标题、关键词').fill('新筛选');
  await cancelled;
  await dialog.getByRole('button', { name: '查看结果', exact: true }).click();
  await page.getByText('新筛选', { exact: true }).waitFor();
  stalled.release();
  await page.waitForTimeout(200);
  assert.equal(await page.getByText('旧筛选', { exact: true }).count(), 0);
});

for (const scenario of [
  { path: '/shows', title: '筛选放映', placeholder: '搜索标题、关键词', serverSearch: true },
  { path: '/manage/shows', title: '筛选放映', placeholder: '搜索标题、关键词', serverSearch: true },
  { path: '/templates', title: '筛选模板', placeholder: '搜索模板、主体、系列', serverSearch: false },
]) {
  test(`mobile search and filters share one modal on ${scenario.path}`, async t => {
    const { page } = await fixture(t, { width: 390 });
    await page.goto(origin + scenario.path);
    const trigger = page.getByRole('button', { name: /^筛选/ });
    await trigger.waitFor();
    await trigger.click();
    const dialog = page.getByRole('dialog');
    await dialog.waitFor();
    assert.equal(await dialog.getByRole('heading', { name: scenario.title, exact: true }).isVisible(), true);
    const search = dialog.getByPlaceholder(scenario.placeholder);
    await search.waitFor();
    if (scenario.serverSearch) {
      const pending = page.waitForRequest(request => new URL(request.url()).searchParams.get('search') === '移动筛选');
      await search.fill('移动筛选');
      await pending;
    } else {
      await search.fill('移动筛选');
      assert.equal(await search.inputValue(), '移动筛选');
    }
    await dialog.getByRole('button', { name: '查看结果', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
  });
}

test('tagging tasks expose the target, apply dialog and task detail', async (t) => {
  const task = {
    id: 201,
    task_type: 'ai_tagging',
    status: 'completed',
    owner_id: 1,
    owner: user,
    progress: 1,
    total: 1,
    message: '',
    result_data: {
      target_type: 'resource', target_id: 1,
      connection_name: '视觉模型', model: 'vision-a',
      suggested_tags: ['精选', '对外'], existing_tags: [],
      tags_applied: false,
    },
    params: {
      target_type: 'resource', target_id: 1, target_name: '产品封面',
      target_detail_token: 'a'.repeat(32), target_deleted: false,
      connection_name: '视觉模型', model: 'vision-a',
    },
    created_at: stamp, updated_at: stamp, completed_at: stamp,
  };
  const { page } = await fixture(t, { width: 1440, tasks: [task] });
  await page.goto(origin + '/manage/tasks?tab=tagging');
  await page.getByRole('tab', { name: /标注任务/ }).waitFor();
  await page.getByText('产品封面', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: /应用建议/ }).isVisible(), true);

  await page.getByRole('button', { name: /应用建议/ }).click();
  const applyDialog = page.getByRole('dialog', { name: /应用标注建议/ });
  await applyDialog.waitFor();
  await applyDialog.getByText('对外', { exact: true }).waitFor();
  assert.ok(await applyDialog.getByText('对外', { exact: true }).isVisible());
  const applyRequest = page.waitForRequest((request) => request.method() === 'POST'
    && new URL(request.url()).pathname === '/api/ai-tagging/tasks/201/apply');
  await applyDialog.getByRole('button', { name: /写入 2 个标签/ }).click();
  await applyRequest;
  await applyDialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: /查看任务 #201 详情/ }).click();
  const detail = page.getByRole('dialog');
  await detail.waitFor();
  assert.ok(await detail.getByRole('heading', { name: '产品封面' }).isVisible());
  assert.ok(await detail.getByText('建议标签', { exact: true }).isVisible());
});

test('system admins can switch and retain the material-library browsing scope', async (t) => {
  const { page, requests, libraryVisibilitySaves } = await fixture(t, { width: 1024 });
  await page.goto(origin + '/resources');
  await page.getByRole('button', { name: /浏览范围：与我可见的一致/ }).waitFor();
  assert.ok(requests.some((request) => request.p === '/api/resources' && request.query.library === 'true'));

  await page.getByRole('button', { name: /用户菜单/ }).click();
  await page.getByRole('menuitem', { name: /素材浏览范围/ }).click();
  const dialog = page.getByRole('dialog', { name: '素材浏览范围' });
  await dialog.waitFor();
  assert.equal(await dialog.getByRole('radio', { name: /与我可见的一致/ }).isChecked(), true);
  await dialog.getByRole('radio', { name: /管理员全部内容/ }).check();

  const refreshedList = page.waitForRequest((request) =>
    new URL(request.url()).pathname === '/api/resources'
    && new URL(request.url()).searchParams.get('library') === 'true');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await refreshedList;
  assert.deepEqual(libraryVisibilitySaves, ['all']);
  await page.getByRole('button', { name: /浏览范围：管理员全部内容/ }).waitFor();

  // Reloading gets the saved account value from the server, not local storage.
  await page.reload();
  await page.getByRole('button', { name: /浏览范围：管理员全部内容/ }).waitFor();
});

test('non-admin users cannot see or request the administrator browsing scope', async (t) => {
  const { page, requests } = await fixture(t, {
    width: 1024,
    currentUser: { ...user, id: 2, username: 'member', name: '普通用户', role: 'user' },
  });
  await page.goto(origin + '/resources');
  await page.getByRole('heading', { name: '单页素材', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: /浏览范围/ }).count(), 0);
  await page.getByRole('button', { name: /用户菜单/ }).click();
  assert.equal(await page.getByRole('menuitem', { name: /素材浏览范围/ }).count(), 0);
  assert.equal(requests.some((request) => request.p === '/api/user/library-visibility'), false);
});

test('operations admins can switch the material-library browsing scope', async (t) => {
  const { page, libraryVisibilitySaves } = await fixture(t, {
    width: 1024,
    currentUser: { ...user, id: 3, username: 'operator', name: '运营管理员', role: 'admin' },
  });
  await page.goto(origin + '/resources');
  await page.getByRole('button', { name: /浏览范围：与我可见的一致/ }).waitFor();
  await page.getByRole('button', { name: /用户菜单/ }).click();
  await page.getByRole('menuitem', { name: /素材浏览范围/ }).click();
  const dialog = page.getByRole('dialog', { name: '素材浏览范围' });
  await dialog.waitFor();
  await dialog.getByRole('radio', { name: /管理员全部内容/ }).check();
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(libraryVisibilitySaves, ['all']);
  await page.getByRole('button', { name: /浏览范围：管理员全部内容/ }).waitFor();
});
