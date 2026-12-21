// Built-route coverage for merging new uploads into a show's next version:
// metadata inheritance, duplicate checks, automatic publishing and recovery.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { launchBrowser } from "./helpers/browser.mjs";

const dist = fileURLToPath(new URL("../../app/static/dist/", import.meta.url));
const importSessionId = "c".repeat(32);
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJ1sAAAAASUVORK5CYII=", "base64");
const stamp = "2026-10-03T00:00:00Z";
const user = { id: 1, username: "owner", name: "负责人", role: "admin", session_version: 1 };
const resource5 = {
  id: 5, name: "新增页面", subject: "产品", status: "正常", tags: "",
  current_version: 1, can_manage: true, created_at: stamp, updated_at: stamp,
  preview_url: null,
};
const pages = [
  { id: 1, accessible: true, name: "封面", hidden: false, version_no: 1, latest_version_no: 1, preview_url: null, original_preview_url: null },
  { id: 2, accessible: true, name: "方案", hidden: false, version_no: 1, latest_version_no: 1, preview_url: null, original_preview_url: null },
];
const target = {
  id: 7, name: "年度汇报", owner_id: 1, owner: user, subject: "产品", tags: "精选,对外",
  status: "正常", visibility_scope: "public", management_scope: "private", is_standard: false,
  can_manage: true, series_id: "annual-report", version_no: 2, latest_version_no: 2,
  version_count: 2, has_other_versions: true, resources: pages, all_resource_ids: [1, 2],
  created_at: stamp, updated_at: stamp,
};

