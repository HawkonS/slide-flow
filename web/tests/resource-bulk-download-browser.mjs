// Exercise the real single-page material list and bulk download dialog.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "./helpers/browser.mjs";

const dist = fileURLToPath(new URL("../../app/static/dist/", import.meta.url));
const stamp = "2026-12-16T10:00:00";
const user = { id: 1, username: "review", name: "评审用户", role: "system_admin", session_version: 1, must_change_pwd: false };
const encode = (state) => Buffer.from(JSON.stringify(state)).toString("base64url");
const explicitState = { q: "", sub: "all", sta: "all", tags: [], tm: "all", p: 1, view: "list" };
const zipBytes = Buffer.from("UEsDBAoAAAAAAHVi9VgAAAAAAAAAAAAAAAAEAAAAcGluZw==", "base64");
const pptxBytes = Buffer.from("fake-merged-presentation");
const PPTX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

function resourceFixture(id, name, canManage = true) {
  const version = {
    id: 10 + id,
    version_no: 1,
    preview_url: null,
    original_preview_url: null,
    font_names: [],
    created_at: stamp,
  };
  return {
    id,
    detail_token: String(id).repeat(32),
    name,
    subject: "产品",
    status: "正常",
    tags: "",
    current_version: 1,
    current: version,
    can_manage: canManage,
    owner_id: 1,
    owner: user,
    visibility_scope: "public",
    management_scope: "private",
    created_at: stamp,
    updated_at: stamp,
  };
}

function downloadResult(body) {
  const count = body.resource_ids.length;
  if (body.mode === "merged" && body.format !== "zip") {
    return {
      name: body.format === "pptx-embedded"
        ? `单页素材_合并_${count}项_内嵌字体.pptx`
        : `单页素材_合并_${count}项.pptx`,
      contentType: PPTX_MEDIA_TYPE,
      body: pptxBytes,
    };
  }
  return {
    name: body.mode === "merged" ? `单页素材_合并_${count}项_含字体.zip` : `单页素材_${count}项.zip`,
    contentType: "application/zip",
    body: zipBytes,
  };
}

