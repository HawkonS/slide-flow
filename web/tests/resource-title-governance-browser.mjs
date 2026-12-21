// Built-route coverage for the single-page governance menu and title review.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { launchBrowser } from "./helpers/browser.mjs";

const dist = fileURLToPath(new URL("../../app/static/dist/", import.meta.url));
const stamp = "2026-12-21T00:00:00Z";
const user = { id: 1, username: "owner", name: "负责人", role: "system_admin", session_version: 1 };
const item = (overrides = {}) => ({
  resource_id: 1, current_name: "测试_01", extracted_title: "新标题一", status: "would_rename",
  flags: [], needs_review: false, current_version_no: 1, message: "", decision: "pending",
  confirmed_name: null, decided_at: null, applied_name: null, applied_at: null,
  preview_url: "/api/test-preview.svg", original_preview_url: "/api/test-preview.svg",
  ...overrides,
});
const readyRun = {
  id: 99, status: "ready", total: 3, completed: 3, summary: {}, error_message: "",
  created_at: stamp, updated_at: stamp, finished_at: stamp,
  items: [
    item(),
    item({ resource_id: 2, current_name: "测试_02", extracted_title: "谢谢聆听", flags: ["generic_title"], needs_review: true, decision: "pending", confirmed_name: null, decided_at: null }),
    item({ resource_id: 3, current_name: "原名", extracted_title: "原名", status: "same", decision: "pending", confirmed_name: null, decided_at: null }),
  ],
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

async function fixture(t, initialRun, templateOptions = {}) {
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1440, height: 1000 } });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  let run = initialRun;
  const calls = { starts: 0, applies: 0, applyBodies: [], bulkConfirms: 0, bulk: [], decisions: [], rebuildPreviews: [], rebuildCommits: [], titleCorrections: [], titleCorrectionCommits: [], templateQueries: [] };
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    const json = (body, status = 200) => route.fulfill({ status, json: body });
    if (pathname === "/api/me") return json({ user });
    if (pathname === "/api/version") return json({ commit: "test", updated_at: stamp });
    if (pathname === "/api/user/preferences") return json({ preferences: {} });
    if (pathname === "/api/config") return json({ site_name: "Slide Flow", tag_defaults: {}, resource_custom_tags: false, user_custom_tags: false });
    if (/^\/api\/(subject|status|user|resource)-tags$/.test(pathname)) return json({ groups: [], tags: [], can_create: false });
    if (pathname === "/api/users/options") return json({ users: [] });
    if (pathname === "/api/test-preview.svg") {
      return route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#dbeafe"/><text x="30" y="95" font-size="24">Slide Preview</text></svg>' });
    }
    if (pathname === "/api/templates") {
      if (templateOptions.many) {
        const params = new URL(request.url()).searchParams;
        const page = Number(params.get("page") || 1);
        const pageSize = Number(params.get("page_size") || 12);
        const all = Array.from({ length: 25 }, (_, index) => ({
          id: 100 + index, name: `标准模板 ${index + 1}`, subject: "产品", series: "标准",
          platform: "wps", ratio: "16:9", preview_url: "/api/test-preview.svg",
        }));
        calls.templateQueries.push({ page, pageSize, search: params.get("search") || "", subject: params.get("subject") || "", series: params.get("series") || "" });
        return json({ items: all.slice((page - 1) * pageSize, page * pageSize), total: all.length, page, page_size: pageSize, all_subjects: ["产品"], all_series: ["标准"] });
      }
      return json({ items: [
        { id: 11, name: "标准内容页", subject: "产品", series: "标准", platform: "wps", ratio: "16:9", preview_url: "/api/test-preview.svg" },
        { id: 12, name: "标准章节页", subject: "产品", series: "标准", platform: "wps", ratio: "16:9", preview_url: "/api/test-preview.svg" },
      ] });
    }
    const rebuildPreview = pathname.match(/^\/api\/resources\/(\d+)\/title-sync\/preview$/);
    if (rebuildPreview && request.method() === "POST") {
      const body = request.postDataJSON();
      const resourceId = Number(rebuildPreview[1]);
      if (!body.rebuild_from_template && body.template_id) {
        calls.titleCorrections.push({ resourceId, ...body });
        return json({ supported: true, session_id: `correct-${resourceId}`, old_title: "自动识别到的旧标题", new_title: body.name, base_version_no: 1, template_id: body.template_id });
      }
      calls.rebuildPreviews.push({ resourceId, ...body });
      return json({ supported: true, session_id: `rebuild-${resourceId}`, old_title: "", new_title: body.name, base_version_no: 1, template_id: body.template_id });
    }
    const correctionRender = pathname.match(/^\/api\/resource-import\/correct-(\d+)\/previews$/);
    if (correctionRender) {
      return route.fulfill({
        contentType: "application/x-ndjson; charset=utf-8",
        body: [
          { type: "started", total: 1 },
          { type: "page", index: 0, preview_url: `/api/resource-import/correct-${correctionRender[1]}/preview/0` },
          { type: "completed", preview_status: "ready", preview_count: 1 },
        ].map((event) => JSON.stringify(event)).join("\n") + "\n",
      });
    }
    if (/^\/api\/resource-import\/correct-\d+\/preview\/0$/.test(pathname)) {
      return route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#fef3c7"/><text x="30" y="95" font-size="24">Corrected Page</text></svg>' });
    }
    const correctionCommit = pathname.match(/^\/api\/resources\/(\d+)\/title-sync\/correct-(\d+)\/commit-title$/);
    if (correctionCommit && request.method() === "POST") {
      const resourceId = Number(correctionCommit[1]);
      calls.titleCorrectionCommits.push(resourceId);
      const correctedName = [...calls.titleCorrections].reverse().find((entry) => entry.resourceId === resourceId)?.name;
      if (run?.status === "ready" && correctedName) {
        run = {
          ...run,
          items: run.items.map((row) => row.resource_id === resourceId ? {
            ...row,
            current_name: correctedName,
            extracted_title: correctedName,
            status: "same",
            flags: [],
            needs_review: false,
            current_version_no: row.current_version_no + 1,
            decision: "confirmed",
            confirmed_name: correctedName,
            decided_at: stamp,
            applied_name: correctedName,
            applied_at: stamp,
          } : row),
        };
      }
      return json({ resource_id: resourceId, version_no: 2 });
    }
    const rebuildRender = pathname.match(/^\/api\/resource-import\/rebuild-(\d+)\/previews$/);
    if (rebuildRender) {
      return route.fulfill({
        contentType: "application/x-ndjson; charset=utf-8",
        body: [
          { type: "started", total: 1 },
          { type: "page", index: 0, preview_url: `/api/resource-import/rebuild-${rebuildRender[1]}/preview/0` },
          { type: "completed", preview_status: "ready", preview_count: 1 },
        ].map((event) => JSON.stringify(event)).join("\n") + "\n",
      });
    }
    if (/^\/api\/resource-import\/rebuild-\d+\/preview\/0$/.test(pathname)) {
      return route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#dcfce7"/><text x="30" y="95" font-size="24">Rebuilt Page</text></svg>' });
    }
    const rebuildCommit = pathname.match(/^\/api\/resources\/(\d+)\/title-sync\/rebuild-(\d+)\/commit-rebuild$/);
    if (rebuildCommit && request.method() === "POST") {
      const resourceId = Number(rebuildCommit[1]);
      calls.rebuildCommits.push(resourceId);
      const rebuiltName = [...calls.rebuildPreviews].reverse().find((entry) => entry.resourceId === resourceId)?.name;
      if (run?.status === "ready" && rebuiltName) {
        run = {
          ...run,
          items: run.items.map((row) => row.resource_id === resourceId ? {
            ...row,
            current_name: rebuiltName,
            extracted_title: rebuiltName,
            status: "same",
            flags: [],
            needs_review: false,
            current_version_no: row.current_version_no + 1,
            decision: "confirmed",
            confirmed_name: rebuiltName,
            decided_at: stamp,
            applied_name: rebuiltName,
            applied_at: stamp,
          } : row),
        };
      }
      return json({ resource_id: resourceId, version_no: 2 });
    }
    if (pathname === "/api/resources" || pathname === "/api/resources/pick") return json({ items: [], total: 0, page: 1, page_size: 20, all_tags: [], all_subjects: [] });
    if (pathname === "/api/resources/ids" || pathname === "/api/resources/pick-ids") return json({ ids: [] });
    if (pathname === "/api/resource-governance/title-runs/latest") {
      if (run?.status === "queued") run = readyRun;
      return json({ run });
    }
    if (pathname === "/api/resource-governance/title-runs/99/items/bulk") {
      const body = request.postDataJSON();
      calls.bulk.push(body);
      const changes = new Map(body.items.map((entry) => [entry.resource_id, entry]));
      run = {
        ...(run ?? readyRun),
        items: (run ?? readyRun).items.map((row) => {
          const change = changes.get(row.resource_id);
          if (!change) return row;
          return body.action === "confirm"
            ? { ...row, decision: "confirmed", confirmed_name: change.name }
            : { ...row, decision: "ignored", confirmed_name: null };
        }),
      };
      return json({ run });
    }
    if (pathname === "/api/resource-governance/title-runs" && request.method() === "POST") {
      calls.starts += 1;
      run = { ...readyRun, status: "queued", completed: 0, items: [] };
      return json({ run }, 202);
    }
    if (pathname === "/api/resource-governance/title-runs/99/apply") {
      const body = request.postDataJSON();
      const requested = new Set(body.resource_ids ?? []);
      calls.applies += 1;
      calls.applyBodies.push(body);
      run = {
        ...(run ?? readyRun),
        items: (run ?? readyRun).items.map((row) => row.decision === "confirmed" && !row.applied_at && requested.has(row.resource_id)
          ? { ...row, applied_name: row.confirmed_name || row.extracted_title, applied_at: stamp } : row),
      };
      return json({ applied: run.items.filter((row) => row.applied_at).map((row) => row.resource_id), run });
    }
    if (pathname === "/api/resource-governance/title-runs/99/confirm-unflagged") {
      calls.bulkConfirms += 1;
      run = {
        ...(run ?? readyRun),
        items: (run ?? readyRun).items.map((row) => (
          row.status === "would_rename" && row.flags.length === 0 && row.decision === "pending" && !row.applied_at
            ? { ...row, decision: "confirmed", confirmed_name: row.extracted_title }
            : row
        )),
      };
      return json({ run });
    }
    const decision = pathname.match(/^\/api\/resource-governance\/title-runs\/99\/items\/(\d+)$/);
    if (decision && request.method() === "PATCH") {
      const body = request.postDataJSON();
      calls.decisions.push({ resourceId: Number(decision[1]), ...body });
      run = {
        ...(run ?? readyRun),
        items: (run ?? readyRun).items.map((row) => row.resource_id === Number(decision[1])
          ? {
            ...row,
            decision: body.action === "confirm" ? "confirmed" : body.action === "ignore" ? "ignored" : "pending",
            confirmed_name: body.action === "confirm" ? body.name : null,
          } : row),
      };
      return json({ run });
    }
    return json({ items: [], users: [], groups: [], tags: [], shows: [], notifications: [] });
  });
  return { page, calls, setRun: (value) => { run = value; } };
}

