import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { billedSeconds, buildRequest, downloadVideo, inspectTask, isComplete, main, pollTask, queryPath, requestJson, resolveImage } from "./openlux-muse-video.ts";

// 2026-11-23 Claude：只使用本地模拟响应，不创建真实视频任务。
const config = { apiBase: "https://openlux.example", apiKey: "test-key", timeout: 1000 };
const img = "https://media.example/first.png";

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function task(status: string, extra: Record<string, unknown> = {}) {
  return { id: "task_1", object: "video", model: "muse-video", status, progress: status === "completed" ? 100 : 0, seconds: "5", size: "1280x720", ...extra };
}

function localRun(t: TestContext) {
  const output = mkdtempSync(join(tmpdir(), "openlux-muse-"));
  const values: Record<string, string> = {
    OPENLUX_API_KEY: config.apiKey, OPENLUX_MUSE_API_BASE: config.apiBase, OPENLUX_TIMEOUT_MS: String(config.timeout),
  };
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  t.after(() => rmSync(output, { recursive: true, force: true }));
  return output;
}

test("basic 默认请求体与文档示例一致", () => {
  assert.deepEqual(buildRequest("basic"), {
    model: "muse-video", prompt: "金色的枫叶在微风中飘落，阳光穿过树梢，电影感", seconds: "5", size: "1280x720",
  });
});

test("参数校验：seconds / size / resolution / prompt / image", () => {
  const body = buildRequest("custom", { prompt: "海浪", seconds: "30", size: "720x1280", resolution: "720P", image: img });
  assert.deepEqual(body, { model: "muse-video", prompt: "海浪", seconds: "30", size: "720x1280", input_reference: img, resolution: "720p" });
  assert.equal(buildRequest("basic", { seconds: "4" }).seconds, "4");
  assert.throws(() => buildRequest("basic", { seconds: "3" }), /4～30/);
  assert.throws(() => buildRequest("basic", { seconds: "31" }), /4～30/);
  assert.throws(() => buildRequest("basic", { seconds: "5.5" }), /4～30/);
  assert.throws(() => buildRequest("basic", { size: "1920x1080" }), /1280x720/);
  assert.throws(() => buildRequest("basic", { resolution: "1080p" }), /720p/);
  assert.throws(() => buildRequest("basic", { prompt: "字".repeat(4001) }), /4000/);
  assert.equal((buildRequest("basic", { prompt: "字".repeat(4000) }).prompt as string).length, 4000);
  assert.throws(() => buildRequest("basic", { image: img }), /basic/);
  assert.throws(() => buildRequest("i2v"), /--image/);
});

test("计费取档与文档一致", () => {
  const cases: [number, number][] = [[4, 5], [5, 5], [6, 6], [7, 8], [8, 8], [9, 10], [10, 10], [11, 15], [15, 15], [16, 20], [21, 25], [26, 30], [30, 30]];
  for (const [input, expected] of cases) assert.equal(billedSeconds(input), expected, `${input}s`);
});

test("首帧图：URL/data URL 原样，本地文件转 data URL", (t) => {
  const output = localRun(t);
  const data = "data:image/png;base64,AAAA";
  assert.equal(resolveImage(img), img);
  assert.equal(resolveImage(data), data);
  const file = join(output, "first.JPG");
  writeFileSync(file, "jpg");
  assert.equal(resolveImage(file), `data:image/jpeg;base64,${Buffer.from("jpg").toString("base64")}`);
  writeFileSync(join(output, "empty.webp"), "");
  assert.throws(() => resolveImage(join(output, "empty.webp")), /空文件/);
  assert.throws(() => resolveImage(join(output, "missing.png")), /不存在/);
  assert.throws(() => resolveImage("a.gif"), /PNG/);
  assert.throws(() => resolveImage("data:image/gif;base64,AAAA"), /PNG/);
});

test("任务解析与状态判断", () => {
  assert.equal(queryPath("task a/b"), "/v1/videos/task%20a%2Fb");
  assert.deepEqual(inspectTask(task("in_progress", { progress: 42 })), { taskId: "task_1", status: "in_progress", videoUrl: undefined, progress: 42 });
  assert.equal(isComplete(task("queued"), "task_1"), false);
  assert.equal(isComplete(task("in_progress"), "task_1"), false);
  assert.equal(isComplete(task("completed"), "task_1"), true);
  assert.throws(() => isComplete({ id: "task_1" }, "task_1"), /缺少任务状态/);
  // 查询文档的失败格式：error 为「[错误码] 说明」字符串
  assert.throws(
    () => isComplete({ id: "task_1", status: "failed", status_update_time: 1, error: "[video_generation_failed] upstream" }, "task_1"),
    /已自动退款.*video_generation_failed.*改写 prompt/,
  );
  assert.throws(() => isComplete({ id: "task_1", status: "failed", error: "[video_rejected] too short" }, "task_1"), /直接重试/);
});