function fulfillDownload(route, body) {
  const result = downloadResult(body);
  return route.fulfill({
    status: 200,
    headers: {
      "Content-Type": result.contentType,
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(result.name)}`,
    },
    body: result.body,
  });
}

let browser;
let server;
let origin;

function json(route, data, status = 200) {
  return route.fulfill({ status, json: data });
}

async function fixture(t, { resources, onBulkDownload, onBulkSummary, viewport = { width: 1440, height: 900 } } = {}) {
  const items = resources ?? [resourceFixture(1, "封面页"), resourceFixture(2, "产品介绍")];
  const context = await browser.newContext({ serviceWorkers: "block", viewport, acceptDownloads: true });
  t.after(() => context.close());
  const bulkRequests = [];
  const summaryRequests = [];
  await context.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const p = url.pathname;
    if (p === "/api/me") return json(route, { user });
    if (p === "/api/config") {
      return json(route, { site_name: "Slide Flow", resource_status_options: ["正常", "草稿"], tag_defaults: {} });
    }
    if (p === "/api/version") return json(route, { commit: "browser-test", updated_at: stamp });
    if (p === "/api/tags") return json(route, { groups: [] });
    if (p === "/api/user/preferences") return json(route, { preferences: {} });
    if (p === "/api/resources" && request.method() === "GET") {
      return json(route, {
        items,
        total: items.length,
        page: 1,
        page_size: Math.max(items.length, 10),
        all_tags: [],
        all_subjects: ["产品"],
      });
    }
    if (p === "/api/resources/ids" && request.method() === "GET") {
      return json(route, { ids: items.map((item) => item.id) });
    }
    if (p === "/api/resources/bulk-summary" && request.method() === "POST") {
      const body = request.postDataJSON();
      summaryRequests.push(body);
      if (onBulkSummary) return onBulkSummary(route, body);
      const byId = new Map(items.map((item) => [item.id, item]));
      return json(route, {
        items: body.resource_ids
          .map((id) => byId.get(id))
          .filter(Boolean)
          .map((item) => ({ id: item.id, name: item.name, version_no: item.current_version ?? 1 })),
      });
    }
    if (p === "/api/resources/bulk-download" && request.method() === "POST") {
      const body = request.postDataJSON();
      bulkRequests.push(body);
      if (onBulkDownload) return onBulkDownload(route, body);
      return fulfillDownload(route, body);
    }
    return json(route, { items: [], groups: [], tags: [], preferences: {} });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], "uncaught browser errors"));
  await page.goto(origin + "/resources?s=" + encode(explicitState));
  await page.getByRole("checkbox", { name: `选择素材 ${items[0].name}`, exact: true }).waitFor();
  return { page, bulkRequests, summaryRequests };
}

before(async () => {
  server = http.createServer(async (req, res) => {
    const p = new URL(req.url, "http://localhost").pathname;
    const file = path.extname(p) ? p.slice(1) : "index.html";
    if (file.includes("..")) {
      res.writeHead(404);
      res.end();
      return;
    }
    try {
      const body = await readFile(path.join(dist, file));
      res.writeHead(200, {
        "Content-Type": { ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png" }[path.extname(file)] || "text/html",
      });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

test("merged download is the default, shows the selection order, allows reordering, and blocks duplicate clicks", { timeout: 30_000 }, async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const { page, bulkRequests, summaryRequests } = await fixture(t, {
    onBulkDownload: async (route, body) => {
      await gate;
      return fulfillDownload(route, body);
    },
  });

  const bulkButton = page.getByRole("button", { name: "批量下载", exact: true });
  assert.equal(await bulkButton.isDisabled(), true, "no selection disables bulk download");
  await page.getByRole("checkbox", { name: "选择素材 产品介绍", exact: true }).click();
  await page.getByRole("checkbox", { name: "选择素材 封面页", exact: true }).click();
  await page.getByText("已选 2 项", { exact: false }).waitFor();
  assert.equal(await bulkButton.isEnabled(), true);

  await bulkButton.click();
  const dialog = page.getByRole("dialog", { name: "批量下载 2 项素材" });
  await dialog.waitFor();
  const mergedMode = dialog.getByRole("button", { name: /合并为一份 PPT/ });
  const separateMode = dialog.getByRole("button", { name: /逐页单独文件（ZIP）/ });
  assert.equal(await mergedMode.getAttribute("aria-pressed"), "true", "merged mode is selected by default");
  assert.equal(await separateMode.getAttribute("aria-pressed"), "false");

  const orderList = dialog.getByRole("list", { name: "合并页序列表" });
  assert.equal(await orderList.count(), 0, "the order editor stays collapsed by default");
  await dialog.getByText(/默认页序 · 产品介绍 → 封面页/).waitFor();
  await dialog.getByRole("button", { name: "调整页序", exact: true }).click();
  await orderList.getByText("产品介绍", { exact: true }).waitFor();
  let rows = await orderList.locator("li").allTextContents();
  assert.ok(rows[0].includes("产品介绍"), "first selected item starts the merge order");
  assert.ok(rows[1].includes("封面页"), "second selected item follows the click order");
  assert.deepEqual(summaryRequests, [{ resource_ids: [2, 1] }]);

  for (const format of ["PPT（内嵌字体）", "PPT（非内嵌字体）", "字体包（ZIP）"]) {
    assert.equal(await dialog.getByRole("button", { name: new RegExp(format) }).isEnabled(), true, format + " is available");
  }
  assert.equal(await dialog.getByRole("button", { name: /PNG（/ }).count(), 0, "merged mode does not offer PNG-only export");

  await dialog.getByRole("button", { name: "上移第 2 项", exact: true }).click();
  rows = await orderList.locator("li").allTextContents();
  assert.ok(rows[0].includes("封面页"), "moving a page up changes the merge order");
  assert.ok(rows[1].includes("产品介绍"));
  await dialog.getByRole("button", { name: "恢复默认顺序", exact: true }).waitFor();

  const pptOption = dialog.getByRole("button", { name: /PPT（非内嵌字体）/ });
  const downloadPromise = page.waitForEvent("download");
  await pptOption.evaluate((button) => {
    button.click();
    button.click();
  });
  await dialog.getByText("正在合并所选页面…", { exact: false }).waitFor();
  for (let attempt = 0; attempt < 50 && bulkRequests.length === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(bulkRequests.length, 1, "rapid clicks create exactly one request");
  assert.deepEqual(bulkRequests[0], { resource_ids: [1, 2], mode: "merged", format: "pptx", resolution: "4k" });
  assert.equal(await pptOption.isDisabled(), true, "downloading disables every format option");
  assert.equal(await mergedMode.isDisabled(), true);
  assert.equal(await separateMode.isDisabled(), true);
  assert.equal(await dialog.getByRole("button", { name: "取消下载", exact: true }).isEnabled(), true);

  release();
  const download = await downloadPromise;
  assert.equal(download.suggestedFilename(), "单页素材_合并_2项.pptx");
  assert.deepEqual(await readFile(await download.path()), pptxBytes);
  await dialog.waitFor({ state: "hidden" });
  await page.getByText("已合并下载 2 项素材", { exact: true }).waitFor();
});

test("per-page ZIP mode keeps the backup formats and still downloads PNG at the selected resolution", { timeout: 30_000 }, async (t) => {
  const { page, bulkRequests } = await fixture(t);

  await page.getByRole("checkbox", { name: "选择素材 封面页", exact: true }).click();
  await page.getByRole("checkbox", { name: "选择素材 产品介绍", exact: true }).click();
  await page.getByText("已选 2 项", { exact: false }).waitFor();
  await page.getByRole("button", { name: "批量下载", exact: true }).click();

  const dialog = page.getByRole("dialog", { name: "批量下载 2 项素材" });
  await dialog.waitFor();
  await dialog.getByRole("button", { name: /逐页单独文件（ZIP）/ }).click();
  assert.equal(await dialog.getByRole("button", { name: /逐页单独文件（ZIP）/ }).getAttribute("aria-pressed"), "true");
  assert.equal(await dialog.getByRole("list", { name: "合并页序列表" }).count(), 0, "per-page ZIP does not require a merge order");
  assert.equal(await dialog.getByRole("button", { name: /压缩包/ }).isEnabled(), true);

  await dialog.getByRole("button", { name: "选择 PNG 清晰度", exact: true }).click();
  await page.getByRole("menuitemradio", { name: /720p/ }).click();
  const pngOption = dialog.getByRole("button", { name: /PNG（720p）/ });
  await pngOption.waitFor();
  const downloadPromise = page.waitForEvent("download");
  await pngOption.click();

  const download = await downloadPromise;
  assert.equal(download.suggestedFilename(), "单页素材_2项.zip");
  assert.deepEqual(await readFile(await download.path()), zipBytes);
  assert.deepEqual(bulkRequests, [{ resource_ids: [1, 2], mode: "separate", format: "png", resolution: "720p" }]);
  await dialog.waitFor({ state: "hidden" });
  await page.getByText("已打包下载 2 项素材", { exact: true }).waitFor();
});

test("a 50-page selection keeps the order editor collapsed and its expanded list height-capped", { timeout: 30_000 }, async (t) => {
  const resources = Array.from({ length: 50 }, (_, index) => resourceFixture(index + 1, `批量页 ${index + 1}`));
  const { page, summaryRequests } = await fixture(t, { resources });

  await page.getByRole("button", { name: "选择", exact: true }).click();
  await page.getByRole("menuitem", { name: /全选所有筛选结果/ }).click();
  await page.getByText("已选 50 项", { exact: false }).waitFor();
  assert.deepEqual(summaryRequests, []);
  await page.getByRole("button", { name: "批量下载", exact: true }).click();

  const dialog = page.getByRole("dialog", { name: "批量下载 50 项素材" });
  await dialog.waitFor();
  await dialog.getByText(/默认页序 · 批量页 1 → 批量页 2 → 批量页 3/).waitFor();
  await dialog.getByText(/等 50 页/).waitFor();
  const orderList = dialog.getByRole("list", { name: "合并页序列表" });
  assert.equal(await orderList.count(), 0, "50 pages do not render an always-open sorter");
  const compactBox = await dialog.boundingBox();
  assert.ok(compactBox && compactBox.height < 700, "collapsed 50-page dialog stays compact");
  assert.equal(summaryRequests[0].resource_ids.length, 50);

  await dialog.getByRole("button", { name: "调整页序", exact: true }).click();
  await orderList.waitFor();
  assert.equal(await orderList.locator("li").count(), 50);
  const listHeight = await orderList.evaluate((element) => ({
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
  }));
  assert.ok(listHeight.clientHeight <= 200, "the expanded sorter is capped instead of 50 rows tall");
  assert.ok(listHeight.scrollHeight > listHeight.clientHeight, "remaining pages scroll inside the capped sorter");
  const expandedBox = await dialog.boundingBox();
  assert.ok(expandedBox && expandedBox.height <= 760, "expanded dialog stays within its maximum height");

  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
});

test("names from the current page still show when the summary request fails", { timeout: 30_000 }, async (t) => {
  const { page } = await fixture(t, {
    onBulkSummary: (route) => json(route, { detail: "Not Found" }, 404),
  });

  await page.getByRole("checkbox", { name: "选择素材 封面页", exact: true }).click();
  await page.getByRole("checkbox", { name: "选择素材 产品介绍", exact: true }).click();
  await page.getByText("已选 2 项", { exact: false }).waitFor();
  await page.getByRole("button", { name: "批量下载", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "批量下载 2 项素材" });
  await dialog.waitFor();

  await dialog.getByText(/默认页序 · 封面页 → 产品介绍/).waitFor();
  assert.equal(await dialog.getByText(/未能加载素材名称/).count(), 0, "known names suppress the fallback warning");
  await dialog.getByRole("button", { name: "调整页序", exact: true }).click();
  const rows = await dialog.getByRole("list", { name: "合并页序列表" }).locator("li").allTextContents();
  assert.ok(rows[0].includes("封面页"));
  assert.ok(rows[1].includes("产品介绍"));
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
});

test("bulk download requires management permission and keeps the dialog open on server errors", { timeout: 30_000 }, async (t) => {
  let attempts = 0;
  const { page, bulkRequests } = await fixture(t, {
    resources: [resourceFixture(1, "封面页"), resourceFixture(2, "不可管理", false)],
    onBulkDownload: async (route, body) => {
      attempts += 1;
      if (attempts === 1) return json(route, { detail: "所选素材包含无管理权限项" }, 403);
      return fulfillDownload(route, body);
    },
  });

  const bulkButton = page.getByRole("button", { name: "批量下载", exact: true });
  await page.getByRole("checkbox", { name: "选择素材 封面页", exact: true }).click();
  await page.getByRole("checkbox", { name: "选择素材 不可管理", exact: true }).click();
  await page.waitForFunction(() => {
    const button = [...document.querySelectorAll("button")].find((item) => item.textContent?.includes("批量下载"));
    return button?.disabled && button.title.includes("全部可管理");
  });
  assert.equal(await bulkButton.isDisabled(), true);
  assert.match(await bulkButton.getAttribute("title"), /全部可管理/);

  await page.getByRole("checkbox", { name: "选择素材 不可管理", exact: true }).click();
  await page.getByText("已选 1 项", { exact: false }).waitFor();
  assert.equal(await bulkButton.isEnabled(), true);
  await bulkButton.click();
  const dialog = page.getByRole("dialog", { name: "批量下载 1 项素材" });
  await dialog.waitFor();
  await dialog.getByRole("button", { name: "调整页序", exact: true }).click();
  await dialog.getByRole("list", { name: "合并页序列表" }).getByText("封面页", { exact: true }).waitFor();

  const pptOption = dialog.getByRole("button", { name: /PPT（非内嵌字体）/ });
  await pptOption.click();
  await page.getByText("所选素材包含无管理权限项", { exact: true }).waitFor();
  await dialog.waitFor({ state: "visible" });
  assert.equal(await pptOption.isEnabled(), true, "an error re-enables retry");
  assert.deepEqual(bulkRequests[0], { resource_ids: [1], mode: "merged", format: "pptx", resolution: "4k" });

  const downloadPromise = page.waitForEvent("download");
  await pptOption.click();
  const download = await downloadPromise;
  assert.equal(download.suggestedFilename(), "单页素材_合并_1项.pptx");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(bulkRequests.length, 2);
});
