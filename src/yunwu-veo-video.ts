import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";

function loadEnv() {
  try {
    const envPath = resolve(import.meta.dirname ?? ".", "../.env");
    const content = readFileSync(envPath, "utf-8");
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const idx = trimmed.indexOf("=");
      if (idx === -1) continue;
      const key = trimmed.slice(0, idx).trim();
      const value = trimmed.slice(idx + 1).trim();
      if (!process.env[key]) process.env[key] = value;
    }
  } catch {
    // .env 文件不存在时忽略
  }
}
loadEnv();

type AspectRatio = "16:9" | "9:16";

interface YunwuVeoRequest {
  model: string;
  prompt: string;
  images?: string[];
  enhance_prompt?: boolean;
  enable_upsample?: boolean;
  aspect_ratio?: AspectRatio;
  veo_fl_close?: boolean;
}

interface YunwuVeoResponse {
  [key: string]: unknown;
}

const CREATE_API_URL = "https://yunwu.ai/v1/video/create";
const QUERY_API_URL = "https://yunwu.ai/v1/video/query";
const API_KEY = process.env.YUNWU_API_KEY ?? process.env.KLING_API_KEY;
const OUTPUT_DIR = resolve(import.meta.dirname ?? ".", "../output");
const REQUEST_TIMEOUT_MS = Number(process.env.YUNWU_TIMEOUT_MS ?? "120000");
const POLL_INTERVAL_MS = Number(process.env.YUNWU_POLL_INTERVAL_MS ?? "10000");
const POLL_MAX_RETRIES = Number(process.env.YUNWU_POLL_MAX_RETRIES ?? "60");
const ALLOWED_RATIOS: AspectRatio[] = ["16:9", "9:16"];

// 文档枚举值 + images 支持段落中出现的 3.1 系列，仅作提示用，不强制校验
const KNOWN_MODELS = [
  "veo2",
  "veo2-fast",
  "veo2-fast-frames",
  "veo2-fast-components",
  "veo2-pro",
  "veo3",
  "veo3-fast",
  "veo3-pro",
  "veo3-pro-frames",
  "veo3-fast-frames",
  "veo3-frames",
  "veo_3_1",
  "veo_3_1-fast",
  "veo_3_1-components",
  "veo3.1",
  "veo3.1-fast",
  "veo3.1-pro",
  "veo3.1-4k",
  "veo3.1-pro-4k",
  "veo3.1-components",
  "veo3.1-fast-components",
  "veo3.1-components-4k",
];

if (!API_KEY || API_KEY === "your_api_key_here") {
  console.error("请在 .env 文件中设置 YUNWU_API_KEY（或 KLING_API_KEY）");
  process.exit(1);
}

function collectUrls(payload: unknown): string[] {
  const urls: string[] = [];
  const queue: unknown[] = [payload];
  const seen = new Set<unknown>();

  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);

    if (Array.isArray(cur)) {
      for (const item of cur) queue.push(item);
      continue;
    }

    const obj = cur as Record<string, unknown>;
    for (const [key, value] of Object.entries(obj)) {
      if (typeof value === "string" && /^https?:\/\//.test(value) && isVideoUrl(value, key)) {
        urls.push(value);
      } else if (typeof value === "object" && value !== null) {
        queue.push(value);
      }
    }
  }

  return [...new Set(urls)];
}

function isVideoUrl(url: string, keyHint?: string): boolean {
  const lowerUrl = url.toLowerCase();
  if (/\.(mp4|mov|m4v|webm)(\?|$)/i.test(lowerUrl)) return true;
  const key = (keyHint ?? "").toLowerCase();
  return key.includes("video");
}

function extractTaskId(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const queue: unknown[] = [payload];
  const seen = new Set<unknown>();

  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);

    if (Array.isArray(cur)) {
      for (const item of cur) queue.push(item);
      continue;
    }

    const obj = cur as Record<string, unknown>;
    const direct = obj.id ?? obj.task_id ?? obj.taskId ?? obj.video_id ?? obj.videoId;
    if (typeof direct === "string" && direct.trim()) {
      return direct;
    }
    for (const value of Object.values(obj)) {
      if (typeof value === "object" && value !== null) queue.push(value);
    }
  }
  return undefined;
}

function extractStatus(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const obj = payload as Record<string, unknown>;
  const candidates = [obj.status, obj.task_status];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.toLowerCase();
    }
  }
  return undefined;
}

function isCompletedStatus(status: string): boolean {
  return ["completed", "success", "succeed", "succeeded", "done", "finish", "finished"].includes(status);
}