let browser, server, origin;
before(async () => {
  server = http.createServer(async (request, response) => {
    const pathname = new URL(request.url, "http://localhost").pathname;
    const file = pathname === "/" ? "index.html" : pathname.slice(1);
    try {
      const body = await readFile(path.join(dist, file));
      response.setHeader("Content-Type", file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css" : file.endsWith(".svg") ? "image/svg+xml" : "text/html");
      response.end(body);
    } catch {
      response.setHeader("Content-Type", "text/html");
      response.end(await readFile(path.join(dist, "index.html")));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await launchBrowser();
});
after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

async function fixture(t, options = {}) {
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1440, height: 1020 } });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const calls = { iterate: [], merge: [], shows: [], uploads: [], commits: [], duplicates: 0 };
  let conflict = options.conflict ?? false;
  let rendered = false;
  const published = {
    ...target, id: 19, name: "年度汇报 · 秋季", version_no: 3, latest_version_no: 3,
    version_count: 3, resources: [pages[0], pages[1], {
      ...pages[0], id: 5, name: "新增页面",
    }], all_resource_ids: [1, 2, 5],
  };

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const pathname = url.pathname;
    const json = (body, status = 200) => route.fulfill({ status, json: body });
    if (pathname === "/api/me") return json({ user });
    if (pathname === "/api/version") return json({ commit: "test", updated_at: stamp });
    if (pathname === "/api/user/preferences") return json({ preferences: {} });
    if (pathname === "/api/config") return json({ site_name: "Slide Flow", tag_defaults: {}, resource_custom_tags: false, user_custom_tags: false });
    if (pathname === "/api/fonts") return json({ fonts: [{ id: 1, family: "Arial" }] });
    if (/^\/api\/(subject|status)-tags$/.test(pathname)) {
      const values = pathname.includes("subject") ? ["产品"] : ["正常"];
      return json({ groups: [{ category: "default", tags: values.map((name, index) => ({ id: index + 1, name, label: name, sort_order: index })) }], can_create: false });
    }
    if (pathname === "/api/user-tags") return json({ groups: [], can_create: false });
    if (pathname === "/api/users/options") return json({ users: [] });
    if (pathname === "/api/resources/pick") return json({ items: [resource5], total: 1, page: 1, page_size: 30, all_tags: [], all_subjects: [] });
    if (pathname === "/api/resources/ids" || pathname === "/api/resources/pick-ids") return json({ ids: [1, 2, 5] });
    if (pathname === "/api/resources/5") return json({ resource: resource5 });
    if (pathname === "/api/shows" && request.method() === "GET") {
      const excludeId = Number(url.searchParams.get("exclude_id") || 0);
      const excludeSeries = url.searchParams.get("exclude_series_id") || "";
      const items = (options.existingSource ? [target, options.existingSource] : [target]).filter((show) => (
        show.id !== excludeId && (!excludeSeries || show.series_id !== excludeSeries)
      ));
      return json({ items, total: items.length, page: 1, page_size: 12, all_tags: [], all_subjects: ["产品"] });
    }
    if (pathname === "/api/shows" && request.method() === "POST") {
      calls.shows.push(request.postDataJSON());
      return json({ show: { ...target, id: 31, name: calls.shows.at(-1).name, version_no: 1, latest_version_no: 1 } });
    }
    if (pathname === "/api/shows/7" && url.searchParams.get("version") === "latest" && options.latestAfterConflict) {
      return json({ show: options.latestAfterConflict });
    }
    if (pathname === "/api/shows/7" || pathname === "/api/shows/19") {
      return json({
        show: pathname.endsWith("/19") ? published
          : options.oldVersionForIteration ? { ...target, version_no: 1, latest_version_no: 2 } : target,
      });
    }
    if (pathname === "/api/shows/22") return json({ show: options.latestAfterConflict });
    if (pathname === "/api/shows/7/versions") return json({ versions: [{ id: 7, version_no: 2, name: target.name, change_note: "", resource_count: 2, created_at: stamp, owner: user }], current_version_no: 2 });
    if (pathname === "/api/shows/7/check-updates" || pathname === "/api/shows/19/check-updates") return json({ updates: [] });
    if (pathname === "/api/shows/7/merge") {
      calls.merge.push(request.postDataJSON());
      return json({ detail: "上传路径不应调用合并" }, 500);
    }
    if (pathname === "/api/shows/7/iterate") {
      calls.iterate.push(request.postDataJSON());
      if (conflict) return json({ detail: "放映已有新版本，请重新载入后再发布" }, 409);
      return json({ show: published });
    }
    if (pathname === "/api/tasks/split-import") {
      calls.uploads.push({ form: request.postData() });
      return json({ task_id: 101, session_id: importSessionId });
    }
    if (pathname === "/api/tasks/101") {
      return json({
        id: 101, task_type: "batch_split_import", status: "pending", progress: 0, upload_progress: 100,
        total: 1, message: "等待确认字体", error_message: null, result_data: null,
        params: {
          session_id: importSessionId, file_name: "new-content.pptx", name_prefix: "新页面导入",
          subject: "产品", status: "正常", visibility_scope: "public", visible_user_ids: "[]",
          visible_user_tags: "[]", management_scope: "private", manage_user_ids: "[]",
          manage_user_tags: "[]", remark_html: "", slide_count: 1, source_slide_count: 1,
          fonts: ["Arial"], missing_fonts: [], preview_status: rendered ? "ready" : "pending",
          workflow_state: rendered ? "awaiting_confirmation" : "awaiting_fonts", render_completed: rendered ? 1 : 0, render_total: 1, preview_error: null,
        },
      });
    }
    if (pathname === `/api/resource-import/${importSessionId}/previews`) {
      rendered = true;
      return route.fulfill({
        contentType: "application/x-ndjson; charset=utf-8",
        body: [
          { type: "started", total: 1, message: "已提交图片渲染任务" },
          { type: "page", index: 0, preview_url: `/api/resource-import/${importSessionId}/preview/0` },
          { type: "completed", preview_status: "ready", preview_count: 1 },
        ].map((event) => JSON.stringify(event)).join("\n") + "\n",
      });
    }
    if (pathname === `/api/resource-import/${importSessionId}/preview/0`) return route.fulfill({ contentType: "image/png", body: png });
    if (pathname === `/api/resource-import/${importSessionId}/duplicates`) {
      calls.duplicates += 1;
      return json({ status: "ready", total: 0, checked: 0, remaining: 0, items: [] });
    }
    if (pathname === `/api/resource-import/${importSessionId}/commit`) {
      calls.commits.push(request.postDataJSON());
      if (options.commitDelayMs) await new Promise((resolve) => setTimeout(resolve, options.commitDelayMs));
      return json({ created: 1, resource_ids: [5], resource_versions: [1] });
    }
    if (pathname === `/api/resource-import/${importSessionId}` && request.method() === "DELETE") return json({ ok: true });
    return json({ items: [], users: [], groups: [], tags: [], shows: [], pins: [], notifications: [], reminders: [], resources: [] });
  });
  return { page, calls, setConflict: (value) => { conflict = value; } };
}