test("single-page toolbar replaces the direct duplicate button with a governance menu", async (t) => {
  const { page } = await fixture(t, null);
  await page.goto(`${origin}/resources`);
  const governance = page.getByRole("button", { name: "治理", exact: true });
  await governance.waitFor();
  assert.equal(await page.getByRole("button", { name: "查重", exact: true }).count(), 0);
  await governance.click();
  await page.getByRole("menuitem", { name: "内容查重", exact: true }).waitFor();
  await page.getByRole("menuitem", { name: "名称提取", exact: true }).click();
  await page.waitForURL(/\/resources\/titles$/);
  await page.getByRole("heading", { name: "名称提取", exact: true }).waitFor();
});

test("title governance shows preview, allows editing and confirming a review item, then applies only confirmed names", async (t) => {
  const { page, calls } = await fixture(t, readyRun);
  await page.goto(`${origin}/resources/titles`);
  await page.getByRole("heading", { name: "名称提取", exact: true }).waitFor();
  await page.getByText("当前名称：测试_02", { exact: true }).waitFor();
  await page.getByRole("button", { name: "放大查看素材 2 的页面预览", exact: true }).click();
  await page.getByRole("heading", { name: "页面预览", exact: true }).waitFor();
  await page.getByAltText("测试_02 页面大图", { exact: true }).waitFor();
  await page.getByRole("button", { name: "关闭", exact: true }).click();
  await page.getByRole("heading", { name: "页面预览", exact: true }).waitFor({ state: "hidden" });
  const nameInput = page.locator("#confirmed-name-2");
  await nameInput.fill("审核后的标题");
  await page.getByRole("button", { name: "全选待确认（2）", exact: true }).click();
  await page.getByRole("button", { name: "确认所选（2）", exact: true }).click();
  await page.getByRole("heading", { name: "批量确认所选名称", exact: true }).waitFor();
  await page.getByText(/其中 1 条被规则标记为需人工判断/).waitFor();
  await page.getByRole("button", { name: "确认所选 2 条", exact: true }).click();
  await page.getByText("已确认所选 2 条名称", { exact: true }).waitFor();
  assert.deepEqual(calls.bulk, [{
    action: "confirm",
    items: [{ resource_id: 1, name: "新标题一" }, { resource_id: 2, name: "审核后的标题" }],
  }]);
  await page.getByRole("button", { name: /^已确认/ }).click();
  await page.getByRole("button", { name: "应用已确认名称（2）", exact: true }).click();
  await page.getByRole("heading", { name: "应用已确认名称", exact: true }).waitFor();
  await page.getByRole("button", { name: "确认应用 2 条", exact: true }).click();
  await page.getByText("已将 2 个已确认名称应用到素材", { exact: true }).waitFor();
  assert.equal(calls.applies, 1);
  assert.deepEqual(calls.applyBodies, [{ resource_ids: [1, 2] }]);
  await page.getByText("审核后的标题", { exact: true }).waitFor();
  await page.getByText("新标题一", { exact: true }).waitFor();
});

