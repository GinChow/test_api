import { readFileSync } from "node:fs";
import { resolve, extname } from "node:path";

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

type ViduModel = "viduq1" | "viduq2" | "viduq3-turbo" | "viduq3-pro";
type Resolution = "540p" | "720p" | "1080p";
type MovementAmplitude = "auto" | "small" | "medium" | "large";
type WmPosition = "1" | "2" | "3" | "4";

interface Img2VideoRequest {
  model: ViduModel;
  images: string[];
  prompt: string;
  audio?: boolean;
  voice_id?: string;
  is_rec?: boolean;
  duration?: number;
  seed?: string;
  resolution?: Resolution;
  movement_amplitude?: MovementAmplitude;
  payload?: string;
  off_peak?: boolean;
  watermark?: boolean;
  wm_position?: WmPosition;
  wm_url?: string;
  meta_data?: string;
  callback_url?: string;
}

interface ApiResponse {
  [key: string]: unknown;
}

const API_URL = "https://yunwu.ai/ent/v2/img2video";
const TASK_QUERY_URL = "https://yunwu.ai/ent/v2/tasks";
const API_KEY = process.env.KLING_API_KEY;
const ALLOWED_MODELS: ViduModel[] = ["viduq1", "viduq2", "viduq3-turbo", "viduq3-pro"];
const POLL_INTERVAL_MS = Number(process.env.VIDU_POLL_INTERVAL_MS ?? "10000");
const POLL_MAX_RETRIES = Number(process.env.VIDU_POLL_MAX_RETRIES ?? "60");

if (!API_KEY || API_KEY === "your_api_key_here") {
  console.error("请在 .env 文件中设置 KLING_API_KEY");
  process.exit(1);
}

function getMimeByExt(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  return "application/octet-stream";
}

function resolveImageInput(imageInput: string): string {
  if (imageInput.startsWith("http://") || imageInput.startsWith("https://")) {
    return imageInput;
  }
  if (imageInput.startsWith("data:image/")) {
    return imageInput;
  }

  // 本地文件自动转 data:image/*;base64
  const absPath = resolve(imageInput);
  const fileBuffer = readFileSync(absPath);
  const mime = getMimeByExt(absPath);
  const base64 = fileBuffer.toString("base64");
  return `data:${mime};base64,${base64}`;
}

function parseBooleanArg(value: string, name: string): boolean {
  const v = value.trim().toLowerCase();
  if (v === "true") return true;
  if (v === "false") return false;
  throw new Error(`${name} 只能是 true 或 false`);
}