test("requestJson：HTTP 错误、非 JSON、无状态 error 抛错；failed 任务原样返回", async (t) => {
  const responses = [
    response({ error: { message: "bad", code: "client_local_validation" } }, 400),
    new Response("oops"),
    response({ error: { message: "quota" } }),
    response({ id: "task_1", status: "failed", error: "[video_rejected] x" }),
  ];
  t.mock.method(globalThis, "fetch", async () => responses.shift()!);
  await assert.rejects(requestJson("POST", "/v1/videos", {}, config), /HTTP 400.*client_local_validation/);
  await assert.rejects(requestJson("GET", "/v1/videos/x", undefined, config), /不是有效 JSON/);
  await assert.rejects(requestJson("GET", "/v1/videos/x", undefined, config), /API 错误: quota/);
  assert.equal((await requestJson("GET", "/v1/videos/x", undefined, config)).status, "failed");
});

test("轮询到完成、失败终态、上限", async (t) => {
  const sequence = [task("queued"), task("in_progress", { progress: 50 }), task("completed")];
  const fetch = t.mock.method(globalThis, "fetch", async () => response(sequence.shift()));
  const seen: unknown[] = [];
  const done = await pollTask("task_1", config, 1, 5, (p) => seen.push(p.status));
  assert.equal(done.status, "completed");
  assert.deepEqual(seen, ["queued", "in_progress", "completed"]);
  assert.equal(fetch.mock.calls[0].arguments[0], "https://openlux.example/v1/videos/task_1");

  fetch.mock.mockImplementation(async () => response({ id: "task_1", status: "failed", error: "[video_generation_failed] x" }));
  await assert.rejects(pollTask("task_1", config, 1, 3), /video_generation_failed/);
  fetch.mock.mockImplementation(async () => response(task("in_progress")));
  await assert.rejects(pollTask("task_1", config, 1, 2), /上限 2 次/);
});

test("下载：无 URL 走 /content 带鉴权；有 URL 直连不带鉴权", async (t) => {
  const output = localRun(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("mp4-bytes"));
  const file = join(output, "a.mp4");
  assert.equal(await downloadVideo(task("completed"), "task_1", file, config), 9);
  const [url, init] = fetch.mock.calls[0].arguments as [string, RequestInit];
  assert.equal(url, "https://openlux.example/v1/videos/task_1/content");
  assert.deepEqual(init.headers, { Authorization: "Bearer test-key" });
  assert.equal(readFileSync(file, "utf8"), "mp4-bytes");

  await downloadVideo(task("completed", { video_url: "https://cdn.example/v.mp4" }), "task_1", file, config);
  const [url2, init2] = fetch.mock.calls[1].arguments as [string, RequestInit];
  assert.equal(url2, "https://cdn.example/v.mp4");
  assert.deepEqual(init2.headers, {});

  fetch.mock.mockImplementation(async () => new Response("nope", { status: 404 }));
  await assert.rejects(downloadVideo(task("completed"), "task_1", file, config), /HTTP 404/);
  fetch.mock.mockImplementation(async () => new Response(""));
  await assert.rejects(downloadVideo(task("completed"), "task_1", file, config), /空文件/);
});

test("main basic：提交 → 轮询 → 下载，保存响应", async (t) => {
  const output = localRun(t);
  const calls: string[] = [];
  const replies = [response(task("queued")), response(task("in_progress")), response(task("completed")), new Response("video")];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (init?.method === "POST") assert.equal(JSON.parse(init.body as string).model, "muse-video");
    return replies.shift()!;
  });
  t.mock.method(console, "log", () => {});
  await main(["basic", "--interval", "1", "--output", output]);
  assert.deepEqual(calls, [
    "POST https://openlux.example/v1/videos",
    "GET https://openlux.example/v1/videos/task_1",
    "GET https://openlux.example/v1/videos/task_1",
    "GET https://openlux.example/v1/videos/task_1/content",
  ]);
  const files = readdirSync(output);
  assert.equal(files.filter((f) => f.endsWith(".mp4")).length, 1);
  assert.equal(files.filter((f) => f.endsWith("_create.json")).length, 1);
});

test("main：custom 只提交；query 参数校验；dry-run 不联网", async (t) => {
  const output = localRun(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => response(task("queued")));
  const logs: string[] = [];
  t.mock.method(console, "log", (msg: string) => logs.push(String(msg)));
  await main(["custom", "--seconds", "12", "--output", output]);
  assert.equal(fetch.mock.callCount(), 1);
  await assert.rejects(main(["query"]), /task_id/);
  await assert.rejects(main(["query", "task_1", "--seconds", "5"]), /不接受生成参数/);
  await assert.rejects(main(["basic", "extra"]), /位置参数/);
  await assert.rejects(main(["nope"]), /未知命令/);
  await main(["basic", "--seconds", "12", "--dry-run"]);
  assert.equal(fetch.mock.callCount(), 1);
  assert.ok(logs.some((l) => l.includes("实际时长约 15 秒")));
});