test("a review item can be ignored and restored without being applied", async (t) => {
  const { page, calls } = await fixture(t, readyRun);
  await page.goto(`${origin}/resources/titles`);
  await page.getByText("当前名称：测试_02", { exact: true }).waitFor();
  await page.getByRole("checkbox", { name: "选择待确认素材 测试_02", exact: true }).click();
  await page.getByRole("button", { name: "忽略所选（1）", exact: true }).click();
  await page.getByText("已忽略所选 1 条结果", { exact: true }).waitFor();
  assert.deepEqual(calls.bulk, [{ action: "ignore", items: [{ resource_id: 2 }] }]);
  await page.getByRole("button", { name: /^已忽略/ }).click();
  await page.getByText("当前名称：测试_02", { exact: true }).waitFor();
  assert.equal(await page.locator("#confirmed-name-2").isDisabled(), true);
  await page.getByRole("button", { name: "恢复待确认", exact: true }).click();
  await page.getByRole("button", { name: /^待确认/ }).click();
  await page.getByText("当前名称：测试_02", { exact: true }).waitFor();
  assert.deepEqual(calls.decisions.map((entry) => entry.action), ["reset"]);
  assert.equal(calls.applies, 0);
});

test("an empty governance page can start a background title extraction run", async (t) => {
  const { page, calls } = await fixture(t, null);
  await page.goto(`${origin}/resources/titles`);
  await page.getByRole("heading", { name: "提取页面标题，逐条对照预览后确认", exact: true }).waitFor();
  await page.getByRole("button", { name: "开始名称提取", exact: true }).click();
  await page.getByRole("button", { name: /^已确认/ }).waitFor();
  await page.getByRole("button", { name: "重新提取", exact: true }).waitFor();
  assert.equal(calls.starts, 1);
});

