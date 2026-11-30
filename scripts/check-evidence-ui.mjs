import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs inside Ego Lite against synthetic data; no Jenkins connection is opened.
async function verifyEvidenceUI(url, screenshots) {
  const assert = (await import("node:assert/strict")).default;
  const task = await taskSpace("Jenkins evidence layout regression");
  const page = task.page("p1");
  console.log({ spaceId: task.spaceId, browser: "Ego Lite", preview: url });
  await page.cdp("egoAutomated.disable");
  await page.cdp("Runtime.enable");
  await page.cdp("Log.enable");
  await page.cdp("Emulation.setDeviceMetricsOverride", { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
  await page.goto(url + "?mode=card&scenario=failed&theme=dark");
  assert.match(await page.title(), /Jenkins MCP Apps/);
  assert.ok((await page.url()).startsWith(url));
  await page.waitForSelector(".inline-card .log-lines code");
  console.log(await page.snapshot());
  const summary = await page.evaluate(() => [...document.querySelector("iframe").contentDocument.querySelectorAll(".inline-card .log-lines code")].map(n => n.textContent));
  assert.equal(summary.length, 3);
  assert.ok(summary[0].includes("503"));
  assert.ok(summary[1].includes("unauthorized"));
  assert.ok(summary[2].includes("503"));
  assert.ok(!summary.join("\n").includes("script returned"));
  await page.click("loc=role:button[name='查看证据']");
  await page.waitForSelector(".evidence .stage-graph");
  const expanded = await page.evaluate(() => {
    const doc = document.querySelector("iframe").contentDocument;
    return { groups: doc.querySelectorAll(".evidence-log-group").length, lines: doc.querySelectorAll(".evidence .log-lines code").length, stages: doc.querySelectorAll(".stage-graph li").length };
  });
  assert.equal(expanded.groups, 3);
  assert.ok(expanded.lines > 3);
  assert.equal(expanded.stages, 5);
  const layout = async () => page.evaluate(() => {
    const doc = document.querySelector("iframe").contentDocument, graph = doc.querySelector(".stage-graph");
    return { tops: [...graph.children].map(n => n.getBoundingClientRect().top), lefts: [...graph.children].map(n => n.getBoundingClientRect().left), width: graph.clientWidth, scrollWidth: graph.scrollWidth, scrollLeft: graph.scrollLeft, pageOverflow: doc.documentElement.scrollWidth > doc.documentElement.clientWidth };
  });
  let measured = await layout();
  assert.equal(new Set(measured.tops).size, 1, "desktop stages must stay on one row");
  assert.equal(measured.pageOverflow, false);
  await page.screenshot({ path: screenshots + "/desktop.png" });
  await page.click("loc=role:checkbox[name='引用第 56 行']");
  await page.click("loc=role:button[name='引用 1 行']");
  await page.waitForFunction(() => document.querySelector("#message").textContent.includes("56: Build output 56"));
  await page.click("loc=role:checkbox[name='引用第 56 行']");
  await page.click("loc=role:button[name='清除引用']");
  await page.waitForFunction(() => document.querySelector("#message").textContent === "附件已移除");
  await page.cdp("Emulation.setDeviceMetricsOverride", { width: 640, height: 1000, deviceScaleFactor: 1, mobile: false });
  measured = await layout();
  assert.equal(new Set(measured.tops).size, 1, "medium stages must not wrap into a disconnected row");
  assert.ok(measured.scrollWidth > measured.width, "medium stages must scroll inside their container");
  assert.equal(measured.pageOverflow, false);
  await page.focus("ol.stage-graph");
  await page.press("ol.stage-graph", "ArrowRight");
  await page.waitForFunction(() => document.querySelector("iframe").contentDocument.querySelector(".stage-graph").scrollLeft > 0);
  await page.screenshot({ path: screenshots + "/medium.png" });
  await page.cdp("Emulation.setDeviceMetricsOverride", { width: 375, height: 1000, deviceScaleFactor: 1, mobile: false });
  measured = await layout();
  assert.equal(new Set(measured.lefts).size, 1, "mobile stages must share one vertical chain");
  assert.ok(measured.tops.every((top, i) => i === 0 || top > measured.tops[i - 1]));
  assert.equal(measured.pageOverflow, false);
  await page.screenshot({ path: screenshots + "/mobile.png" });
  await page.click("loc=role:button[name='返回卡片']");
  await page.waitForSelector(".inline-card");
  const events = await page.events();
  const errors = events.filter(e => e.method === "Runtime.exceptionThrown" || e.method === "Log.entryAdded" && e.params?.entry?.level === "error" || e.method === "Runtime.consoleAPICalled" && e.params?.type === "error");
  assert.deepEqual(errors, [], "no browser errors");
  console.log({ passed: true, viewports: [1280, 640, 375], checks: ["compact root errors", "expanded contexts", "context attachment and removal", "horizontal chain and keyboard scroll", "vertical mobile chain", "no document overflow", "return to card", "no browser errors"], screenshots });
}

const screenshots = mkdtempSync(join(tmpdir(), "jenkins-evidence-ui-"));
const preview = spawn(process.execPath, [new URL("./preview-ui.mjs", import.meta.url).pathname], {
  env: { ...process.env, JENKINS_UI_PREVIEW_HOST: "127.0.0.1", JENKINS_UI_PREVIEW_PORT: "0", JENKINS_UI_PREVIEW_LIVE: "0" },
  stdio: ["ignore", "pipe", "inherit"],
});
try {
  const url = await new Promise((resolve, reject) => {
    let output = "";
    preview.stdout.on("data", chunk => {
      output += chunk;
      const match = output.match(/MCP Apps UI preview: (http:\/\/127\.0\.0\.1:\d+\/)/);
      if (match) resolve(match[1]);
    });
    preview.once("error", reject);
    preview.once("exit", code => reject(new Error("Preview exited: " + code)));
  });
  const browser = spawnSync("ego-browser", ["nodejs"], {
    input: verifyEvidenceUI.toString() + "\nawait verifyEvidenceUI(" + JSON.stringify(url) + "," + JSON.stringify(screenshots) + ");",
    stdio: ["pipe", "inherit", "inherit"], timeout: 120000,
  });
  if (browser.error) throw browser.error;
  assert.equal(browser.status, 0, "Browser regression failed; its task space is retained for inspection");
  // Separate final browser round, after the assertions and screenshot output.
  const cleanup = spawnSync("ego-browser", ["nodejs"], {
    input: 'const task=await taskSpace("Jenkins evidence layout regression");await task.finish({keep:[]});',
    stdio: ["pipe", "inherit", "inherit"], timeout: 30000,
  });
  assert.equal(cleanup.status, 0, "Browser cleanup failed");
} finally {
  preview.kill("SIGTERM");
  if (preview.exitCode === null && preview.signalCode === null) await once(preview, "exit");
}
