import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { buildRequest, inspectTask, main, pollTask, requestJson } from "./openlux-grok-video.ts";

// 2026-11-06 Codex：只使用本地模拟响应，不创建真实视频任务。
const config = { apiBase: "https://openlux.example", apiKey: "test-key", timeout: 1000 };
const videoUrl = "https://media.example/result.mp4";

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function localRun(t: TestContext) {
  const output = mkdtempSync(join(tmpdir(), "openlux-grok-"));
  const values: Record<string, string> = {
    OPENLUX_API_KEY: config.apiKey,
    OPENLUX_GROK_API_BASE: config.apiBase,
    OPENLUX_TIMEOUT_MS: String(config.timeout),
  };
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  t.after(() => rmSync(output, { recursive: true, force: true }));
  return output;
}

test("文生默认参数与自定义参数对应原生 JSON 字段", () => {
  assert.deepEqual(buildRequest("basic", {}), {
    model: "grok-imagine-video",
    prompt: "A serene lake at sunrise with mist rolling over the water",
    duration: 4,
    aspect_ratio: "16:9",
    resolution: "480p",
  });
  assert.deepEqual(buildRequest("custom", {
    prompt: "雪山日出", duration: "6", ratio: "9:16", resolution: "720p",
  }), {
    model: "grok-imagine-video", prompt: "雪山日出", duration: 6,
    aspect_ratio: "9:16", resolution: "720p",
  });
});

test("图生支持 URL 和本地图片 data URL，不发送 multipart", (t) => {
  const image = "https://media.example/start.png";
  assert.deepEqual(buildRequest("i2v", { imageUrl: image }).image, { url: image });
  const output = localRun(t);
  const file = join(output, "首帧 大写.PNG");
  writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  assert.deepEqual(buildRequest("i2v", { imageFile: file }).image, {
    url: "data:image/png;base64,iVBORw==",
  });
  assert.throws(() => buildRequest("i2v", {}), /image/);
  assert.throws(() => buildRequest("i2v", { imageUrl: image, imageFile: file }), /同时|一个|互斥/);
});

test("编辑默认保留视频原尺寸，显式尺寸透传 OpenLux，禁止 duration", () => {
  assert.deepEqual(buildRequest("edit", { videoUrl }), {
    model: "grok-imagine-video", prompt: "Give the woman a silver necklace", video: { url: videoUrl },
  });
  const explicit = buildRequest("edit", { videoUrl, ratio: "16:9", resolution: "480p", prompt: "添加银项链" });
  assert.equal(explicit.aspect_ratio, "16:9");
  assert.equal(explicit.resolution, "480p");
  assert.equal(explicit.prompt, "添加银项链");
  assert.equal(explicit.duration, undefined);
  assert.throws(() => buildRequest("edit", {}), /video/);
  assert.throws(() => buildRequest("edit", { videoUrl, duration: "4" }), /duration/);
});

test("任务解析保留外层 ID，支持原生 request_id 和网关嵌套响应", () => {
  const nested = inspectTask({
    id: "grok:outer", status: "PENDING", video_url: "",
    detail: { id: "inner", status: "processing" },
  });
  assert.equal(nested.taskId, "grok:outer");
  assert.equal(nested.status, "pending");
  assert.equal(nested.videoUrl, undefined);
  assert.equal(inspectTask({ request_id: "native-id" }).taskId, "native-id");
  assert.equal(inspectTask({ data: { id: "data-id", status: "done", video: { url: videoUrl } } }).taskId, "data-id");
  assert.equal(inspectTask({ detail: { id: "detail-id", status: "running" } }).status, "running");
  assert.equal(inspectTask({ status: "done", video: { url: videoUrl } }).videoUrl, videoUrl);
  assert.equal(inspectTask({ status: "completed", video_url: videoUrl }).videoUrl, videoUrl);
  assert.equal(inspectTask({ detail: { input: { video: { url: videoUrl } } } }).videoUrl, undefined);
});

test("三个接口使用正确路由与 Bearer/JSON 头，GET 不含请求体", async (t) => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    const headers = new Headers(init.headers);
    assert.equal(headers.get("Authorization"), "Bearer test-key");
    assert.equal(headers.get("Content-Type"), "application/json");
    assert.equal(headers.get("Accept"), "application/json");
    return response({ id: "task-id", status: "pending" });
  });
  const create = buildRequest("basic", {});
  const edit = buildRequest("edit", { videoUrl });
  await requestJson("POST", "/v1/videos/generations", create, config);
  await requestJson("POST", "/v1/videos/edits", edit, config);
  await requestJson("GET", "/v1/videos/task-id", undefined, { ...config, apiBase: `${config.apiBase}///` });
  assert.deepEqual(calls.map((call) => call.url), [
    `${config.apiBase}/v1/videos/generations`, `${config.apiBase}/v1/videos/edits`, `${config.apiBase}/v1/videos/task-id`,
  ]);
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), create);
  assert.deepEqual(JSON.parse(String(calls[1].init.body)), edit);
  assert.equal(calls[2].init.method, "GET");
  assert.equal(calls[2].init.body, undefined);
});

