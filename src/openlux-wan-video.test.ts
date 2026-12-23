import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { buildRequest, inspectTask, main, pollTask, queryPath, requestJson, resolveImage } from "./openlux-wan-video.ts";

// 2026-11-23 Claude：只使用本地模拟响应，不创建真实视频任务。
const config = { apiBase: "https://openlux.example", apiKey: "test-key", timeout: 1000 };
const videoUrl = "https://media.example/result.mp4";
const img = "https://media.example/first.png";
const createPath = "/alibailian/api/v1/services/aigc/video-generation/video-synthesis";

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function task(status: string, extra: Record<string, unknown> = {}) {
  return { request_id: "r", output: { task_id: "t-1", task_status: status, ...extra } };
}

function localRun(t: TestContext) {
  const output = mkdtempSync(join(tmpdir(), "openlux-wan-"));
  const values: Record<string, string> = {
    OPENLUX_API_KEY: config.apiKey, OPENLUX_WAN_API_BASE: config.apiBase, OPENLUX_TIMEOUT_MS: String(config.timeout),
  };
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  t.after(() => rmSync(output, { recursive: true, force: true }));
  return output;
}

test("basic 默认请求体与文档示例结构一致", () => {
  const body = buildRequest("basic");
  assert.equal(body.model, "wan2.5-i2v-preview");
  assert.match((body.input as Record<string, string>).img_url, /^https:\/\/brainrot-yt-shorts/);
  assert.deepEqual(body.parameters, { resolution: "480P", prompt_extend: true, audio: true });
});

test("custom 参数映射与校验", () => {
  const body = buildRequest("custom", {
    model: "wan2.6-i2v", prompt: "下雨", image: img, negativePrompt: "模糊", audioUrl: "https://media.example/a.mp3",
    resolution: "720p", duration: "10", audio: "false", promptExtend: "false", watermark: "false", seed: "42",
    extra: '{"shot_type":"multi"}',
  });
  assert.deepEqual(body, {
    model: "wan2.6-i2v",
    input: { prompt: "下雨", img_url: img, negative_prompt: "模糊", audio_url: "https://media.example/a.mp3" },
    parameters: { resolution: "720P", prompt_extend: false, audio: false, duration: 10, watermark: false, seed: 42, shot_type: "multi" },
  });
  // wan3.0-video 非 i2v，custom 允许不带图
  assert.equal((buildRequest("custom", { model: "wan3.0-video" }).input as Record<string, unknown>).img_url, undefined);
  assert.throws(() => buildRequest("custom", { model: "wan2.6-i2v" }), /--image/);
  assert.throws(() => buildRequest("basic", { model: "veo3" }), /wan/);
  assert.throws(() => buildRequest("basic", { resolution: "4K" }), /480P/);
  assert.throws(() => buildRequest("basic", { audio: "yes" }), /true 或 false/);
  assert.throws(() => buildRequest("basic", { duration: "0" }), /duration/);
  assert.throws(() => buildRequest("basic", { seed: "-1" }), /seed/);
  assert.throws(() => buildRequest("basic", { extra: "[1]" }), /JSON 对象/);
  assert.throws(() => buildRequest("basic", { image: "./a.png" }), /COS/);
});

test("本地图片上传 COS 换 URL，URL 原样返回", async (t) => {
  const output = localRun(t);
  const file = join(output, "first.JPG");
  writeFileSync(file, "jpg");
  const keys: string[] = [];
  const upload = async (_path: string, key: string) => { keys.push(key); return `https://cos.example/${key}`; };
  assert.equal(await resolveImage(img, upload), img);
  assert.equal(await resolveImage(undefined, upload), undefined);
  assert.match((await resolveImage(file, upload))!, /^https:\/\/cos\.example\/openlux-wan\/[0-9a-f-]{36}\.jpg$/);
  writeFileSync(join(output, "empty.png"), "");
  await assert.rejects(resolveImage(join(output, "missing.png"), upload), /不存在/);
  await assert.rejects(resolveImage(join(output, "empty.png"), upload), /空文件/);
  await assert.rejects(resolveImage("a.gif", upload), /PNG/);
  assert.equal(keys.length, 1);
});

test("请求头、路由与 task_id 编码", async (t) => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return response(task("PENDING"));
  });
  await requestJson("POST", createPath, buildRequest("basic"), config);
  await requestJson("GET", queryPath("a/b"), undefined, { ...config, apiBase: `${config.apiBase}//` });
  const post = new Headers(calls[0].init.headers);
  assert.equal(post.get("Authorization"), "Bearer test-key");
  assert.equal(post.get("X-DashScope-Async"), "enable");
  assert.equal(calls[0].url, `${config.apiBase}${createPath}`);
  assert.equal(calls[1].url, `${config.apiBase}/alibailian/api/v1/tasks/a%2Fb`);
  assert.equal(calls[1].init.body, undefined);
  assert.equal(new Headers(calls[1].init.headers).get("X-DashScope-Async"), null);
});