function isFailedStatus(status: string): boolean {
  return ["failed", "fail", "error", "canceled", "cancelled"].includes(status);
}

async function downloadFile(url: string, filePath: string): Promise<void> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`下载失败: HTTP ${res.status}, url=${url}`);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  writeFileSync(filePath, buffer);
  console.log(`[下载] ${url}`);
  console.log(`  -> ${filePath}`);
  console.log(`  完成，文件大小: ${(buffer.length / 1024 / 1024).toFixed(2)} MB`);
}

async function tryDownloadVideos(response: YunwuVeoResponse, prefix: string): Promise<void> {
  const urls = collectUrls(response);
  if (urls.length === 0) {
    console.log("[下载] 未在响应中找到可下载 URL，跳过下载");
    return;
  }

  if (!existsSync(OUTPUT_DIR)) {
    mkdirSync(OUTPUT_DIR, { recursive: true });
  }

  for (let i = 0; i < urls.length; i++) {
    const fileName = `${prefix}_${Date.now()}_${i + 1}.mp4`;
    await downloadFile(urls[i], join(OUTPUT_DIR, fileName));
  }
}

async function queryTask(taskId: string): Promise<YunwuVeoResponse> {
  const url = new URL(QUERY_API_URL);
  url.searchParams.set("id", taskId);
  console.log(`\n[查询] GET ${url.toString()}`);

  const res = await fetch(url, {
    method: "GET",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${API_KEY}`,
    },
  });
  const json = (await res.json()) as YunwuVeoResponse;
  console.log(`[响应] HTTP ${res.status}`);
  console.log(JSON.stringify(json, null, 2));

  if (!res.ok) {
    const obj = json as { error?: { message?: string }; message?: string };
    const message = obj.error?.message ?? obj.message ?? "未知错误";
    throw new Error(`查询失败: HTTP ${res.status} - ${message}`);
  }
  return json;
}

async function waitForCompletion(taskId: string): Promise<YunwuVeoResponse> {
  console.log(`\n[轮询] 任务ID: ${taskId}，间隔 ${POLL_INTERVAL_MS / 1000}s，最多 ${POLL_MAX_RETRIES} 次`);
  for (let i = 0; i < POLL_MAX_RETRIES; i++) {
    if (i > 0) {
      await new Promise((resolveSleep) => setTimeout(resolveSleep, POLL_INTERVAL_MS));
    }
    const result = await queryTask(taskId);
    const status = extractStatus(result);
    const urls = collectUrls(result);
    console.log(`[轮询] 第 ${i + 1} 次，状态: ${status ?? "unknown"}，视频URL数: ${urls.length}`);

    if (urls.length > 0 && (!status || isCompletedStatus(status))) {
      return result;
    }
    if (status && isFailedStatus(status)) {
      throw new Error(`任务已结束且失败，状态: ${status}`);
    }
  }
  throw new Error(`轮询超时: ${POLL_MAX_RETRIES} 次后任务仍未完成`);
}

async function createVideo(params: YunwuVeoRequest): Promise<YunwuVeoResponse> {
  const body: Record<string, unknown> = {
    model: params.model,
    prompt: params.prompt,
    enhance_prompt: params.enhance_prompt ?? true,
    enable_upsample: params.enable_upsample ?? false,
    aspect_ratio: params.aspect_ratio ?? "16:9",
    veo_fl_close: params.veo_fl_close ?? false,
  };
  if (params.images && params.images.length > 0) {
    body.images = params.images;
  }

  console.log(`\n[请求] POST ${CREATE_API_URL}`);
  console.log("[参数]", JSON.stringify(body, null, 2));
  console.log(`[状态] 等待接口响应中（超时 ${Math.floor(REQUEST_TIMEOUT_MS / 1000)}s）...`);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let res: Response;
  try {
    res = await fetch(CREATE_API_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: `Bearer ${API_KEY}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(`请求超时: 超过 ${Math.floor(REQUEST_TIMEOUT_MS / 1000)}s 未收到响应`);
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }

  const json = (await res.json()) as YunwuVeoResponse;
  console.log(`[响应] HTTP ${res.status}`);
  console.log(JSON.stringify(json, null, 2));

  if (!res.ok) {
    const message = ((json as { error?: { message?: string } })?.error?.message ?? "未知错误");
    throw new Error(`请求失败: HTTP ${res.status} - ${message}`);
  }
  return json;
}

async function testBasic() {
  console.log("\n========== Yunwu VEO 视频(参考图) 基础测试 ==========");
  const createResponse = await createVideo({
    model: "veo3.1-fast",
    prompt: "牛飞上天了",
    images: [
      "https://filesystem.site/cdn/20250612/VfgB5ubjInVt8sG6rzMppxnu7gEfde.png",
      "https://filesystem.site/cdn/20250612/998IGmUiM2koBGZM3UnZeImbPBNIUL.png",
      "https://iknow-pic.cdn.bcebos.com/5882b2b7d0a20cf4ced1ab5f64094b36adaf99e9",
    ],
    enhance_prompt: true,
    enable_upsample: true,
    aspect_ratio: "16:9",
    veo_fl_close: true,
  });
  const taskId = extractTaskId(createResponse);
  if (!taskId) {
    console.log("[轮询] 未从创建响应中识别出任务ID，尝试直接下载创建响应中的视频");
    await tryDownloadVideos(createResponse, "yunwu_veo_basic_direct");
    return;
  }
  const finalResult = await waitForCompletion(taskId);
  await tryDownloadVideos(finalResult, "yunwu_veo_basic");
}

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return value === "true" || value === "1" || value === "yes";
}