test("HTTP 400/401 保留服务端错误与 request id，异常响应不误报成功", async (t) => {
  const results = [
    response({ error: { message: "Invalid request (request id: local-400)", type: "new_api_error" } }, 400),
    response({ error: { message: "无效的令牌 (request id: local-401)", type: "new_api_error" } }, 401),
    new Response("gateway unavailable", { status: 502 }),
    new Response("not-json"), response([]), response(null),
    response({ error: { message: "业务失败 local-200" } }),
  ];
  const mocked = t.mock.method(globalThis, "fetch", async () => results.shift()!);
  for (const expected of [/400.*local-400/s, /401.*local-401/s, /502.*gateway unavailable/s, /JSON/, /对象|object/, /对象|object/, /local-200/]) {
    await assert.rejects(requestJson("POST", "/v1/videos/generations", {}, config), expected);
  }
  assert.equal(mocked.mock.callCount(), 7);
});

test("请求与响应体读取均受超时约束，提交不会自动重发", async (t) => {
  let slowBody = false;
  const mocked = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (slowBody) {
      const result = response({ id: "late-task" });
      t.mock.method(result, "text", async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        init.signal!.throwIfAborted();
        return JSON.stringify({ id: "late-task" });
      });
      return result;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
    init.signal!.throwIfAborted();
    return response({ id: "late-task" });
  });
  await assert.rejects(requestJson("POST", "/v1/videos/generations", {}, { ...config, timeout: 1 }), /超时|timeout|aborted/i);
  assert.equal(mocked.mock.callCount(), 1);
  slowBody = true;
  await assert.rejects(requestJson("POST", "/v1/videos/generations", {}, { ...config, timeout: 1 }), /超时|timeout|aborted/i);
  assert.equal(mocked.mock.callCount(), 2);
});

test("轮询等待进行中状态并接受常见成功终态，任务 ID 路径编码", async (t) => {
  const results = ["pending", "processing", "running", "done"].map((status) => ({
    status,
    ...(status === "pending" ? { video_url: videoUrl } : {}),
    ...(status === "done" ? { video: { url: videoUrl } } : {}),
  }));
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(String(url), `${config.apiBase}/v1/videos/grok%3Atask%2F1`);
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    return response(results.shift()!);
  });
  const result = await pollTask("grok:task/1", config, 1, 4);
  assert.equal(inspectTask(result).videoUrl, videoUrl);
  assert.equal(results.length, 0);
  for (const status of ["succeeded", "completed"]) {
    results.push({ status, video: { url: videoUrl } });
    assert.equal(inspectTask(await pollTask("grok:task/1", config, 1, 1)).status, status);
  }
});

test("失败、过期、取消立即停止，耗尽次数时保留恢复用任务 ID", async (t) => {
  const results = ["failed", "expired", "cancelled"].map((status) => ({ status, video_url: videoUrl }));
  const mocked = t.mock.method(globalThis, "fetch", async () => response(results.shift() ?? { status: "pending" }));
  for (const status of ["failed", "expired", "cancelled"]) {
    await assert.rejects(pollTask("resume-id", config, 1, 3), new RegExp(status));
  }
  assert.equal(mocked.mock.callCount(), 3);
  await assert.rejects(pollTask("resume-id", config, 1, 2), /resume-id/);
  assert.equal(mocked.mock.callCount(), 5);
});

test("完整文生 CLI：提交、轮询、下载 MP4 并保存 JSON", async (t) => {
  const output = localRun(t);
  const bytes = Buffer.from("local-video-fixture");
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit = {}) => {
    calls++;
    if (String(url) === videoUrl) {
      assert.equal(new Headers(init.headers).get("Authorization"), null);
      return new Response(bytes);
    }
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer test-key");
    if (calls === 1) {
      assert.equal(String(url), `${config.apiBase}/v1/videos/generations`);
      assert.equal(init.method, "POST");
      assert.deepEqual(JSON.parse(String(init.body)), buildRequest("basic", {}));
      return response({ request_id: "grok:local-task" });
    }
    assert.equal(String(url), `${config.apiBase}/v1/videos/grok%3Alocal-task`);
    assert.equal(init.body, undefined);
    return response(calls === 2 ? { status: "pending" } : { status: "done", video: { url: videoUrl } });
  });
  await main(["basic", "--interval", "1", "--max-retries", "3", "--output", output]);
  assert.equal(calls, 4);
  const files = readdirSync(output);
  assert.deepEqual(readFileSync(join(output, files.find((file) => file.endsWith(".mp4"))!)), bytes);
  const jsonFiles = files.filter((file) => file.endsWith(".json"));
  assert.ok(jsonFiles.length > 0);
  const saved = jsonFiles.map((file) => readFileSync(join(output, file), "utf8")).join("\n");
  assert.match(saved, /grok:local-task/);
  assert.match(saved, /done/);
});

