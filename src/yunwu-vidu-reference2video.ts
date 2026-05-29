import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";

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

type ViduRefModel = "viduq3-mix" | "viduq3" | "viduq2-pro" | "viduq2" | "viduq1" | "vidu2.0";
type AspectRatio = "1:1" | "9:16" | "16:9" | "3:4" | "4:3" | "auto";
type Resolution = "360p" | "540p" | "720p" | "1080p";
type MovementAmplitude = "auto" | "small" | "medium" | "large";
type WmPosition = "1" | "2" | "3" | "4";

interface Reference2VideoRequest {
  model: ViduRefModel;
  images?: string[];
  videos?: string[];
  sounds?: string[];
  prompt: string;
  bgm?: boolean;
  audio?: boolean;
  duration?: number;
  seed?: number;
  aspect_ratio?: AspectRatio;
  resolution?: Resolution;
  movement_amplitude?: MovementAmplitude;
  payload?: string;
  watermark?: boolean;
  wm_position?: WmPosition;
  wm_url?: string;
  meta_data?: string;
  callback_url?: string;
}

interface ApiResponse {
  [key: string]: unknown;
}

const API_URL = "https://yunwu.ai/ent/v2/reference2video";
const TASK_QUERY_URL = "https://yunwu.ai/ent/v2/tasks";
const API_KEY = process.env.KLING_API_KEY;
const OUTPUT_DIR = resolve(import.meta.dirname ?? ".", "../output");
const POLL_INTERVAL_MS = Number(process.env.VIDU_POLL_INTERVAL_MS ?? "10000");
const POLL_MAX_RETRIES = Number(process.env.VIDU_POLL_MAX_RETRIES ?? "60");
const ALLOWED_MODELS: ViduRefModel[] = ["viduq3-mix", "viduq3", "viduq2-pro", "viduq2", "viduq1", "vidu2.0"];

if (!API_KEY || API_KEY === "your_api_key_here") {
  console.error("请在 .env 文件中设置 KLING_API_KEY");
  process.exit(1);
}

function parseBooleanArg(value: string, name: string): boolean {
  const v = value.trim().toLowerCase();
  if (v === "true") return true;
  if (v === "false") return false;
  throw new Error(`${name} 只能是 true 或 false`);
}

function getMimeByExt(filePath: string, mediaType: "image" | "video" | "audio"): string {
  const ext = extname(filePath).toLowerCase();
  if (mediaType === "image") {
    if (ext === ".png") return "image/png";
    if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
    if (ext === ".webp") return "image/webp";
    return "application/octet-stream";
  }
  if (mediaType === "video") {
    if (ext === ".mp4") return "video/mp4";
    if (ext === ".avi") return "video/x-msvideo";
    if (ext === ".mov") return "video/quicktime";
    return "application/octet-stream";
  }
  if (ext === ".mp3") return "audio/mpeg";
  return "application/octet-stream";
}

function resolveMediaInput(input: string, mediaType: "image" | "video" | "audio"): string {
  if (input.startsWith("http://") || input.startsWith("https://")) return input;
  if (input.startsWith(`data:${mediaType}/`)) return input;

  const absPath = resolve(input);
  const fileBuffer = readFileSync(absPath);
  const mime = getMimeByExt(absPath, mediaType);
  const base64 = fileBuffer.toString("base64");
  return `data:${mime};base64,${base64}`;
}

function compactArray<T>(arr: T[]): T[] {
  return arr.filter((item) => item !== undefined && item !== null && `${item}`.trim() !== "");
}

function parseListArg(value: string): string[] {
  return compactArray(value.split(",").map((s) => s.trim()));
}

function consumeMultiValues(args: string[], index: number): { values: string[]; nextIndex: number } {
  const values: string[] = [];
  let i = index + 1;
  while (i < args.length && !args[i].startsWith("-")) {
    values.push(...parseListArg(args[i]));
    i++;
  }
  return { values, nextIndex: i - 1 };
}