async function testCustom() {
  const args = process.argv.slice(3);
  if (args.length === 0) {
    console.error(
      "用法: ... custom <prompt> [--model veo3.1-fast] [--image <url>]... [--ratio 16:9|9:16] [--enhance true|false] [--upsample true|false] [--fl-close true|false]",
    );
    console.error(`已知 model: ${KNOWN_MODELS.join(" | ")}`);
    process.exit(1);
  }

  let model = "veo3.1-fast";
  let ratio: AspectRatio = "16:9";
  let enhancePrompt = true;
  let enableUpsample = false;
  let veoFlClose = false;
  const images: string[] = [];
  const positionalTokens: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--model" || arg === "-m") {
      model = args[++i];
    } else if (arg === "--ratio" || arg === "-r") {
      ratio = args[++i] as AspectRatio;
    } else if (arg === "--image" || arg === "-i") {
      images.push(args[++i]);
    } else if (arg === "--enhance" || arg === "-e") {
      enhancePrompt = parseBool(args[++i], true);
    } else if (arg === "--upsample" || arg === "-u") {
      enableUpsample = parseBool(args[++i], false);
    } else if (arg === "--fl-close") {
      veoFlClose = parseBool(args[++i], false);
    } else if (!arg.startsWith("-")) {
      positionalTokens.push(arg);
    }
  }

  const prompt = positionalTokens.join(" ").trim();
  if (!prompt) {
    console.error("错误: 必须提供 prompt");
    process.exit(1);
  }
  if (!ALLOWED_RATIOS.includes(ratio)) {
    console.error(`错误: aspect_ratio 不在可选值中: ${ratio}`);
    console.error(`可选 aspect_ratio: ${ALLOWED_RATIOS.join(" | ")}`);
    process.exit(1);
  }
  if (!KNOWN_MODELS.includes(model)) {
    console.warn(`[提示] model "${model}" 不在已知列表中，仍按原样提交`);
  }

  console.log("\n========== Yunwu VEO 视频(参考图) 自定义参数 ==========");
  const createResponse = await createVideo({
    model,
    prompt,
    images: images.length > 0 ? images : undefined,
    enhance_prompt: enhancePrompt,
    enable_upsample: enableUpsample,
    aspect_ratio: ratio,
    veo_fl_close: veoFlClose,
  });
  const taskId = extractTaskId(createResponse);
  if (!taskId) {
    console.log("[轮询] 未从创建响应中识别出任务ID，尝试直接下载创建响应中的视频");
    await tryDownloadVideos(createResponse, "yunwu_veo_custom_direct");
    return;
  }
  const finalResult = await waitForCompletion(taskId);
  await tryDownloadVideos(finalResult, "yunwu_veo_custom");
}

async function testQuery() {
  const taskId = process.argv[3];
  if (!taskId) {
    console.error("用法: ... query <task_id>");
    process.exit(1);
  }
  const result = await waitForCompletion(taskId);
  await tryDownloadVideos(result, "yunwu_veo_query");
}

const testMap: Record<string, () => Promise<void>> = {
  basic: testBasic,
  custom: testCustom,
  query: testQuery,
};

const testName = process.argv[2] ?? "basic";
const runner = testMap[testName];

if (!runner) {
  console.error(`未知测试: ${testName}`);
  console.log("可用: basic | custom | query");
  process.exit(1);
}

runner().catch((err) => {
  console.error("执行出错:", err);
  process.exit(1);
});
