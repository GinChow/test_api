import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { buildRequest, imageLimit, inspectTask, main, pollTask, queryPath, requestJson, resolveImages } from "./openlux-veo-video.ts";

// 2026-11-23 Claude：只使用本地模拟响应，不创建真实视频任务。
const config = { apiBase: "https://openlux.example", apiKey: "test-key", timeout: 1000 };
const videoUrl = "https://media.example/result.mp4";
const img = (n: number) => `https://media.example/${n}.png`;

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function localRun(t: TestContext) {
  const output = mkdtempSync(join(tmpdir(), "openlux-veo-"));
  const values: Record<string, string> = {
    OPENLUX_API_KEY: config.apiKey, OPENLUX_VEO_API_BASE: config.apiBase, OPENLUX_TIMEOUT_MS: String(config.timeout),
  };
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  t.after(() => rmSync(output, { recursive: true, force: true }));
  return output;
}

test("文生视频默认请求体对应文档字段", () => {
  assert.deepEqual(buildRequest("basic"), {
    model: "veo_3_1-fast",
    prompt: "A cow slowly floats up into a bright blue sky above a green meadow, cinematic",
    aspect_ratio: "16:9", enhance_prompt: true, enable_upsample: false, veo_fl_close: false,
  });
  const custom = buildRequest("custom", { model: "veo3-pro", prompt: "牛飞上天了", ratio: "9:16", upsample: "true", watermark: "false" });
  assert.equal(custom.aspect_ratio, "9:16");
  assert.equal(custom.enable_upsample, true);
  assert.equal(custom.watermark, false);
  assert.throws(() => buildRequest("basic", { ratio: "1:1" }), /16:9/);
  assert.throws(() => buildRequest("basic", { model: "kling" }), /veo/);
  assert.throws(() => buildRequest("basic", { upsample: "yes" }), /true 或 false/);
  assert.throws(() => buildRequest("basic", { images: [img(1)] }), /basic/);
});

test("按模型族限制 images 数量", () => {
  assert.deepEqual(imageLimit("veo3.1-fast-components"), { min: 1, max: 3, kind: "参考图" });
  assert.equal(imageLimit("veo2").max, 1);
  assert.equal(imageLimit("veo2-fast-frames").max, 2);
  assert.equal(imageLimit("veo3.1-4k").max, 2);

  assert.deepEqual(buildRequest("frames", { images: [img(1), img(2)] }).images, [img(1), img(2)]);
  assert.throws(() => buildRequest("frames", {}), /frames/);
  assert.throws(() => buildRequest("frames", { images: [img(1), img(2), img(3)] }), /0～2/);
  assert.throws(() => buildRequest("frames", { model: "veo3.1-components", images: [img(1)] }), /components/);
  assert.throws(() => buildRequest("custom", { model: "veo2", images: [img(1), img(2)] }), /0～1/);

  const ref = buildRequest("components", { images: [img(1), img(2), img(3)] });
  assert.equal(ref.model, "veo_3_1-components");
  assert.equal((ref.images as string[]).length, 3);
  assert.throws(() => buildRequest("components", {}), /1～3/);
  assert.throws(() => buildRequest("components", { model: "veo3.1-fast", images: [img(1)] }), /components/);
});

test("本地图片上传 COS 换 URL，URL 原样保留，顺序不变", async (t) => {
  const output = localRun(t);
  const file = join(output, "first.PNG");
  writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const uploads: Array<{ path: string; key: string }> = [];
  const upload = async (path: string, key: string) => { uploads.push({ path, key }); return `https://cos.example/${key}`; };
  const urls = await resolveImages([img(1), file], upload);
  assert.equal(urls[0], img(1));
  assert.match(urls[1], /^https:\/\/cos\.example\/openlux-veo\/[0-9a-f-]{36}\.png$/);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].path, file);
  writeFileSync(join(output, "empty.png"), "");
  await assert.rejects(resolveImages([join(output, "missing.png")], upload), /不存在/);
  await assert.rejects(resolveImages([join(output, "empty.png")], upload), /空文件/);
  await assert.rejects(resolveImages(["a.gif"], upload), /PNG/);
  assert.equal(uploads.length, 1);
  // buildRequest 只接受 URL，本地路径必须先经过 resolveImages。
  assert.throws(() => buildRequest("frames", { images: [file] }), /COS/);
});

test("CLI 本地图片先上传再提交；参数非法时不上传", async (t) => {
  const output = localRun(t);
  const file = join(output, "ref.jpg");
  writeFileSync(file, "jpg");
  const uploaded: string[] = [];
  const upload = async (path: string) => { uploaded.push(path); return "https://cos.example/ref.jpg"; };
  const bodies: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return response({ id: "c-ref", status: "pending" });
  });
  await main(["custom", "--model", "veo_3_1-components", "--image", file, "--image", img(2), "--output", output], upload);
  assert.deepEqual(bodies[0].images, ["https://cos.example/ref.jpg", img(2)]);
  assert.deepEqual(uploaded, [file]);
  await assert.rejects(main(["frames", "--image", file, "--image", file, "--image", file, "--output", output], upload), /0～2/);
  await assert.rejects(main(["frames", "--image", file, "--ratio", "1:1", "--output", output], upload), /16:9/);
  assert.equal(uploaded.length, 1);
});

