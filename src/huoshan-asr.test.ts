import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import COS from "cos-nodejs-sdk-v5";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { buildRequest, main, pollTask, requestApi } from "./huoshan-asr.ts";

// 2026-10-28 Codex：全部使用本地模拟，不请求远端服务。
const config = { apiKey: "test-key", resourceId: "volc.seedasr.auc", timeout: 1000 };
function response(code: string, body: unknown = {}, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: {
    "X-Api-Status-Code": code, "X-Api-Message": "test", "X-Tt-Logid": "local-log",
  } });
}

test("构造音频参数：签名 URL、格式覆盖、语言与说话人", () => {
  const body = buildRequest("https://example.com/A.MP3?signature=x", undefined, "zh-CN", true);
  assert.equal(body.audio.format, "mp3");
  assert.equal(body.audio.language, "zh-CN");
  assert.equal(body.request.show_utterances, true);
  assert.equal(body.request.enable_speaker_info, true);
  assert.equal(buildRequest("https://example.com/audio", "wav").audio.format, "wav");
  assert.throws(() => buildRequest("file:///tmp/a.mp3"), /HTTP/);
  assert.throws(() => buildRequest("https://example.com/audio"), /format/);
});

test("提交、排队、处理中、成功全流程与输出文件", async (t) => {
  const output = mkdtempSync(join(tmpdir(), "asr-test-"));
  const oldKey = process.env.HUOSHAN_ASR_API_KEY;
  process.env.HUOSHAN_ASR_API_KEY = "test-key";
  t.after(() => {
    rmSync(output, { recursive: true, force: true });
    if (oldKey === undefined) delete process.env.HUOSHAN_ASR_API_KEY;
    else process.env.HUOSHAN_ASR_API_KEY = oldKey;
  });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    assert.equal(init.method, "POST");
    assert.equal(headers.get("X-Api-Key"), "test-key");
    assert.equal(headers.get("X-Api-Resource-Id"), config.resourceId);
    calls++;
    if (calls === 1) {
      assert.ok(url.endsWith("/submit"));
      assert.equal(headers.get("X-Api-Sequence"), "-1");
      assert.match(headers.get("X-Api-Request-Id")!, /^[0-9a-f-]{36}$/);
      assert.equal(JSON.parse(String(init.body)).request.model_name, "bigmodel");
      return response("20000000", { task_id: "returned-task-id" });
    }
    assert.ok(url.endsWith("/query"));
    assert.equal(headers.get("X-Api-Request-Id"), "returned-task-id");
    assert.equal(init.body, "{}");
    if (calls === 2) return response("20000002");
    if (calls === 3) return response("20000001");
    return response("20000000", { result: { text: "你好，火山。", utterances: [] } });
  });
  await main(["basic", "https://example.com/a.mp3", "--interval", "1", "--output", output]);
  assert.equal(calls, 4);
  const files = readdirSync(output);
  assert.equal(files.length, 2);
  assert.equal(readFileSync(join(output, files.find((f) => f.endsWith(".txt"))!), "utf8"), "你好，火山。\n");
  const json = JSON.parse(readFileSync(join(output, files.find((f) => f.endsWith(".json"))!), "utf8"));
  assert.equal(json.task_id, "returned-task-id");
  assert.equal(json.logId, "local-log");
});

test("提交接口允许成功状态头与空响应体", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { headers: { "X-Api-Status-Code": "20000000" } }));
  assert.deepEqual((await requestApi("submit", "id", {}, config)).body, {});
});

test("业务错误、静音、HTTP 错误、无状态头和非法 JSON 不误报成功", async (t) => {
  const cases = [
    response("45000001"), response("20000003"), response("20000000", {}, 503),
    new Response("{}"),
    new Response("invalid", { headers: { "X-Api-Status-Code": "20000000" } }),
  ];
  t.mock.method(globalThis, "fetch", async () => cases.shift()!);
  for (const pattern of [/45000001/, /20000003/, /HTTP 503/, /缺少状态头/, /有效 JSON/]) {
    await assert.rejects(requestApi("query", "id", {}, config), pattern);
  }
});

test("轮询截止后停止并保留任务 ID", async (t) => {
  t.mock.method(globalThis, "fetch", async () => response("20000001"));
  await assert.rejects(pollTask("resume-id", config, 1, 10), /轮询超时.*resume-id/);
});

test("请求超时向调用者传播", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    init.signal!.throwIfAborted();
    return response("20000000");
  });
  await assert.rejects(requestApi("query", "id", {}, { ...config, timeout: 1 }), { name: "TimeoutError" });
});

test("CLI 帮助冒烟、非法参数失败且不访问网络", async (t) => {
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "src/huoshan-asr.ts", "--help"], { encoding: "utf8" });
  assert.equal(child.status, 0);
  assert.match(child.stdout, /huoshan:asr:basic/);
  t.mock.method(globalThis, "fetch", async () => { throw new Error("不应发起网络请求"); });
  await assert.rejects(main(["query"]), /任务 ID/);
  await assert.rejects(main(["basic", "--interval", "0"]), /必须是/);
  await assert.rejects(main(["basic", "--timeout", "NaN"]), /必须是/);
  await assert.rejects(main(["wrong"]), /参数错误/);
  await assert.rejects(main(["basic", "--unknown"]), /Unknown option/);
});