async function waitForValue(locator, expected) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await locator.inputValue() === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.equal(await locator.inputValue(), expected);
}

async function waitForEnabled(locator) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await locator.isEnabled()) return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.equal(await locator.isEnabled(), true, "control should become enabled");
}

async function openMergeDialog(page, source) {
  await page.goto(`${origin}/shows/7`);
  await page.getByRole("button", { name: "版本迭代", exact: true }).click();
  await page.getByRole("heading", { name: "版本迭代", exact: true }).waitFor();
  await page.getByRole("button", { name: source === "upload" ? /^上传新文件/ : /^从已有放映选择/ }).click();
  if (source === "upload") await page.getByRole("button", { name: /上传新的 PPT 文件/ }).waitFor();
  else await page.getByLabel("搜索来源放映", { exact: true }).waitFor();
  assert.equal(await page.getByRole("dialog").count(), 0,
    "replacement must continue inline in the version iteration page");
  assert.equal(await page.getByRole("group", { name: "合并来源" }).count(), 0,
    "the dialog must continue with the source already chosen on the iteration page");
}

async function openMergeUpload(page, note = "用新 PPT 替换现有内容") {
  await openMergeDialog(page, "upload");
  await page.locator("#show-merge-name").fill("年度汇报 · 秋季");
  await page.locator("#show-merge-note").fill(note);
  await page.getByRole("button", { name: "下一步：上传文件", exact: true }).click();
  await page.waitForURL(/\/resources\/import\?merge_target=7$/);
  await page.getByRole("heading", { name: "上传新文件", exact: true }).waitFor();
}

async function fillOnePageUpload(page) {
  await page.getByLabel("选择 PPT 文件", { exact: true }).setInputFiles({
    name: "new-content.pptx",
    mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    buffer: Buffer.from("mocked PPTX"),
  });
  await page.locator("#import-name").fill("新页面导入");
  await page.locator("#import-subject").click();
  await page.getByRole("option", { name: "产品", exact: true }).click();
  await page.locator("#import-status").click();
  await page.getByRole("option", { name: "正常", exact: true }).click();
  await page.locator("#import-visibility").click();
  await page.getByRole("option", { name: "公开（全体可见）", exact: true }).click();
  await page.locator("#import-management").click();
  await page.getByRole("option", { name: "仅自己", exact: true }).last().click();
}

async function reachConfirmStepAfterUpload(page) {
  await page.getByRole("button", { name: "创建上传任务", exact: true }).click();
  await page.getByText("字体检测通过，请确认后继续。", { exact: true }).waitFor();
  await page.getByRole("button", { name: "字体已确认，下一步", exact: true }).click();
  await page.getByAltText("第 1 页预览", { exact: true }).waitFor();
  await page.getByText("共 1 页，已生成 1 页、已加载 1 张。", { exact: true }).waitFor();
  const previewNext = page.getByRole("button", { name: "图片已确认，下一步", exact: true });
  await waitForEnabled(previewNext);
  await previewNext.click();
  await page.getByRole("heading", { name: "4. 重复检查", exact: true }).waitFor();
  await page.getByRole("button", { name: "下一步：确认导入", exact: true }).click();
  await page.getByRole("heading", { name: "5. 确认导入", exact: true }).waitFor();
}