async function createTask(params: Reference2VideoRequest): Promise<ApiResponse> {
  console.log(`\n[请求] POST ${API_URL}`);
  const logParams: Record<string, unknown> = {
    ...params,
    images: params.images?.map((x) => (x.startsWith("data:image/") ? `[data-url base64, length=${x.length}]` : x)),
    videos: params.videos?.map((x) => (x.startsWith("data:video/") ? `[data-url base64, length=${x.length}]` : x)),
    sounds: params.sounds?.map((x) => (x.startsWith("data:audio/") ? `[data-url base64, length=${x.length}]` : x)),
  };
  console.log("[参数]", JSON.stringify(logParams, null, 2));

  const res = await fetch(API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${API_KEY}`,
    },
    body: JSON.stringify(params),
  });

  const json = (await res.json()) as ApiResponse;
  console.log(`[响应] HTTP ${res.status}`);
  console.log(JSON.stringify(json, null, 2));

  if (!res.ok) {
    const obj = json as { error?: { message?: string }; message?: string };
    const message = obj.error?.message ?? obj.message ?? "未知错误";
    throw new Error(`请求失败: HTTP ${res.status} - ${message}`);
  }
  return json;
}

async function getTaskResult(taskId: string): Promise<ApiResponse> {
  const url = `${TASK_QUERY_URL}/${taskId}/creations`;
  console.log(`\n[查询] GET ${url}`);

  const res = await fetch(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${API_KEY}` },
  });

  const json = (await res.json()) as ApiResponse;
  console.log(`[响应] HTTP ${res.status}`);
  console.log(JSON.stringify(json, null, 2));

  if (!res.ok) {
    const message = ((json as { error?: { message?: string } })?.error?.message ?? "未知错误");
    throw new Error(`查询失败: HTTP ${res.status} - ${message}`);
  }
  return json;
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
    const direct = obj.task_id ?? obj.taskId ?? obj.id ?? obj.creation_id ?? obj.creationId;
    if (typeof direct === "string" && direct.trim()) return direct;

    for (const value of Object.values(obj)) {
      if (typeof value === "object" && value !== null) queue.push(value);
    }
  }
  return undefined;
}

function extractStatus(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const obj = payload as Record<string, unknown>;
  const response = obj.Response as Record<string, unknown> | undefined;
  const aigcImageTask = response?.AigcImageTask as Record<string, unknown> | undefined;
  const candidates = [
    obj.state,
    obj.status,
    obj.Status,
    obj.task_status,
    (obj.data as Record<string, unknown> | undefined)?.status,
    (obj.data as Record<string, unknown> | undefined)?.task_status,
    response?.Status,
    aigcImageTask?.Status,
  ];
  for (const item of candidates) {
    if (typeof item === "string") return item.toLowerCase();
  }
  return undefined;
}

function hasReadyCreation(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  const obj = payload as Record<string, unknown>;
  const creations = obj.creations;
  if (!Array.isArray(creations) || creations.length === 0) return false;
  for (const item of creations) {
    if (!item || typeof item !== "object") continue;
    const url = (item as Record<string, unknown>).url;
    if (typeof url === "string" && url.trim()) return true;
  }
  return false;
}

