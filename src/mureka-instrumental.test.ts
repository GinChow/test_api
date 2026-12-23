import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { buildRequest, downloadAudios, inspectTask, main, pollTask, queryPath, requestJson } from "./mureka-instrumental.ts";

// 2026-11-30 Claude：只使用本地模拟响应，不创建真实配乐任务。
const config = { apiBase: "https://mureka.example", apiKey: "test-key", timeout: 1000 };
const mp3 = "https://cdn.example/a.mp3";
const flac = "https://cdn.example/a.flac";

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function task(status: string, extra: Record<string, unknown> = {}) {
  return { id: "1436211", created_at: 1677610602, model: "mureka-9.5", status, ...extra };
}

const done = task("succeeded", { choices: [{ index: 0, id: "c0", url: mp3, flac_url: flac, duration: 150000 }] });

function localRun(t: TestContext) {
  const output = mkdtempSync(join(tmpdir(), "mureka-instrumental-"));
  const values: Record<string, string> = {
    MUREKA_API_KEY: config.apiKey, MUREKA_API_BASE: config.apiBase, MUREKA_TIMEOUT_MS: String(config.timeout),
  };
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  t.after(() => rmSync(output, { recursive: true, force: true }));
  return output;
}

test("basic 默认请求体：auto + 默认提示词 + n=1", () => {
  assert.deepEqual(buildRequest("basic"), { model: "auto", prompt: "Warm, gentle piano instrumental for a travel video", n: 1 });
});

test("custom 参数映射与文档约束校验", () => {
  assert.deepEqual(buildRequest("custom", { model: "mureka-9.5", prompt: " 钢琴 ", duration: "180", n: "2", stream: true }),
    { model: "mureka-9.5", prompt: "钢琴", duration: 180, n: 2, stream: true });
  assert.deepEqual(buildRequest("custom", { instrumentalId: "ref-1" }), { model: "auto", instrumental_id: "ref-1" });
  // basic 传 instrumental_id 时不补默认提示词
  assert.deepEqual(buildRequest("basic", { instrumentalId: "ref-1" }), { model: "auto", instrumental_id: "ref-1", n: 1 });
  assert.throws(() => buildRequest("custom"), /--prompt 或 --instrumental-id/);
  assert.throws(() => buildRequest("basic", { model: "mureka-6" }), /仅支持/);
  assert.throws(() => buildRequest("basic", { n: "4" }), /--n/);
  assert.throws(() => buildRequest("basic", { n: "0" }), /--n/);
  assert.throws(() => buildRequest("basic", { model: "mureka-9.5", duration: "119" }), /120～300/);
  assert.throws(() => buildRequest("basic", { model: "mureka-9.5", duration: "301" }), /120～300/);
  assert.throws(() => buildRequest("basic", { model: "mureka-9", duration: "180" }), /mureka-9\.5/);
  assert.throws(() => buildRequest("custom", { prompt: "x", instrumentalId: "r" }), /不能与/);
  assert.throws(() => buildRequest("custom", { instrumentalId: "r", duration: "180" }), /不能与/);
  assert.throws(() => buildRequest("custom", { prompt: "a".repeat(1025) }), /1024/);
  assert.equal((buildRequest("custom", { prompt: "中".repeat(1024) }).prompt as string).length, 1024);
});

test("请求头、路由与 task_id 编码", async (t) => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return response(task("preparing"));
  });
  await requestJson("POST", "/v1/instrumental/generate", buildRequest("basic"), config);
  await requestJson("GET", queryPath("a/b"), undefined, { ...config, apiBase: `${config.apiBase}//` });
  const post = new Headers(calls[0].init.headers);
  assert.equal(post.get("Authorization"), "Bearer test-key");
  assert.equal(post.get("Content-Type"), "application/json");
  assert.equal(calls[0].url, `${config.apiBase}/v1/instrumental/generate`);
  assert.equal(calls[1].url, `${config.apiBase}/v1/instrumental/query/a%2Fb`);
  assert.equal(calls[1].init.body, undefined);
});

test("HTTP 错误、非 JSON、数组、error 字段均报错", async (t) => {
  const results = [
    response({ error: { message: "invalid duration local-400" } }, 400),
    new Response("not-json"), response([]), response({ error: { message: "quota local-200" } }),
  ];
  t.mock.method(globalThis, "fetch", async () => results.shift()!);
  for (const expected of [/400.*local-400/s, /JSON/, /对象/, /quota local-200/]) {
    await assert.rejects(requestJson("POST", "/v1/instrumental/generate", {}, config), expected);
  }
});