test("本地文件上传 COS 后使用返回 URL 识别；上传失败不提交", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "asr-file-"));
  const audio = join(folder, "会议 录音.MP3");
  writeFileSync(audio, "local-audio-fixture");
  const keys = ["HUOSHAN_ASR_API_KEY", "COS_SECRET_ID", "COS_SECRET_KEY", "COS_BUCKET", "COS_REGION", "KLING_API_KEY"];
  const previous = keys.map((key) => process.env[key]);
  const values = ["test-key", "test-id", "test-secret", "test-bucket-123", "ap-shanghai", ""];
  keys.forEach((key, i) => { process.env[key] = values[i]; });
  t.after(() => {
    keys.forEach((key, i) => {
      if (previous[i] === undefined) delete process.env[key];
      else process.env[key] = previous[i];
    });
    rmSync(folder, { recursive: true, force: true });
  });
  let uploads = 0;
  let failUpload = false;
  let failSign = false;
  t.mock.method(COS.prototype, "getObjectUrl", (params: COS.GetObjectUrlParams, callback: Function) => {
    assert.equal(params.Sign, true);
    assert.equal(params.Method, "GET");
    assert.equal(params.Protocol, "https:");
    assert.equal(params.Expires, 14400);
    assert.equal(params.Bucket, "test-bucket-123");
    assert.match(params.Key, /^asr\/[0-9a-f-]+\.mp3$/);
    if (failSign) callback(new Error("模拟签名失败"));
    else callback(null, { Url: "https://test.cos.example/asr/audio.mp3?q-signature=test" });
  });
  t.mock.method(COS.prototype, "putObject", (params: COS.PutObjectParams, callback: Function) => {
    uploads++;
    assert.equal(params.Bucket, "test-bucket-123");
    assert.equal(params.Region, "ap-shanghai");
    assert.match(params.Key, /^asr\/[0-9a-f-]+\.mp3$/);
    assert.equal(String(params.Body), "local-audio-fixture");
    if (failUpload) callback(new Error("模拟上传失败"));
    else callback(null, { statusCode: 200, Location: "test.cos.example/asr/audio.mp3" });
  });
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests++;
    assert.equal(uploads, 1);
    if (url.endsWith("/submit")) {
      const body = JSON.parse(String(init.body));
      assert.equal(body.audio.url, "https://test.cos.example/asr/audio.mp3?q-signature=test");
      assert.equal(body.audio.format, "mp3");
      return response("20000000", { task_id: "local-task" });
    }
    assert.equal(new Headers(init.headers).get("X-Api-Request-Id"), "local-task");
    return response("20000000", { result: { text: "本地录音识别完成" } });
  });
  const output = join(folder, "results");
  await main(["file", audio, "--output", output]);
  assert.equal(requests, 2);
  assert.equal(readdirSync(output).length, 2);
  failUpload = true;
  await assert.rejects(main(["file", audio]), /模拟上传失败/);
  assert.equal(requests, 2);
  failUpload = false;
  failSign = true;
  await assert.rejects(main(["file", audio]), /模拟签名失败/);
  assert.equal(requests, 2);
});

test("本地文件缺失、目录、空文件和不支持的格式在上传前失败", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "asr-invalid-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const empty = join(folder, "empty.wav");
  const wrong = join(folder, "audio.xyz");
  writeFileSync(empty, "");
  writeFileSync(wrong, "audio");
  t.mock.method(COS.prototype, "putObject", () => { assert.fail("非法参数不应上传"); });
  await assert.rejects(main(["file"]), /本地文件路径/);
  await assert.rejects(main(["file", join(folder, "missing.mp3")]), /ENOENT/);
  await assert.rejects(main(["file", folder]), /必须是文件/);
  await assert.rejects(main(["file", empty]), /不能为空/);
  await assert.rejects(main(["file", wrong]), /format/);
});

test("无效 Key 显示语音鉴权修复提示", async (t) => {
  t.mock.method(globalThis, "fetch", async () => response("45000010", {}, 401));
  await assert.rejects(requestApi("submit", "id", {}, config), /语音服务拒绝.*HUOSHAN_ASR_API_KEY/);
});

test("音频下载失败显示签名与权限提示", async (t) => {
  t.mock.method(globalThis, "fetch", async () => response("45000006"));
  await assert.rejects(requestApi("query", "id", {}, config), /音频下载失败.*签名是否过期/);
});

test("专用语音 Key 优先于 ARK，未配置专用 Key 时仍可回退", async (t) => {
  const keys = ["HUOSHAN_ASR_API_KEY", "OPENSPEECH_API_KEY", "ARK_API_KEY"];
  const previous = keys.map((key) => process.env[key]);
  t.after(() => keys.forEach((key, i) => {
    if (previous[i] === undefined) delete process.env[key];
    else process.env[key] = previous[i];
  }));
  process.env.HUOSHAN_ASR_API_KEY = "speech-key";
  process.env.OPENSPEECH_API_KEY = "";
  process.env.ARK_API_KEY = "ark-key";
  let expected = "speech-key";
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get("X-Api-Key"), expected);
    return response("20000000");
  });
  await main(["submit", "https://example.com/a.mp3"]);
  delete process.env.HUOSHAN_ASR_API_KEY;
  expected = "ark-key";
  await main(["submit", "https://example.com/a.mp3"]);
});