function extractCreationVideoUrls(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const obj = payload as Record<string, unknown>;
  const creations = obj.creations;
  if (!Array.isArray(creations)) return [];

  const urls: string[] = [];
  for (const item of creations) {
    if (!item || typeof item !== "object") continue;
    const url = (item as Record<string, unknown>).url;
    if (typeof url === "string" && /^https?:\/\//.test(url)) {
      urls.push(url);
    }
  }
  return [...new Set(urls)];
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

async function tryDownloadVideos(response: ApiResponse, prefix: string): Promise<void> {
  const urls = extractCreationVideoUrls(response);
  if (urls.length === 0) {
    console.log("[下载] 未在结果中找到 creations.url，跳过下载");
    return;
  }

  if (!existsSync(OUTPUT_DIR)) {
    mkdirSync(OUTPUT_DIR, { recursive: true });
  }

  for (let i = 0; i < urls.length; i++) {
    const fileName = `${prefix}_${Date.now()}_${i}.mp4`;
    await downloadFile(urls[i], join(OUTPUT_DIR, fileName));
  }
}

async function waitForCompletion(taskId: string): Promise<ApiResponse> {
  console.log(`\n[轮询] 任务ID: ${taskId}，间隔 ${POLL_INTERVAL_MS / 1000}s，最多 ${POLL_MAX_RETRIES} 次`);
  for (let i = 0; i < POLL_MAX_RETRIES; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    const result = await getTaskResult(taskId);
    const status = extractStatus(result);
    console.log(`[轮询] 第 ${i + 1} 次，状态: ${status ?? "unknown"}`);

    if (hasReadyCreation(result)) return result;
    if (!status) continue;
    if (["success", "succeed", "completed", "done", "finish", "finished"].includes(status)) return result;
    if (["failed", "error", "canceled", "cancelled"].includes(status)) {
      throw new Error(`任务已结束且失败，状态: ${status}`);
    }
  }
  throw new Error(`轮询超时: ${POLL_MAX_RETRIES} 次后任务仍未完成`);
}

function validateBody(body: Reference2VideoRequest): void {
  if (!ALLOWED_MODELS.includes(body.model)) {
    throw new Error(`model 不在可选值中: ${body.model}`);
  }
  if ((!body.images || body.images.length === 0) && (!body.videos || body.videos.length === 0)) {
    throw new Error("images 和 videos 至少需要提供一个");
  }
  if (body.videos && body.videos.length > 0 && body.model !== "viduq2-pro") {
    throw new Error("videos 参数仅支持 viduq2-pro 模型");
  }
}

async function testBasic() {
  console.log("\n========== Yunwu Vidu 参考生视频: 基础测试 ==========");
  const body: Reference2VideoRequest = {
    model: "viduq3",
    images: [resolveMediaInput("test.webp", "image")],
    prompt: "人物在城市街头慢跑，镜头跟拍并轻微升格，保持主体一致，光线自然。",
    duration: 5,
    resolution: "720p",
    aspect_ratio: "16:9",
    audio: true,
    watermark: false,
  };
  validateBody(body);

  const response = await createTask(body);
  console.log("[结果] 创建任务成功", response);

  const taskId = extractTaskId(response);
  if (!taskId) {
    console.log("[轮询] 未从创建响应中识别出任务ID，请手动 query");
    return;
  }
  const finalResult = await waitForCompletion(taskId);
  console.log("[结果] 任务完成", finalResult);
  await tryDownloadVideos(finalResult, "r2v_basic");
}

async function testCustom() {
  const args = process.argv.slice(3);
  if (args.length === 0) {
    console.error("用法: ... custom <prompt> [--model <viduq3-mix|viduq3|viduq2-pro|viduq2|viduq1|vidu2.0>] [--images <a,b>] [--videos <a,b>] [--sounds <a,b>] [--audio true|false] [--bgm true|false] [--duration <n>] [--aspect-ratio <1:1|9:16|16:9|3:4|4:3|auto>] [--resolution <360p|540p|720p|1080p>] [--watermark true|false]");
    process.exit(1);
  }

  let model: ViduRefModel = "viduq3";
  let images: string[] = ["test.webp"];
  let videos: string[] = [];
  let sounds: string[] = [];
  let prompt = "";
  let bgm: boolean | undefined;
  let audio: boolean | undefined;
  let duration: number | undefined;
  let seed: number | undefined;
  let aspectRatio: AspectRatio | undefined;
  let resolution: Resolution | undefined;
  let movementAmplitude: MovementAmplitude | undefined;
  let payload: string | undefined;
  let watermark: boolean | undefined;
  let wmPosition: WmPosition | undefined;
  let wmUrl: string | undefined;
  let metaData: string | undefined;
  let callbackUrl: string | undefined;
  const promptTokens: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--model" || arg === "-m") model = args[++i] as ViduRefModel;
    else if (arg === "--images" || arg === "--image" || arg === "-i") {
      const consumed = consumeMultiValues(args, i);
      images = consumed.values;
      i = consumed.nextIndex;
    } else if (arg === "--videos" || arg === "-v") {
      const consumed = consumeMultiValues(args, i);
      videos = consumed.values;
      i = consumed.nextIndex;
    } else if (arg === "--sounds" || arg === "-s") {
      const consumed = consumeMultiValues(args, i);
      sounds = consumed.values;
      i = consumed.nextIndex;
    }
    else if (arg === "--bgm") bgm = parseBooleanArg(args[++i], "bgm");
    else if (arg === "--audio") audio = parseBooleanArg(args[++i], "audio");
    else if (arg === "--duration" || arg === "-d") duration = Number(args[++i]);
    else if (arg === "--seed") seed = Number(args[++i]);
    else if (arg === "--aspect-ratio" || arg === "--ratio") aspectRatio = args[++i] as AspectRatio;
    else if (arg === "--resolution" || arg === "-r") resolution = args[++i] as Resolution;
    else if (arg === "--movement-amplitude") movementAmplitude = args[++i] as MovementAmplitude;
    else if (arg === "--payload") payload = args[++i];
    else if (arg === "--watermark") watermark = parseBooleanArg(args[++i], "watermark");
    else if (arg === "--wm-position") wmPosition = args[++i] as WmPosition;
    else if (arg === "--wm-url") wmUrl = args[++i];
    else if (arg === "--meta-data") metaData = args[++i];
    else if (arg === "--callback-url") callbackUrl = args[++i];
    else if (!arg.startsWith("-")) promptTokens.push(arg);
  }

  prompt = promptTokens.join(" ").trim();
  if (!prompt) {
    console.error("错误: 必须提供 prompt");
    process.exit(1);
  }

  const body: Reference2VideoRequest = {
    model,
    prompt,
    images: images.length > 0 ? images.map((x) => resolveMediaInput(x, "image")) : undefined,
    videos: videos.length > 0 ? videos.map((x) => resolveMediaInput(x, "video")) : undefined,
    sounds: sounds.length > 0 ? sounds.map((x) => resolveMediaInput(x, "audio")) : undefined,
  };
  if (bgm !== undefined) body.bgm = bgm;
  if (audio !== undefined) body.audio = audio;
  if (duration !== undefined) body.duration = duration;
  if (seed !== undefined && Number.isFinite(seed)) body.seed = seed;
  if (aspectRatio !== undefined) body.aspect_ratio = aspectRatio;
  if (resolution !== undefined) body.resolution = resolution;
  if (movementAmplitude !== undefined) body.movement_amplitude = movementAmplitude;
  if (payload !== undefined) body.payload = payload;
  if (watermark !== undefined) body.watermark = watermark;
  if (wmPosition !== undefined) body.wm_position = wmPosition;
  if (wmUrl !== undefined) body.wm_url = wmUrl;
  if (metaData !== undefined) body.meta_data = metaData;
  if (callbackUrl !== undefined) body.callback_url = callbackUrl;

  validateBody(body);

  console.log("\n========== Yunwu Vidu 参考生视频: 自定义参数 ==========");
  const response = await createTask(body);
  console.log("[结果] 创建任务成功", response);

  const taskId = extractTaskId(response);
  if (!taskId) {
    console.log("[轮询] 未从创建响应中识别出任务ID，请手动 query");
    return;
  }
  const finalResult = await waitForCompletion(taskId);
  console.log("[结果] 任务完成", finalResult);
  await tryDownloadVideos(finalResult, "r2v_custom");
}

async function testQuery() {
  const taskId = process.argv[3];
  if (!taskId) {
    console.error("用法: ... query <task_id>");
    process.exit(1);
  }
  const result = await waitForCompletion(taskId);
  console.log("[结果] 任务完成", result);
  await tryDownloadVideos(result, "r2v_query");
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
