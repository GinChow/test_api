import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { resolve, join, basename } from "node:path";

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

type YunwuSize = "720x1280" | "1280x720";
type YunwuModel = "veo_3_1" | "veo_3_1-fast" | "veo_3_1-lite" | "veo_3_1-lite-4K" | "veo3.1-pro";

interface YunwuVideoRequest {
  model: YunwuModel;
  prompt: string;
  seconds: string;
  input_reference?: string;
  size: YunwuSize;
  watermark?: string;
}

interface YunwuVideoResponse {
  [key: string]: unknown;
}

const API_URL = "https://yunwu.ai/v1/videos";
const QUERY_API_URL = "https://yunwu.ai/v1/video/query";
const API_KEY = process.env.KLING_API_KEY;
const OUTPUT_DIR = resolve(import.meta.dirname ?? ".", "../output");
const REQUEST_TIMEOUT_MS = Number(process.env.YUNWU_TIMEOUT_MS ?? "120000");
const POLL_INTERVAL_MS = Number(process.env.YUNWU_POLL_INTERVAL_MS ?? "10000");
const POLL_MAX_RETRIES = Number(process.env.YUNWU_POLL_MAX_RETRIES ?? "60");
const ALLOWED_SIZES: YunwuSize[] = ["720x1280", "1280x720"];
const ALLOWED_MODELS: YunwuModel[] = [
  "veo_3_1",
  "veo_3_1-fast",
  "veo_3_1-lite",
  "veo_3_1-lite-4K",
  "veo3.1-pro",
];

if (!API_KEY || API_KEY === "your_api_key_here") {
  console.error("请在 .env 文件中设置 KLING_API_KEY");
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
  const detail = obj.detail as Record<string, unknown> | undefined;
  const candidates = [obj.status, detail?.status, detail?.video_generation_status, detail?.upsample_status];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.toLowerCase();
    }
  }
  return undefined;
}

function isCompletedStatus(status: string): boolean {
  return [
    "completed",
    "success",
    "succeed",
    "done",
    "finish",
    "finished",
    "media_generation_status_successful",
  ].includes(status);
}

function isFailedStatus(status: string): boolean {
  return [
    "failed",
    "error",
    "canceled",
    "cancelled",
    "media_generation_status_failed",
  ].includes(status);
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
}