test("the bottom apply bar stays below the final item when a long review list scrolls", async (t) => {
  const longRun = {
    ...readyRun,
    total: 12,
    completed: 12,
    items: Array.from({ length: 12 }, (_, index) => item({
      resource_id: 100 + index,
      current_name: `待审核素材_${index + 1}`,
      extracted_title: `建议标题_${index + 1}`,
    })),
  };
  const { page } = await fixture(t, longRun);
  await page.goto(`${origin}/resources/titles`);
  await page.getByText("当前名称：待审核素材_1", { exact: true }).waitFor();
  const scrollRegion = page.locator('[data-scroll-region="title-governance"]');
  await scrollRegion.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await page.getByRole("region", { name: "名称提取应用栏", exact: true }).waitFor();
  const overlap = await page.evaluate(() => {
    const rows = document.querySelectorAll("main ul > li");
    const last = rows[rows.length - 1]?.getBoundingClientRect();
    const bar = document.querySelector('[aria-label="名称提取应用栏"]')?.getBoundingClientRect();
    const scroller = document.querySelector('[data-scroll-region="title-governance"]');
    const scroll = scroller?.getBoundingClientRect();
    return last && bar && scroll ? { rowBottom: last.bottom, barTop: bar.top, scrollBottom: scroll.bottom, overflowY: getComputedStyle(scroller).overflowY } : null;
  });
  assert.ok(overlap);
  assert.ok(overlap.rowBottom <= overlap.barTop + 1, `last item ${overlap.rowBottom} overlaps apply bar ${overlap.barTop}`);
  assert.ok(overlap.scrollBottom <= overlap.barTop + 1, "scroll viewport must stop above the apply bar");
  assert.equal(overlap.overflowY, "auto");
});