test("creation is new-only and merge upload goes straight to the single-page import flow", async (t) => {
  const { page, calls } = await fixture(t);
  await page.goto(`${origin}/manage/shows/new`);
  await page.getByRole("heading", { name: "创建放映", exact: true }).waitFor();
  assert.equal(await page.getByRole("group", { name: "创建方式" }).count(), 0);
  assert.equal(await page.getByText("迭代已有放映", { exact: true }).count(), 0);

  await page.goto(`${origin}/shows/7`);
  assert.equal(await page.getByRole("button", { name: "合并放映", exact: true }).count(), 0,
    "merge should be entered from the unified version iteration workspace");
  await openMergeDialog(page, "upload");
  assert.equal(await page.getByText(/我确认删除来源放映/).count(), 0,
    "uploading new content must not show the destructive merge confirmation");
  const next = page.getByRole("button", { name: "下一步：上传文件", exact: true });
  assert.equal(await next.isDisabled(), true, "a change note is required before leaving the merge dialog");
  await page.locator("#show-merge-name").fill("年度汇报 · 秋季");
  await page.locator("#show-merge-note").fill("用新 PPT 替换现有内容");
  await next.click();

  await page.waitForURL(/\/resources\/import\?merge_target=7$/);
  await page.getByRole("heading", { name: "上传新文件", exact: true }).waitFor();
  await page.getByRole("navigation", { name: "素材导入步骤" }).waitFor();
  assert.equal(await page.getByRole("navigation", { name: "素材导入步骤" }).getByRole("listitem").count(), 5);
  assert.equal(await page.getByRole("heading", { name: "版本信息", exact: true }).count(), 0);
  assert.equal(calls.merge.length, 0);
  assert.equal(calls.iterate.length, 0);
});

test("existing-show picker keeps only the filter row and card grid, then confirms from the selected card", async (t) => {
  const source = {
    ...target, id: 22, name: "来源放映", series_id: "other-series", version_no: 5,
    latest_version_no: 5, version_count: 2, resources: pages, all_resource_ids: [1, 2],
  };
  const { page } = await fixture(t, { existingSource: source });
  await page.goto(`${origin}/shows/7`);
  await page.getByRole("button", { name: "版本迭代", exact: true }).click();
  await page.getByRole("heading", { name: "版本迭代", exact: true }).waitFor();
  await page.getByRole("button", { name: /^从已有放映选择/ }).click();
  const filterInput = page.getByLabel("搜索来源放映", { exact: true });
  await filterInput.waitFor();
  await page.getByText("状态", { exact: true }).waitFor();
  await page.getByText("主体", { exact: true }).waitFor();
  await page.getByText("共 1 份来源", { exact: true }).waitFor();
  await page.getByRole("button", { name: /^排序/ }).waitFor();
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.equal(await page.getByText("已选来源", { exact: true }).count(), 0,
    "the existing-show picker should not have a selected-source sidebar");
  await page.getByRole("group", { name: "来源放映" }).getByRole("button").filter({ hasText: "来源放映" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("heading", { name: "确认引入《来源放映》", exact: true }).waitFor();
  await dialog.getByLabel("变更说明", { exact: false }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "确认合并并删除来源放映", exact: true }).isDisabled(), true);
});

test("merge and upload fields survive tab switches and cancel returns to iteration instead of leaving it", async (t) => {
  const { page } = await fixture(t);
  await page.goto(`${origin}/shows/7/iterate`);
  await page.getByRole("heading", { name: "版本迭代", exact: true }).waitFor();
  await page.getByRole("button", { name: /^上传新文件/ }).click();
  await page.locator("#show-merge-note").fill("保留这段版本说明");
  await page.getByRole("button", { name: /^组织页面/ }).click();
  await page.getByRole("button", { name: /^上传新文件/ }).click();
  assert.equal(await page.locator("#show-merge-note").inputValue(), "保留这段版本说明");
  await page.getByRole("button", { name: "取消", exact: true }).click();
  assert.match(page.url(), /\/shows\/7\/iterate$/);
  assert.equal(await page.getByRole("button", { name: /^资源升级/ }).getAttribute("aria-current"), "true");
});

test("replacement tabs are disabled when iterating an older version", async (t) => {
  const { page } = await fixture(t, { oldVersionForIteration: true });
  await page.goto(`${origin}/shows/7/iterate`);
  await page.getByRole("heading", { name: "版本迭代", exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: /^从已有放映选择/ }).isDisabled(), true);
  assert.equal(await page.getByRole("button", { name: /^上传新文件/ }).isDisabled(), true);
  assert.equal(await page.getByRole("button", { name: /^资源升级/ }).isEnabled(), true);
});