test("任务解析兼容顶层、data 与 detail 嵌套，不误取输入图片", () => {
  const created = inspectTask({ id: "veo3.1-components:1762241017-xTL0P9HvGF", status: "pending", status_update_time: 1762241017286 });
  assert.equal(created.taskId, "veo3.1-components:1762241017-xTL0P9HvGF");
  assert.equal(created.status, "pending");
  assert.equal(inspectTask({ status: "completed", video_url: videoUrl }).videoUrl, videoUrl);
  assert.equal(inspectTask({ data: { status: "SUCCESS", video_url: videoUrl } }).status, "success");
  assert.equal(inspectTask({ detail: { video_url: videoUrl } }).videoUrl, videoUrl);
  assert.equal(inspectTask({ images: [img(1)], detail: { images: [img(2)] } }).videoUrl, undefined);
});

test("create/query 路由、头部与 ID 编码", async (t) => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    const headers = new Headers(init.headers);
    assert.equal(headers.get("Authorization"), "Bearer test-key");
    assert.equal(headers.get("Content-Type"), "application/json");
    return response({ id: "task", status: "pending" });
  });
  await requestJson("POST", "/v1/video/create", buildRequest("basic"), config);
  await requestJson("GET", queryPath("veo3.1:1/x"), undefined, { ...config, apiBase: `${config.apiBase}//` });
  assert.equal(calls[0].url, `${config.apiBase}/v1/video/create`);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[1].url, `${config.apiBase}/v1/video/query?id=veo3.1%3A1%2Fx`);
  assert.equal(calls[1].init.body, undefined);
});

test("HTTP 错误、非 JSON、业务错误不误报成功", async (t) => {
  const results = [
    response({ error: { message: "参数错误 local-400" } }, 400),
    response({ error: { message: "无效的令牌 local-401" } }, 401),
    new Response("not-json"), response([]),
    response({ error: { message: "业务失败 local-200" } }),
  ];
  t.mock.method(globalThis, "fetch", async () => results.shift()!);
  for (const expected of [/400.*local-400/s, /401.*local-401/s, /JSON/, /对象/, /local-200/]) {
    await assert.rejects(requestJson("POST", "/v1/video/create", {}, config), expected);
  }
});

test("轮询经过中间状态直到完成，失败与超次立即报错", async (t) => {
  const queue: Payload[] = [
    { status: "pending" }, { status: "video_generating" }, { status: "video_upsampling" },
    { status: "completed", video_url: videoUrl },
  ];
  type Payload = Record<string, unknown>;
  const mocked = t.mock.method(globalThis, "fetch", async () => response(queue.shift() ?? { status: "processing" }));
  assert.equal(inspectTask(await pollTask("id", config, 1, 5)).videoUrl, videoUrl);
  assert.equal(mocked.mock.callCount(), 4);
  queue.push({ status: "failed", fail_reason: "内容审核" });
  await assert.rejects(pollTask("id", config, 1, 3), /失败.*内容审核/s);
  await assert.rejects(pollTask("resume-id", config, 1, 2), /resume-id/);
  queue.push({ status: "completed" });
  await assert.rejects(pollTask("id", config, 1, 1), /缺少视频 URL/);
});

test("完整 basic CLI：提交、轮询、下载并保存 JSON", async (t) => {
  const output = localRun(t);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit = {}) => {
    calls++;
    if (String(url) === videoUrl) return new Response("video-bytes");
    if (calls === 1) {
      assert.equal(String(url), `${config.apiBase}/v1/video/create`);
      assert.deepEqual(JSON.parse(String(init.body)), buildRequest("basic"));
      return response({ id: "veo3.1-fast:1-abc", status: "pending", status_update_time: 1 });
    }
    assert.equal(String(url), `${config.apiBase}/v1/video/query?id=veo3.1-fast%3A1-abc`);
    return response(calls === 2 ? { status: "processing" } : { status: "completed", video_url: videoUrl });
  });
  await main(["basic", "--interval", "1", "--output", output]);
  assert.equal(calls, 4);
  const files = readdirSync(output);
  assert.equal(readFileSync(join(output, files.find((f) => f.endsWith(".mp4"))!), "utf8"), "video-bytes");
  assert.ok(files.some((f) => f.endsWith("_create.json")));
});

test("custom 默认只提交；query --no-download 不下载", async (t) => {
  const output = localRun(t);
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    urls.push(String(url));
    return String(url).includes("create") ? response({ id: "c1", status: "pending" }) : response({ status: "completed", video_url: videoUrl });
  });
  await main(["custom", "--model", "veo3.1-components", "--image", img(1), "--output", output]);
  await main(["query", "c1", "--no-download", "--output", output]);
  assert.deepEqual(urls, [`${config.apiBase}/v1/video/create`, `${config.apiBase}/v1/video/query?id=c1`]);
  assert.equal(readdirSync(output).some((f) => f.endsWith(".mp4")), false);
});

test("dry-run 与非法参数不联网", async (t) => {
  const output = localRun(t);
  const mocked = t.mock.method(globalThis, "fetch", async () => assert.fail("不应联网"));
  process.env.OPENLUX_API_KEY = "";
  const local = join(output, "a.webp");
  writeFileSync(local, "x");
  await main(["components", "--image", local, "--dry-run"], async () => assert.fail("dry-run 不应上传"));
  await main(["query", "x", "--dry-run"]);
  for (const args of [["query"], ["query", "x", "--model", "veo3"], ["frames"], ["unknown"], ["basic", "extra"], ["basic", "--interval", "0"]]) {
    await assert.rejects(main([...args, "--output", output]));
  }
  assert.equal(mocked.mock.callCount(), 0);
});