test("轮询 preparing → running → streaming → succeeded；失败、缺 URL、缺状态、超次报错", async (t) => {
  const queue: Array<Record<string, unknown>> = [
    task("preparing"), task("running"), task("streaming", { choices: [{ index: 0, stream_url: "https://s.example/0" }] }), done,
  ];
  const mocked = t.mock.method(globalThis, "fetch", async () => response(queue.shift() ?? task("running")));
  assert.equal(inspectTask(await pollTask("1436211", config, 1, 5)).choices[0].url, mp3);
  assert.equal(mocked.mock.callCount(), 4);
  for (const status of ["failed", "timeouted", "cancelled"]) {
    queue.push(task(status, { failed_reason: `原因-${status}` }));
    await assert.rejects(pollTask("1436211", config, 1, 1), new RegExp(`${status}.*原因-${status}`, "s"));
  }
  await assert.rejects(pollTask("resume-id", config, 1, 2), /resume-id/);
  queue.push(task("succeeded", { choices: [] }));
  await assert.rejects(pollTask("1436211", config, 1, 1), /音频 URL/);
  queue.push({ id: "1" });
  await assert.rejects(pollTask("1436211", config, 1, 1), /status/);
});

test("下载按 --format 选择 URL，缺失时回退 mp3", async (t) => {
  const output = localRun(t);
  const fetched: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => { fetched.push(String(url)); return new Response(`bytes:${url}`); });
  const payload = task("succeeded", { choices: [{ index: 0, url: mp3, flac_url: flac }, { index: 1, url: "https://cdn.example/b.mp3" }] });
  const files = await downloadAudios(payload, join(output, "x"), "flac", 1000);
  assert.deepEqual(fetched, [flac, "https://cdn.example/b.mp3"]);
  assert.deepEqual(files.map((f) => f.slice(output.length + 1)), ["x_0.flac", "x_1.mp3"]);
  assert.equal(readFileSync(files[0], "utf8"), `bytes:${flac}`);
});

test("完整 basic CLI：提交、轮询、下载并保存 JSON", async (t) => {
  const output = localRun(t);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit = {}) => {
    calls++;
    if (String(url) === mp3) return new Response("audio-bytes");
    if (calls === 1) {
      assert.equal(String(url), `${config.apiBase}/v1/instrumental/generate`);
      assert.deepEqual(JSON.parse(String(init.body)), buildRequest("basic"));
      return response(task("preparing"));
    }
    assert.equal(String(url), `${config.apiBase}/v1/instrumental/query/1436211`);
    return response(calls === 2 ? task("running") : done);
  });
  await main(["basic", "--interval", "1", "--output", output]);
  assert.equal(calls, 4);
  const files = readdirSync(output);
  assert.equal(readFileSync(join(output, files.find((f) => f.endsWith("_0.mp3"))!), "utf8"), "audio-bytes");
  assert.ok(files.some((f) => f.endsWith("_create.json")));
  assert.ok(files.some((f) => f.endsWith("_query.json")));
});

test("custom 默认只提交不轮询；query --no-download 不下载", async (t) => {
  const output = localRun(t);
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    urls.push(String(url));
    return String(url).endsWith("/generate") ? response(task("preparing")) : response(done);
  });
  await main(["custom", "--model", "mureka-9.5", "--prompt", "史诗", "--duration", "200", "--output", output]);
  await main(["query", "1436211", "--no-download", "--output", output]);
  assert.deepEqual(urls, [`${config.apiBase}/v1/instrumental/generate`, `${config.apiBase}/v1/instrumental/query/1436211`]);
  assert.equal(readdirSync(output).some((f) => f.endsWith(".mp3")), false);
});

test("dry-run 与非法参数不联网", async (t) => {
  const output = localRun(t);
  const mocked = t.mock.method(globalThis, "fetch", async () => assert.fail("不应联网"));
  process.env.MUREKA_API_KEY = "";
  await main(["custom", "--prompt", "lofi", "--dry-run"]);
  await main(["query", "x", "--dry-run"]);
  for (const args of [["query"], ["query", "x", "--prompt", "a"], ["unknown"], ["basic", "extra"], ["custom"],
    ["basic", "--interval", "0"], ["basic", "--format", "ogg"], ["basic", "--model", "mureka-8", "--duration", "150"]]) {
    await assert.rejects(main([...args, "--output", output]));
  }
  await assert.rejects(main(["basic", "--output", output]), /MUREKA_API_KEY/);
  assert.equal(mocked.mock.callCount(), 0);
});
