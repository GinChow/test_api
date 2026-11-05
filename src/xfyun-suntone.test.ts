import assert from "node:assert/strict";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeResult, endpoint, evaluate, frames, main, signedUrl, handshakeMessage } from "./xfyun-suntone.ts";

test("握手错误保留服务端原因并解释密钥和签名问题", () => {
  assert.match(handshakeMessage(401, '{"message":"HMAC signature cannot be verified: apikey not found"}'), /HTTP 401.*apikey not found.*XFYUN_API_KEY/);
  assert.match(handshakeMessage(401, "HMAC signature does not match"), /同一应用/);
  assert.match(handshakeMessage(403, "invalid date"), /系统时间/);
});

// 2026-10-28 Codex：使用本地模拟验证协议，不产生远程调用。
const options = { appId: "test", lang: "cn", core: "sent", text: "你好", encoding: "lame", sampleRate: 16000, bitDepth: 16 };
const encoded = Buffer.from('{"result":{"overall":95}}').toString("base64");
function reply(status = 2) {
  return JSON.stringify({ header: { code: 0, status, sid: "local-sid" }, payload: { result: { text: encoded } } });
}

test("签名与文档固定向量一致，按语言选择路由", () => {
  const url = new URL(signedUrl(endpoint("cn"), "apikeyXXXXXXXXXXXXXXXXXXXXXXXXXX", "apisecretXXXXXXXXXXXXXXXXXXXXXXX", "Tue, 16 Aug 2022 08:28:38 GMT"));
  const auth = Buffer.from(url.searchParams.get("authorization")!, "base64").toString();
  assert.ok(auth.includes('signature="KsHklEYbvcHbbWKJzCCRvhFgIyuVJ0LG1s5MCN/02sY="'));
  assert.equal(url.searchParams.get("date"), "Tue, 16 Aug 2022 08:28:38 GMT");
  assert.equal(endpoint("en"), endpoint("cn"));
  assert.ok(endpoint("jp").endsWith("sffc17cdb"));
});

test("单帧、多帧、整除边界及音频无损重组", () => {
  for (const size of [1, 4, 8, 10]) {
    const audio = Buffer.alloc(size, 123);
    const items = [...frames(audio, options, 4)];
    assert.deepEqual(items.map((f) => f.header.status), size <= 4 ? [2] : size === 8 ? [0, 2] : [0, 1, 2]);
    items.forEach((f, i) => { assert.equal(f.payload.data.seq, i); assert.equal(f.payload.data.status, f.header.status); });
    assert.deepEqual(Buffer.concat(items.map((f) => Buffer.from(f.payload.data.audio, "base64"))), audio);
    assert.equal(items[0].parameter.st.refText, "你好");
  }
  assert.throws(() => [...frames(Buffer.alloc(0), options, 4)], /不能为空/);
  assert.throws(() => [...frames(Buffer.alloc(1), options, 0)], /正整数/);
});

test("返回文本支持中文与 gzip", () => {
  const bytes = Buffer.from("你好");
  assert.equal(decodeResult({ text: bytes.toString("base64") }), "你好");
  assert.equal(decodeResult({ text: gzipSync(bytes).toString("base64"), compress: "gzip" }), "你好");
  assert.throws(() => decodeResult({ text: "x", compress: "unknown" }), /未知/);
});

test("段落模式开启词级评分，其他模式不传段落专用参数", () => {
  for (const core of ["para", "sent", "word"]) {
    const request = [...frames(Buffer.from("audio"), { ...options, core }, 100)][0];
    assert.equal(request.parameter.st.paragraph_need_word_score, core === "para" ? 1 : undefined);
  }
});

function mockSocket(respond: (ws: FakeSocket, frame: any) => void) {
  class Socket extends FakeSocket {
    constructor() { super(); queueMicrotask(() => this.dispatchEvent(new Event("open"))); }
    send(data: string) { respond(this, JSON.parse(data)); }
  }
  const original = globalThis.WebSocket;
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  return () => { globalThis.WebSocket = original; };
}

class FakeSocket extends EventTarget {
  closed = false;
  close() { this.closed = true; }
  message(data: string) { this.dispatchEvent(new MessageEvent("message", { data })); }
}

test("完整 CLI 流程：分帧上传、解码、保存结果", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "suntone-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const key of ["XFYUN_APP_ID", "XFYUN_API_KEY", "XFYUN_API_SECRET"]) {
    const old = process.env[key]; process.env[key] = "test";
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const statuses: number[] = [];
  t.after(mockSocket((ws, frame) => {
    statuses.push(frame.header.status);
    if (frame.header.status === 2) queueMicrotask(() => ws.message(reply()));
  }));
  writeFileSync(join(dir, "sample.mp3"), Buffer.alloc(10));
  await main(["--audio", join(dir, "sample.mp3"), "--text", "你好", "--chunk-size", "4", "--interval", "0", "--output", dir]);
  assert.deepEqual(statuses, [0, 1, 2]);
  const file = readdirSync(dir).find((f) => f.endsWith(".json"))!;
  const saved = JSON.parse(readFileSync(join(dir, file), "utf8"));
  assert.equal(saved.result.result.overall, 95);
  assert.equal(saved.sid, "local-sid");
});

test("业务错误、非法 JSON、空结果、断连、连接错误和超时均失败", async () => {
  for (const [action, pattern] of [
    [(ws: FakeSocket) => ws.message(JSON.stringify({ header: { code: 101, message: "bad", sid: "err" } })), /code=101/],
    [(ws: FakeSocket) => ws.message("bad-json"), /JSON/],
    [(ws: FakeSocket) => ws.message('{"header":{"code":0,"status":2}}'), /未返回/],
    [(ws: FakeSocket) => ws.dispatchEvent(new Event("close")), /提前断开/],
    [(ws: FakeSocket) => ws.dispatchEvent(new Event("error")), /连接失败/],
    [(_ws: FakeSocket) => {}, /超时/],
  ] as const) {
    const restore = mockSocket((ws) => queueMicrotask(() => action(ws)));
    try { await assert.rejects(evaluate("ws://local", Buffer.from("a"), options, 1, 0, 20), pattern); }
    finally { restore(); }
  }
});

test("帮助可无凭证运行，非法参数在联网前报错", async () => {
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "src/xfyun-suntone.ts", "--help"], { encoding: "utf8" });
  assert.equal(child.status, 0);
  assert.match(child.stdout, /XFYUN_APP_ID/);
  await assert.rejects(main([]), /--audio/);
  await assert.rejects(main(["--audio", "a.mp3", "--text", "x", "--text-file", "a.txt"]), /只能提供一个/);
  await assert.rejects(main(["--audio", "a.wav", "--text", "x"]), /仅支持/);
  await assert.rejects(main(["--audio", "a.mp3", "--text", "x", "--sample-rate", "44100"]), /采样率/);
  await assert.rejects(main(["--audio", "a.mp3", "--text", "x".repeat(4097)]), /4096/);
});