test("selecting more than one thousand pending items is submitted in safe chunks", async (t) => {
  const manyRun = {
    ...readyRun,
    total: 1001,
    completed: 1001,
    items: Array.from({ length: 1001 }, (_, index) => item({
      resource_id: 1000 + index,
      current_name: `批量素材_${index + 1}`,
      extracted_title: `批量标题_${index + 1}`,
    })),
  };
  const { page, calls } = await fixture(t, manyRun);
  await page.goto(`${origin}/resources/titles`);
  await page.getByText("当前名称：批量素材_1", { exact: true }).waitFor();
  await page.getByRole("button", { name: "全选待确认（1001）", exact: true }).click();
  await page.getByRole("button", { name: "确认所选（1001）", exact: true }).click();
  await page.getByRole("button", { name: "确认所选 1001 条", exact: true }).click();
  await page.getByText("已确认所选 1001 条名称", { exact: true }).waitFor({ timeout: 15000 });
  assert.deepEqual(calls.bulk.map((entry) => entry.items.length), [500, 500, 1]);
  assert.equal(calls.bulk.every((entry) => entry.action === "confirm"), true);
});

test("selected old pages can be rebuilt in place from one standard template after previewing each new page", async (t) => {
  const { page, calls } = await fixture(t, readyRun);
  await page.goto(`${origin}/resources/titles`);
  await page.getByText("当前名称：测试_02", { exact: true }).waitFor();
  await page.getByRole("button", { name: "全选待确认（2）", exact: true }).click();
  await page.getByRole("button", { name: "标准模板重做所选（2）", exact: true }).click();
  await page.getByRole("heading", { name: "标准模板原位重做", exact: true }).waitFor();
  await page.getByLabel("新页面标题 2", { exact: true }).fill("重做后的标题");
  await page.getByRole("button", { name: "选择模板", exact: true }).click();
  await page.getByRole("heading", { name: "选择标题样式模板", exact: true }).waitFor();
  await page.getByRole("button", { name: "选择标题模板 标准内容页", exact: true }).click();
  await page.getByRole("button", { name: "生成替换预览", exact: true }).click();
  await page.getByAltText("新页面 重做后的标题", { exact: true }).waitFor({ timeout: 10000 });
  await page.getByAltText("新页面 新标题一", { exact: true }).waitFor({ timeout: 10000 });
  const replace = page.getByRole("button", { name: "确认替换 2 页", exact: true });
  await replace.waitFor();
  await replace.click();
  await page.getByText("已用标准模板原位重做 2 页，并保留旧版本", { exact: true }).waitFor({ timeout: 10000 });
  assert.deepEqual(calls.rebuildPreviews.map((entry) => ({ id: entry.resourceId, name: entry.name, template: entry.template_id, rebuild: entry.rebuild_from_template })), [
    { id: 1, name: "新标题一", template: 11, rebuild: true },
    { id: 2, name: "重做后的标题", template: 11, rebuild: true },
  ]);
  assert.deepEqual(calls.rebuildCommits.sort((a, b) => a - b), [1, 2]);
  assert.equal(calls.starts, 0, "template replacement must not silently start a fresh extraction");
  await page.getByText("这个分类下没有素材", { exact: true }).waitFor();
  await page.getByRole("button", { name: /^已应用/ }).click();
  await page.getByText("当前名称：重做后的标题", { exact: true }).waitFor();
});