test("merge upload pre-fills material metadata from the target show and keeps it after choosing a file", async (t) => {
  const { page } = await fixture(t);
  await openMergeUpload(page);
  const name = page.locator("#import-name");
  await waitForValue(name, "年度汇报");
  assert.match(await page.locator("#import-subject").innerText(), /产品/);
  assert.match(await page.locator("#import-status").innerText(), /正常/);
  assert.match(await page.locator("#import-visibility").innerText(), /公开（全体可见）/);
  assert.match(await page.locator("#import-management").innerText(), /仅自己/);
  await page.getByText("精选", { exact: true }).first().waitFor();
  await page.getByLabel("选择 PPT 文件", { exact: true }).setInputFiles({
    name: "另一个文件名.pptx",
    mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    buffer: Buffer.from("mocked PPTX"),
  });
  await page.getByText("另一个文件名.pptx", { exact: true }).first().waitFor();
  assert.equal(await name.inputValue(), "年度汇报", "choosing a file must not replace the inherited material name");
});

test("confirm import automatically publishes the imported pages as the selected show's next version", async (t) => {
  const { page, calls } = await fixture(t, { commitDelayMs: 800 });
  await openMergeUpload(page, "用新 PPT 替换现有内容");
  await fillOnePageUpload(page);
  await reachConfirmStepAfterUpload(page);

  const stepNav = page.getByRole("navigation", { name: "素材导入步骤" });
  assert.equal(await stepNav.getByRole("listitem").count(), 5);
  await page.getByText("确认后将自动发布到《年度汇报》v3", { exact: true }).waitFor();
  await page.getByText("年度汇报 · 秋季", { exact: true }).waitFor();
  await page.getByText("用新 PPT 替换现有内容", { exact: true }).waitFor();
  assert.equal(await page.getByText("同时创建放映素材", { exact: true }).count(), 0);
  await page.getByRole("button", { name: "确认导入并发布新版本", exact: true }).click();
  await page.getByText("正在导入页面并发布新版本，请稍候…", { exact: true }).waitFor();
  assert.equal(await page.getByText(/暂时无法提交/).count(), 0, "an active commit is progress, not a blocking error");
  assert.equal(await page.getByText(/临时会话剩余/).count(), 0, "hide the countdown while the committed import is already running");

  await page.waitForURL(/\/shows\/19$/);
  assert.equal(calls.merge.length, 0, "upload replacement must never call the destructive merge endpoint");
  assert.ok(calls.duplicates > 0, "upload replacement must run the normal duplicate check");
  assert.equal(calls.commits.length, 1);
  assert.equal(calls.shows.length, 0, "the import must not create a separate show in addition to the target version");
  assert.equal(calls.iterate.length, 1);
  assert.deepEqual(calls.iterate[0].resource_ids, [5]);
  assert.deepEqual(calls.iterate[0].page_versions, [1]);
  assert.equal(calls.iterate[0].name, "年度汇报 · 秋季");
  assert.equal(calls.iterate[0].change_note, "用新 PPT 替换现有内容");
  assert.equal(calls.iterate[0].expected_latest_version_no, 2);
  assert.equal(await page.evaluate(() => sessionStorage.getItem("slide-flow.show-merge-import.7")), null);
});

test("a failed publish keeps imported pages and offers retry without re-importing", async (t) => {
  const { page, calls } = await fixture(t, { conflict: true });
  await openMergeUpload(page);
  await fillOnePageUpload(page);
  await reachConfirmStepAfterUpload(page);
  await page.getByRole("button", { name: "确认导入并发布新版本", exact: true }).click();

  await page.getByText("页面已导入，但发布新版本失败：放映已有新版本，请重新载入后再发布", { exact: true }).waitFor();
  await page.getByRole("button", { name: "重试发布新版本", exact: true }).waitFor();
  assert.equal(calls.commits.length, 1, "publish failure must not repeat the page import");
  assert.equal(calls.iterate.length, 1);
  assert.match(page.url(), /\/resources\/import\?merge_target=7/);
  const pending = await page.evaluate(() => JSON.parse(sessionStorage.getItem("slide-flow.show-merge-import.7") ?? "{}").pendingPublication);
  assert.deepEqual(pending, { resourceIds: [5], pageVersions: [1] });

  await page.reload();
  await page.getByRole("heading", { name: "页面已导入，尚待发布新版本", exact: true }).waitFor();
  await page.getByRole("button", { name: "继续发布新版本", exact: true }).waitFor();
  assert.equal(calls.commits.length, 1, "refresh recovery must not repeat the saved import");
});