test("HTTP 错误、非 JSON、NewApiError 与 DashScope 错误码均报错", async (t) => {
  const results = [
    response({ error: { message: "参数错误 local-400" } }, 400),
    response({ error: { message: "无效的令牌 local-401" } }, 401),
    new Response("not-json"), response([]),
    response({ code: "InvalidParameter", message: "img_url local-200" }),
  ];
  t.mock.method(globalThis, "fetch", async () => results.shift()!);
  for (const expected of [/400.*local-400/s, /401.*local-401/s, /JSON/, /对象/, /InvalidParameter.*local-200/]) {
    await assert.rejects(requestJson("POST", createPath, {}, config), expected);
  }
});

test("轮询 PENDING → RUNNING → SUCCEEDED；失败、缺 URL、超次报错", async (t) => {
  const queue: Array<Record<string, unknown>> = [task("PENDING"), task("RUNNING"), task("SUCCEEDED", { video_url: videoUrl })];
  const mocked = t.mock.method(globalThis, "fetch", async () => response(queue.shift() ?? task("RUNNING")));
  assert.equal(inspectTask(await pollTask("t-1", config, 1, 5)).videoUrl, videoUrl);
  assert.equal(mocked.mock.callCount(), 3);
  queue.push(task("FAILED", { code: "DataInspectionFailed", message: "内容审核" }));
  await assert.rejects(pollTask("t-1", config, 1, 3), /FAILED.*内容审核/s);
  await assert.rejects(pollTask("resume-id", config, 1, 2), /resume-id/);
  queue.push(task("SUCCEEDED"));
  await assert.rejects(pollTask("t-1", config, 1, 1), /video_url/);
  queue.push({ request_id: "r" });
  await assert.rejects(pollTask("t-1", config, 1, 1), /task_status/);
});

test("完整 basic CLI：提交、轮询、下载并保存 JSON", async (t) => {
  const output = localRun(t);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit = {}) => {
    calls++;
    if (String(url) === videoUrl) return new Response("video-bytes");
    if (calls === 1) {
      assert.equal(String(url), `${config.apiBase}${createPath}`);
      assert.deepEqual(JSON.parse(String(init.body)), buildRequest("basic"));
      return response(task("PENDING"));
    }
    assert.equal(String(url), `${config.apiBase}/alibailian/api/v1/tasks/t-1`);
    return response(calls === 2 ? task("RUNNING") : task("SUCCEEDED", { video_url: videoUrl }));
  });
  await main(["basic", "--interval", "1", "--output", output]);
  assert.equal(calls, 4);
  const files = readdirSync(output);
  assert.equal(readFileSync(join(output, files.find((f) => f.endsWith(".mp4"))!), "utf8"), "video-bytes");
  assert.ok(files.some((f) => f.endsWith("_create.json")));
});

test("custom 本地图片先上传再提交且默认不轮询；query --no-download 不下载", async (t) => {
  const output = localRun(t);
  const file = join(output, "first.png");
  writeFileSync(file, "png");
  const urls: string[] = [];
  const bodies: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    urls.push(String(url));
    if (init.body) bodies.push(JSON.parse(String(init.body)));
    return String(url).endsWith(createPath) ? response(task("PENDING")) : response(task("SUCCEEDED", { video_url: videoUrl }));
  });
  await main(["custom", "--model", "wan2.6-i2v", "--image", file, "--output", output], async () => "https://cos.example/f.png");
  await main(["query", "t-1", "--no-download", "--output", output]);
  assert.equal((bodies[0] as { input: { img_url: string } }).input.img_url, "https://cos.example/f.png");
  assert.deepEqual(urls, [`${config.apiBase}${createPath}`, `${config.apiBase}/alibailian/api/v1/tasks/t-1`]);
  assert.equal(readdirSync(output).some((f) => f.endsWith(".mp4")), false);
});

test("dry-run 与非法参数不联网、不上传", async (t) => {
  const output = localRun(t);
  const mocked = t.mock.method(globalThis, "fetch", async () => assert.fail("不应联网"));
  process.env.OPENLUX_API_KEY = "";
  const local = join(output, "a.webp");
  writeFileSync(local, "x");
  const noUpload = async () => assert.fail("不应上传");
  await main(["custom", "--image", local, "--dry-run"], noUpload);
  await main(["query", "x", "--dry-run"]);
  for (const args of [["query"], ["query", "x", "--model", "wan2.6-i2v"], ["unknown"], ["basic", "extra"],
    ["basic", "--interval", "0"], ["custom", "--image", local, "--resolution", "2K"]]) {
    await assert.rejects(main([...args, "--output", output], noUpload));
  }
  assert.equal(mocked.mock.callCount(), 0);
});