async function tryDownloadVideos(response: YunwuVideoResponse, prefix: string): Promise<void> {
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

async function queryTask(taskId: string): Promise<YunwuVideoResponse> {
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
  const json = (await res.json()) as YunwuVideoResponse;
  console.log(`[响应] HTTP ${res.status}`);
  console.log(JSON.stringify(json, null, 2));

  if (!res.ok) {
    const obj = json as { error?: { message?: string }; message?: string };
    const message = obj.error?.message ?? obj.message ?? "未知错误";
    throw new Error(`查询失败: HTTP ${res.status} - ${message}`);
  }
  return json;
}

async function waitForCompletion(taskId: string): Promise<YunwuVideoResponse> {
  console.log(`\n[轮询] 任务ID: ${taskId}，间隔 ${POLL_INTERVAL_MS / 1000}s，最多 ${POLL_MAX_RETRIES} 次`);
  for (let i = 0; i < POLL_MAX_RETRIES; i++) {
    if (i > 0) {
      await new Promise((resolveSleep) => setTimeout(resolveSleep, POLL_INTERVAL_MS));
    }
    const result = await queryTask(taskId);
    const status = extractStatus(result);
    const urls = collectUrls(result);
    console.log(`[轮询] 第 ${i + 1} 次，状态: ${status ?? "unknown"}，视频URL数: ${urls.length}`);

    if (urls.length > 0 && status && isCompletedStatus(status)) {
      return result;
    }
    if (status && isFailedStatus(status)) {
      throw new Error(`任务已结束且失败，状态: ${status}`);
    }
    if (urls.length > 0 && !status) {
      return result;
    }
  }
  throw new Error(`轮询超时: ${POLL_MAX_RETRIES} 次后任务仍未完成`);
}

async function createVideo(params: YunwuVideoRequest): Promise<YunwuVideoResponse> {
  const form = new FormData();
  form.append("model", params.model);
  form.append("prompt", params.prompt);
  form.append("seconds", params.seconds);
  form.append("size", params.size);
  if (params.watermark) {
    form.append("watermark", params.watermark);
  }

  let absFile: string | undefined;
  if (params.input_reference) {
    absFile = resolve(params.input_reference);
    if (!existsSync(absFile)) {
      throw new Error(`input_reference 文件不存在: ${absFile}`);
    }
    const fileBuffer = readFileSync(absFile);
    const fileBlob = new Blob([fileBuffer]);
    form.append("input_reference", fileBlob, basename(absFile));
  }

  console.log(`\n[请求] POST ${API_URL}`);
  console.log("[参数]", JSON.stringify({
    model: params.model,
    prompt: params.prompt,
    seconds: params.seconds,
    size: params.size,
    watermark: params.watermark,
    input_reference: absFile,
  }, null, 2));
  console.log(`[状态] 等待接口响应中（超时 ${Math.floor(REQUEST_TIMEOUT_MS / 1000)}s）...`);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let res: Response;
  try {
    res = await fetch(API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${API_KEY}`,
      },
      body: form,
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

  const json = (await res.json()) as YunwuVideoResponse;
  console.log(`[响应] HTTP ${res.status}`);
  console.log(JSON.stringify(json, null, 2));

  if (!res.ok) {
    const message = ((json as { error?: { message?: string } })?.error?.message ?? "未知错误");
    throw new Error(`请求失败: HTTP ${res.status} - ${message}`);
  }
  return json;
}

async function testBasic() {
  console.log("\n========== Yunwu OpenAI视频(带图) 基础测试 ==========");
  const createResponse = await createVideo({
    model: "veo_3_1-fast",
    prompt: "让牛快乐的跳科目三",
    seconds: "8",
    size: "1280x720",
    watermark: "false",
  });
  const taskId = extractTaskId(createResponse);
  if (!taskId) {
    console.log("[轮询] 未从创建响应中识别出任务ID，尝试直接下载创建响应中的视频");
    await tryDownloadVideos(createResponse, "yunwu_video_basic_direct");
    return;
  }
  const finalResult = await waitForCompletion(taskId);
  await tryDownloadVideos(finalResult, "yunwu_video_basic");
}

async function testCustom() {
  const args = process.argv.slice(3);
  if (args.length === 0) {
    console.error("用法: ... custom <prompt> [--image <path>] [--model veo_3_1|veo_3_1-fast|veo_3_1-lite|veo_3_1-lite-4K|veo3.1-pro] [--seconds 8] [--size 1280x720|720x1280] [--watermark false]");
    console.error("或:   ... custom <image_path> <prompt> [其他选项]");
    process.exit(1);
  }

  let inputReference: string | undefined;
  let model: YunwuModel = "veo_3_1-fast";
  let seconds = "8";
  let size: YunwuSize = "1280x720";
  let watermark: string | undefined = "false";
  const positionalTokens: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--model" || arg === "-m") {
      model = args[++i] as YunwuModel;
    } else if (arg === "--seconds" || arg === "-d") {
      seconds = args[++i];
    } else if (arg === "--size" || arg === "-s") {
      size = args[++i] as YunwuSize;
    } else if (arg === "--watermark" || arg === "-w") {
      watermark = args[++i];
    } else if (arg === "--image" || arg === "-i") {
      inputReference = args[++i];
    } else if (!arg.startsWith("-")) {
      positionalTokens.push(arg);
    }
  }

  if (positionalTokens.length > 1 && existsSync(resolve(positionalTokens[0]))) {
    inputReference = positionalTokens[0];
    positionalTokens.shift();
  }

  const prompt = positionalTokens.join(" ").trim();
  if (!prompt) {
    console.error("错误: 必须提供 prompt");
    process.exit(1);
  }
  if (!ALLOWED_SIZES.includes(size)) {
    console.error(`错误: size 不在可选值中: ${size}`);
    console.error(`可选 size: ${ALLOWED_SIZES.join(" | ")}`);
    process.exit(1);
  }
  if (!ALLOWED_MODELS.includes(model)) {
    console.error(`错误: model 不在可选值中: ${model}`);
    console.error(`可选 model: ${ALLOWED_MODELS.join(" | ")}`);
    process.exit(1);
  }
  if (Number(seconds) < 1) {
    console.error("错误: seconds 必须 >= 1");
    process.exit(1);
  }

  console.log("\n========== Yunwu OpenAI视频(带图) 自定义参数 ==========");
  const createResponse = await createVideo({
    model,
    prompt,
    seconds,
    input_reference: inputReference,
    size,
    watermark,
  });
  const taskId = extractTaskId(createResponse);
  if (!taskId) {
    console.log("[轮询] 未从创建响应中识别出任务ID，尝试直接下载创建响应中的视频");
    await tryDownloadVideos(createResponse, "yunwu_video_custom_direct");
    return;
  }
  const finalResult = await waitForCompletion(taskId);
  await tryDownloadVideos(finalResult, "yunwu_video_custom");
}

async function testQuery() {
  const taskId = process.argv[3];
  if (!taskId) {
    console.error("用法: ... query <task_id>");
    process.exit(1);
  }
  const result = await waitForCompletion(taskId);
  await tryDownloadVideos(result, "yunwu_video_query");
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