test("a wrong page title can be replaced with the real title using a chosen template after preview", async (t) => {
  const { page, calls } = await fixture(t, readyRun);
  await page.goto(`${origin}/resources/titles`);
  await page.getByText("当前名称：测试_01", { exact: true }).waitFor();
  await page.getByRole("button", { name: "纠正页面标题", exact: true }).first().click();
  await page.getByRole("heading", { name: "用标准模板纠正页面标题", exact: true }).waitFor();
  await page.getByRole("button", { name: "放大查看当前页面", exact: true }).click();
  const zoomDialog = page.getByRole("dialog", { name: "查看大图", exact: true });
  await zoomDialog.waitFor();
  await zoomDialog.getByAltText("当前页面 测试_01", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await zoomDialog.waitFor({ state: "detached" });
  assert.equal(await page.getByLabel("页面标题", { exact: true }).inputValue(), "新标题一");
  assert.equal(await page.getByText("真正的标题", { exact: true }).count(), 0);
  await page.getByLabel("页面标题", { exact: true }).fill("真正要展示的标题");
  await page.getByLabel("页面当前标题", { exact: true }).fill("页面上的错误标题");
  await page.getByRole("button", { name: "选择模板", exact: true }).click();
  await page.getByRole("heading", { name: "选择标题样式模板", exact: true }).waitFor();
  await page.getByRole("button", { name: "选择标题模板 标准内容页", exact: true }).click();
  await page.getByRole("button", { name: "生成纠正预览", exact: true }).click();
  await page.getByAltText("纠正后的页面 真正要展示的标题", { exact: true }).waitFor({ timeout: 10000 });
  const confirm = page.getByRole("button", { name: "确认纠正并创建新版本", exact: true });
  await confirm.waitFor();
  await confirm.click();
  await page.getByText("页面标题已纠正，创建新版本 v2", { exact: true }).waitFor({ timeout: 10000 });
  assert.deepEqual(calls.titleCorrections, [{
    resourceId: 1, name: "真正要展示的标题", template_id: 11, current_title: "页面上的错误标题",
  }]);
  assert.deepEqual(calls.titleCorrectionCommits, [1]);
  await page.getByRole("button", { name: /^已应用/ }).click();
  await page.getByText("当前名称：真正要展示的标题", { exact: true }).waitFor();
});

test("the title template picker pages large template libraries instead of loading every template inline", async (t) => {
  const { page, calls } = await fixture(t, readyRun, { many: true });
  await page.goto(`${origin}/resources/titles`);
  await page.getByText("当前名称：测试_01", { exact: true }).waitFor();
  await page.getByRole("button", { name: "纠正页面标题", exact: true }).first().click();
  await page.getByRole("button", { name: "选择模板", exact: true }).click();
  const picker = page.getByRole("dialog", { name: "选择标题样式模板", exact: true });
  await picker.getByText("共 25 个模板", { exact: true }).waitFor();
  assert.equal(await picker.getByRole("button", { name: /^选择标题模板/ }).count(), 12);
  await picker.getByRole("button", { name: "下一页", exact: true }).click();
  await picker.getByText("第 2 / 3 页", { exact: true }).waitFor();
  assert.equal(calls.templateQueries.at(-1).page, 2);
  assert.equal(calls.templateQueries.every((entry) => entry.pageSize === 12), true);
});

test("re-extracting requires confirmation when confirmed names or drafts have not been applied", async (t) => {
  const { page, calls } = await fixture(t, readyRun);
  await page.goto(`${origin}/resources/titles`);
  await page.getByText("当前名称：测试_01", { exact: true }).waitFor();
  await page.getByRole("button", { name: "确认使用", exact: true }).first().click();
  await page.getByText("已确认 1 条，待确认 1 条", { exact: false }).waitFor();
  await page.getByRole("button", { name: "重新提取", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "重新提取会开始一份新的待确认列表", exact: true });
  await dialog.waitFor();
  assert.equal(calls.starts, 0);
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await page.getByText("已确认 1 条，待确认 1 条", { exact: false }).waitFor();
  await page.getByRole("button", { name: "重新提取", exact: true }).click();
  await page.getByRole("dialog", { name: "重新提取会开始一份新的待确认列表", exact: true })
    .getByRole("button", { name: "确认重新提取", exact: true }).click();
  await page.getByText("已开始读取原始 PPT 并提取标题", { exact: true }).waitFor();
  assert.equal(calls.starts, 1);
});
