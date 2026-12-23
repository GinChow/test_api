import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildRequest,
  buildUrl,
  extractImages,
  extractText,
  generateImage,
  presetOptions,
  redactBody,
  saveImages,
} from "./openlux-gemini-image.ts";
import type { Config } from "./openlux-gemini-image.ts";

// 2026-11-21 Claude：只用本地模拟响应，不调用真实付费接口。
const config: Config = { apiBase: "https://openlux.example/v1beta/models", apiKey: "test-key", timeout: 1000, auth: "bearer" };
const PNG_BASE64 = Buffer.from("fake-png").toString("base64");

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

test("basic 预设与 OpenLux 文档请求体示例完全一致", async () => {
  const body = await buildRequest(presetOptions("basic"));
  assert.deepEqual(body, {
    contents: [
      {
        role: "user",
        parts: [
          {
            text: "Hi, can you create a 3d rendered image of a pig with wings and a top hat flying over a happy futuristic scifi city with lots of greenery?",
          },
        ],
      },
    ],
    generationConfig: { responseModalities: ["IMAGE"] },
    response_format: "url",
  });
});

test("官方字段：imageConfig / tools / thinkingConfig，默认 base64 时不传 response_format", async () => {
  const body = await buildRequest({
    prompt: "cat",
    model: "gemini-3-pro-image-preview",
    modalities: ["TEXT", "IMAGE"],
    aspectRatio: "16:9",
    imageSize: "4K",
    search: true,
    includeThoughts: true,
    temperature: 1,
  });
  assert.deepEqual(body.generationConfig, {
    responseModalities: ["TEXT", "IMAGE"],
    imageConfig: { aspectRatio: "16:9", imageSize: "4K" },
    temperature: 1,
    thinkingConfig: { includeThoughts: true },
  });
  assert.deepEqual(body.tools, [{ google_search: {} }]);
  assert.equal("response_format" in body, false);
});

test("参考图转为 inlineData 并排在文本之后", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "openlux-gemini-image-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "ref.jpeg");
  writeFileSync(file, "jpeg-bytes");
  const body = await buildRequest({ prompt: "edit", images: [file] });
  assert.deepEqual(body.contents[0].parts[1], {
    inlineData: { mimeType: "image/jpeg", data: Buffer.from("jpeg-bytes").toString("base64") },
  });
});

test("参数校验：比例、小写 K、空 prompt、不支持的格式", async () => {
  await assert.rejects(buildRequest({ prompt: "x", aspectRatio: "1:4" }), /aspectRatio/);
  await assert.doesNotReject(buildRequest({ prompt: "x", model: "gemini-3.1-flash-image-preview", aspectRatio: "1:4" }));
  await assert.rejects(buildRequest({ prompt: "x", model: "gemini-3-pro-image-preview", imageSize: "2k" }), /K 必须大写/);
  await assert.rejects(buildRequest({ prompt: "  " }), /prompt 不能为空/);
  await assert.rejects(buildRequest({ prompt: "x", images: ["a.gif"] }), /参考图不存在|不支持/);
});

test("URL 鉴权方式与脱敏", () => {
  assert.equal(buildUrl("gemini-2.5-flash-image", config), "https://openlux.example/v1beta/models/gemini-2.5-flash-image:generateContent");
  const keyConfig = { ...config, auth: "key" as const };
  assert.match(buildUrl("m", keyConfig), /\?key=test-key$/);
  assert.match(buildUrl("m", keyConfig, true), /\?key=\*\*\*$/);
});

test("提取图片：inlineData base64、inline_data 中的 URL、fileData、markdown 链接、thought 图", () => {
  const images = extractImages({
    candidates: [
      {
        content: {
          parts: [
            { text: "here ![img](https://cdn.example/a.png)" },
            { inlineData: { mimeType: "image/png", data: PNG_BASE64 } },
            { inline_data: { mime_type: "image/webp", data: "https://cdn.example/b.webp" } } as never,
            { fileData: { mimeType: "image/jpeg", fileUri: "https://cdn.example/c.jpg" } },
            { thought: true, inlineData: { mimeType: "image/png", data: PNG_BASE64 } },
          ],
        },
      },
    ],
  });
  assert.deepEqual(images, [
    { url: "https://cdn.example/a.png", thought: false },
    { mimeType: "image/png", base64: PNG_BASE64, thought: false },
    { mimeType: "image/webp", url: "https://cdn.example/b.webp", thought: false },
    { mimeType: "image/jpeg", url: "https://cdn.example/c.jpg", thought: false },
    { mimeType: "image/png", base64: PNG_BASE64, thought: true },
  ]);
  assert.equal(extractText({ candidates: [{ content: { parts: [{ text: "a" }, { text: "t", thought: true }, { text: "b" }] } }] }), "ab");
});

test("日志脱敏只省略长 base64，保留 URL", () => {
  const long = "A".repeat(500);
  const out = redactBody({ inlineData: { data: long }, other: { data: "https://x/" + long } });
  assert.match(out.inlineData.data, /base64 已省略，长度 500/);
  assert.equal(out.other.data, "https://x/" + long);
});

test("generateImage：成功返回、HTTP 401 错误、非 JSON 响应", async (t) => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const queue = [
    jsonResponse({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: PNG_BASE64 } }] } }] }),
    jsonResponse({ error: { message: "invalid key" } }, 401),
    new Response("<html>bad gateway</html>", { status: 200 }),
  ];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return queue.shift()!;
  });
  t.mock.method(console, "log", () => {});

  const ok = await generateImage("gemini-2.5-flash-image", { contents: [{ parts: [{ text: "x" }] }] }, config);
  assert.equal(extractImages(ok).length, 1);
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, "Bearer test-key");
  assert.equal(calls[0].init.method, "POST");

  await assert.rejects(generateImage("m", { contents: [] }, config), /HTTP 401 - invalid key/);
  await assert.rejects(generateImage("m", { contents: [] }, config), /不是合法 JSON/);
});

test("saveImages：base64 直接落盘，URL 下载落盘，thought 图带后缀", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "openlux-gemini-image-out-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(globalThis, "fetch", async () => new Response("remote-bytes", { headers: { "content-type": "image/jpeg" } }));
  t.mock.method(console, "log", () => {});
  const saved = await saveImages(
    [
      { mimeType: "image/png", base64: PNG_BASE64, thought: false },
      { url: "https://cdn.example/x", thought: false },
      { mimeType: "image/webp", base64: PNG_BASE64, thought: true },
    ],
    "case",
    dir,
    1000,
  );
  assert.deepEqual(
    saved.map((p) => p.slice(dir.length + 1)),
    ["case_1.png", "case_2.jpg", "case_3_thought.webp"],
  );
  assert.equal(readFileSync(saved[0], "utf-8"), "fake-png");
  assert.equal(readFileSync(saved[1], "utf-8"), "remote-bytes");
});