test("图生与编辑 CLI 默认只提交，使用不同路由并保存任务", async (t) => {
  const output = localRun(t);
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(init.method, "POST");
    calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return response({ id: `submitted-${calls.length}` });
  });
  await main(["i2v", "--image-url", "https://media.example/input.png", "--output", output]);
  await main(["edit", "--video-url", videoUrl, "--output", output]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, `${config.apiBase}/v1/videos/generations`);
  assert.deepEqual(calls[0].body.image, { url: "https://media.example/input.png" });
  assert.equal(calls[1].url, `${config.apiBase}/v1/videos/edits`);
  assert.deepEqual(calls[1].body.video, { url: videoUrl });
  assert.equal(calls[1].body.duration, undefined);
  assert.equal(calls[1].body.aspect_ratio, undefined);
});

test("query 单查与继续轮询可用，no-download 仍保存最终 JSON", async (t) => {
  const output = localRun(t);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls++;
    assert.equal(String(url), `${config.apiBase}/v1/videos/existing-id`);
    assert.equal(init.method, "GET");
    return response(calls <= 2 ? { status: "pending" } : { status: "completed", video_url: videoUrl });
  });
  await main(["query", "existing-id", "--output", output]);
  assert.equal(calls, 1);
  await main(["query", "existing-id", "--poll", "--interval", "1", "--max-retries", "3", "--no-download", "--output", output]);
  assert.equal(calls, 3);
  const files = readdirSync(output);
  assert.equal(files.some((file) => file.endsWith(".mp4")), false);
  assert.ok(files.some((file) => file.endsWith(".json")));
});

test("无任务 ID 或完成但无视频地址时不能静默成功", async (t) => {
  const output = localRun(t);
  const results = [response({ model: "grok-imagine-video" }), response({ status: "done" })];
  const mocked = t.mock.method(globalThis, "fetch", async () => results.shift()!);
  await assert.rejects(main(["custom", "--output", output]), /ID|id/);
  await assert.rejects(main(["query", "existing-id", "--output", output]), /视频|video|URL/);
  assert.equal(mocked.mock.callCount(), 2);
});

test("下载失败保留任务响应，可通过 query 重试下载", async (t) => {
  const output = localRun(t);
  let downloadCalls = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit = {}) => {
    if (String(url) === videoUrl) {
      downloadCalls++;
      return downloadCalls === 1 ? new Response("temporary failure", { status: 503 }) : new Response("recovered-video");
    }
    assert.equal(init.method, "GET");
    return response({ id: "download-id", status: "completed", video_url: videoUrl });
  });
  await assert.rejects(main(["query", "download-id", "--output", output]), /503/);
  assert.equal(downloadCalls, 1);
  assert.equal(readdirSync(output).some((file) => file.endsWith(".mp4")), false);
  assert.ok(readdirSync(output).some((file) => file.endsWith(".json")));
  await main(["query", "download-id", "--output", output]);
  assert.equal(downloadCalls, 2);
  const video = readdirSync(output).find((file) => file.endsWith(".mp4"))!;
  assert.equal(readFileSync(join(output, video), "utf8"), "recovered-video");
});

test("帮助冒烟、dry-run 和非法参数无需联网", async (t) => {
  const output = localRun(t);
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "src/openlux-grok-video.ts", "--help"], {
    encoding: "utf8", env: { ...process.env, OPENLUX_API_KEY: "" },
  });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /openlux:grok/);
  const mocked = t.mock.method(globalThis, "fetch", async () => { assert.fail("该路径不应发起网络请求"); });
  process.env.OPENLUX_API_KEY = "";
  await main(["basic", "--dry-run", "--output", output]);
  await main(["query", "dry-id", "--dry-run", "--output", output]);
  for (const args of [
    ["query"], ["custom", "--duration", "NaN"], ["basic", "--interval", "0"],
    ["custom", "--max-retries", "0"], ["basic", "--timeout", "0"],
    ["custom", "--prompt", "  "], ["i2v"], ["edit"], ["unknown"], ["custom", "--unknown"],
  ]) {
    await assert.rejects(main(args));
  }
  assert.equal(mocked.mock.callCount(), 0);
  assert.equal(readdirSync(output).length, 0);
});