async function createTask(params: Img2VideoRequest): Promise<ApiResponse> {
  console.log(`\n[请求] POST ${API_URL}`);
  const logParams: Record<string, unknown> = {
    ...params,
    images: params.images.map((img) => {
      if (img.startsWith("data:image/")) {
        return `[data-url base64, length=${img.length}]`;
      }
      return img;
    }),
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
    headers: {
      Authorization: `Bearer ${API_KEY}`,
    },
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
    const direct =
      obj.task_id ??
      obj.taskId ??
      obj.id ??
      obj.creation_id ??
      obj.creationId;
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

async function waitForCompletion(taskId: string): Promise<ApiResponse> {
  console.log(`\n[轮询] 任务ID: ${taskId}，间隔 ${POLL_INTERVAL_MS / 1000}s，最多 ${POLL_MAX_RETRIES} 次`);

  for (let i = 0; i < POLL_MAX_RETRIES; i++) {
    if (i > 0) {
      await new Promise((resolveSleep) => setTimeout(resolveSleep, POLL_INTERVAL_MS));
    }

    const result = await getTaskResult(taskId);
    const status = extractStatus(result);
    console.log(`[轮询] 第 ${i + 1} 次，状态: ${status ?? "unknown"}`);

    if (hasReadyCreation(result)) return result;
    if (!status) continue;
    if (["success", "succeed", "completed", "done", "finish", "finished"].includes(status)) {
      return result;
    }
    if (["failed", "error", "canceled", "cancelled"].includes(status)) {
      throw new Error(`任务已结束且失败，状态: ${status}`);
    }
  }

  throw new Error(`轮询超时: ${POLL_MAX_RETRIES} 次后任务仍未完成`);
}

async function testBasic() {
  console.log("\n========== Yunwu Vidu 图生视频: 基础测试 ==========");
  const response = await createTask({
    model: "viduq3-turbo",
    images: [resolveImageInput("test.webp")],
    prompt: "清晨山林薄雾中，镜头缓慢推进穿过竹林，光线从叶隙间洒落，整体氛围宁静且电影感。",
    duration: 5,
    resolution: "720p",
    audio: false,
    watermark: false,
  });
  console.log("[结果] 创建任务成功", response);

  const taskId = extractTaskId(response);
  if (!taskId) {
    console.log("[轮询] 未从创建响应中识别出任务ID，请手动 query");
    return;
  }
  const finalResult = await waitForCompletion(taskId);
  console.log("[结果] 任务完成", finalResult);
}

async function testCustom() {
  const args = process.argv.slice(3);
  if (args.length === 0) {
    console.error("用法: ... custom <prompt> [--image <url|path|data:image...>] [--model <viduq1|viduq2|viduq3-turbo|viduq3-pro>] [--duration <1-16>] [--resolution <540p|720p|1080p>] [--audio true|false]");
    process.exit(1);
  }

  let model: ViduModel = "viduq3-turbo";
  let imageInput = "test.webp";
  let duration: number | undefined;
  let resolution: Resolution | undefined;
  let audio: boolean | undefined;
  let voiceId: string | undefined;
  let isRec: boolean | undefined;
  let seed: string | undefined;
  let movementAmplitude: MovementAmplitude | undefined;
  let payload: string | undefined;
  let offPeak: boolean | undefined;
  let watermark: boolean | undefined;
  let wmPosition: WmPosition | undefined;
  let wmUrl: string | undefined;
  let metaData: string | undefined;
  let callbackUrl: string | undefined;
  const promptTokens: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--model" || arg === "-m") model = args[++i] as ViduModel;
    else if (arg === "--image" || arg === "-i") imageInput = args[++i];
    else if (arg === "--duration" || arg === "-d") duration = Number(args[++i]);
    else if (arg === "--resolution" || arg === "-r") resolution = args[++i] as Resolution;
    else if (arg === "--audio") audio = parseBooleanArg(args[++i], "audio");
    else if (arg === "--voice-id") voiceId = args[++i];
    else if (arg === "--is-rec") isRec = parseBooleanArg(args[++i], "is_rec");
    else if (arg === "--seed") seed = args[++i];
    else if (arg === "--movement-amplitude") movementAmplitude = args[++i] as MovementAmplitude;
    else if (arg === "--payload") payload = args[++i];
    else if (arg === "--off-peak") offPeak = parseBooleanArg(args[++i], "off_peak");
    else if (arg === "--watermark") watermark = parseBooleanArg(args[++i], "watermark");
    else if (arg === "--wm-position") wmPosition = args[++i] as WmPosition;
    else if (arg === "--wm-url") wmUrl = args[++i];
    else if (arg === "--meta-data") metaData = args[++i];
    else if (arg === "--callback-url") callbackUrl = args[++i];
    else if (!arg.startsWith("-")) promptTokens.push(arg);
  }

  const prompt = promptTokens.join(" ").trim();
  if (!prompt) {
    console.error("错误: 必须提供 prompt");
    process.exit(1);
  }
  if (!ALLOWED_MODELS.includes(model)) {
    console.error(`错误: model 不在可选值中: ${model}`);
    console.error(`可选 model: ${ALLOWED_MODELS.join(" | ")}`);
    process.exit(1);
  }
  if (duration !== undefined && (!Number.isFinite(duration) || duration < 1)) {
    console.error("错误: duration 必须是 >= 1 的数字");
    process.exit(1);
  }

  const body: Img2VideoRequest = {
    model,
    images: [resolveImageInput(imageInput)],
    prompt,
  };
  if (audio !== undefined) body.audio = audio;
  if (voiceId !== undefined) body.voice_id = voiceId;
  if (isRec !== undefined) body.is_rec = isRec;
  if (duration !== undefined) body.duration = duration;
  if (seed !== undefined) body.seed = seed;
  if (resolution !== undefined) body.resolution = resolution;
  if (movementAmplitude !== undefined) body.movement_amplitude = movementAmplitude;
  if (payload !== undefined) body.payload = payload;
  if (offPeak !== undefined) body.off_peak = offPeak;
  if (watermark !== undefined) body.watermark = watermark;
  if (wmPosition !== undefined) body.wm_position = wmPosition;
  if (wmUrl !== undefined) body.wm_url = wmUrl;
  if (metaData !== undefined) body.meta_data = metaData;
  if (callbackUrl !== undefined) body.callback_url = callbackUrl;

  console.log("\n========== Yunwu Vidu 图生视频: 自定义参数 ==========");
  const response = await createTask(body);
  console.log("[结果] 创建任务成功", response);

  const taskId = extractTaskId(response);
  if (!taskId) {
    console.log("[轮询] 未从创建响应中识别出任务ID，请手动 query");
    return;
  }
  const finalResult = await waitForCompletion(taskId);
  console.log("[结果] 任务完成", finalResult);
}

async function testQuery() {
  const taskId = process.argv[3];
  if (!taskId) {
    console.error("用法: ... query <task_id>");
    process.exit(1);
  }
  const result = await waitForCompletion(taskId);
  console.log("[结果] 任务完成", result);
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
