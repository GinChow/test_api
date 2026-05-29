import { existsSync, readFileSync } from "node:fs";
import { extname, resolve } from "node:path";

function loadEnv() {
  try {
    const envPath = resolve(import.meta.dirname ?? ".", "../.env");
    const content = readFileSync(envPath, "utf-8");
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const idx = trimmed.indexOf("=");
      if (idx < 0) continue;
      const key = trimmed.slice(0, idx).trim();
      const value = trimmed.slice(idx + 1).trim();
      if (!process.env[key]) process.env[key] = value;
    }
  } catch {
    // .env 不存在时忽略
  }
}

loadEnv();

const API_BASE = "https://ark.cn-beijing.volces.com";
const CREATE_PATH = "/api/v3/contents/generations/tasks";

interface SeedanceRequest {
  model: string;
  content: Array<
    | { type: "text"; text: string }
    | { type: "image_url"; image_url: { url: string }; role?: "first_frame" | "last_frame" | "reference_image" }
    | { type: "video_url"; video_url: { url: string }; role: "reference_video" }
    | { type: "audio_url"; audio_url: { url: string }; role: "reference_audio" }
  >;
  resolution?: "480p" | "720p" | "1080p";
  ratio?: "16:9" | "4:3" | "1:1" | "3:4" | "9:16" | "21:9" | "adaptive";
  duration?: number;
  seed?: number;
  watermark?: boolean;
  generate_audio?: boolean;
  return_last_frame?: boolean;
  callback_url?: string;
  service_tier?: "default" | "flex";
  execution_expires_after?: number;
}

function usage() {
  console.log("用法:");
  console.log("  node --experimental-strip-types src/huoshan-seedance2.ts basic");
  console.log("  node --experimental-strip-types src/huoshan-seedance2.ts custom [options]");
  console.log("  node --experimental-strip-types src/huoshan-seedance2.ts query <task_id>");
  console.log("");
  console.log("custom 可选参数:");
  console.log("  --model <model_id>            默认 doubao-seedance-2-0-260128");
  console.log("  --prompt <text>               默认 一段城市延时摄影风格视频");
  console.log("  --duration <int>              默认 5");
  console.log("  --ratio <16:9|4:3|1:1|3:4|9:16|21:9|adaptive> 默认 16:9");
  console.log("  --resolution <480p|720p|1080p> 默认 720p");
  console.log("  --generate-audio <true|false> 默认 true");
  console.log("  --return-last-frame <true|false> 默认 false");
  console.log("  --seed <int>                  默认 -1");
  console.log("  --watermark <true|false>      默认 false");
  console.log("  --poll                        创建后自动轮询任务状态");
  console.log("  --interval <ms>               轮询间隔，默认 10000");
  console.log("  --max-retries <n>             最大轮询次数，默认 90");
  console.log("");
  console.log("参考生视频参数:");
  console.log("  --image-url <url>             参考图片，可重复传入多次");
  console.log("  --image-file <path>           本地参考图片，可重复传入多次");
  console.log("  --video-url <url>             参考视频，可重复传入多次");
  console.log("  --audio-url <url>             参考音频，可重复传入多次（不可单独传）");
  console.log("  --first-frame-url <url>       首帧图（图生视频-首帧/首尾帧）");
  console.log("  --first-frame-file <path>     本地首帧图");
  console.log("  --last-frame-url <url>        尾帧图（图生视频-首尾帧）");
  console.log("  --last-frame-file <path>      本地尾帧图");
}

function getApiKey(): string {
  const key = process.env.ARK_API_KEY || process.env.VOLCENGINE_ARK_API_KEY;
  if (!key) {
    throw new Error("缺少 API Key，请在 .env 设置 ARK_API_KEY 或 VOLCENGINE_ARK_API_KEY");
  }
  return key;
}

async function requestJson(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
  const url = `${API_BASE}${path}`;
  const key = getApiKey();

  const res = await fetch(url, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`,
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let json: unknown = text;
  try {
    json = JSON.parse(text);
  } catch {
    // 兼容非 JSON 返回
  }

  console.log(`\n[${method}] ${url}`);
  if (body) {
    console.log("[请求参数]", JSON.stringify(body, null, 2));
  }
  console.log(`[响应状态] HTTP ${res.status}`);
  if (typeof json === "string") {
    console.log("[响应内容]", json);
  } else {
    console.log("[响应内容]", JSON.stringify(json, null, 2));
  }

  if (!res.ok) {
    throw new Error(`请求失败: HTTP ${res.status}`);
  }

  return json;
}

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
}

function extractTaskId(payload: unknown): string | undefined {
  const obj = asRecord(payload);
  const data = asRecord(obj.data);
  const candidates = [obj.id, obj.task_id, data.id, data.task_id];
  for (const v of candidates) {
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

function extractStatus(payload: unknown): string | undefined {
  const obj = asRecord(payload);
  const data = asRecord(obj.data);
  const candidates = [obj.status, obj.task_status, data.status, data.task_status];
  for (const v of candidates) {
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

async function createTask(params: SeedanceRequest): Promise<{ taskId?: string; raw: unknown }> {
  const raw = await requestJson("POST", CREATE_PATH, params);
  const taskId = extractTaskId(raw);
  if (taskId) {
    console.log(`\n[任务ID] ${taskId}`);
  } else {
    console.log("\n[任务ID] 未在响应中解析到 task id，请检查响应结构");
  }
  return { taskId, raw };
}

async function queryTask(taskId: string): Promise<unknown> {
  return await requestJson("GET", `${CREATE_PATH}/${taskId}`);
}

async function pollTask(taskId: string, intervalMs = 10000, maxRetries = 90): Promise<unknown> {
  for (let i = 1; i <= maxRetries; i++) {
    if (i > 1) {
      await new Promise((resolveWait) => setTimeout(resolveWait, intervalMs));
    }

    const result = await queryTask(taskId);
    const status = extractStatus(result)?.toLowerCase();
    console.log(`[轮询] 第 ${i}/${maxRetries} 次，状态: ${status ?? "unknown"}`);

    if (["succeeded", "success", "failed", "expired"].includes(status ?? "")) {
      return result;
    }
  }

  throw new Error("轮询超时，任务未进入终态");
}

function parseBool(value: string, flagName: string): boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${flagName} 仅支持 true 或 false`);
}

function imageMimeByPath(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  if (ext === ".bmp") return "image/bmp";
  if (ext === ".gif") return "image/gif";
  if (ext === ".tif" || ext === ".tiff") return "image/tiff";
  throw new Error(`不支持的图片格式: ${ext || "unknown"}`);
}

function imageFileToDataUrl(filePath: string): string {
  const absPath = resolve(filePath);
  if (!existsSync(absPath)) {
    throw new Error(`本地图片不存在: ${absPath}`);
  }
  const mime = imageMimeByPath(absPath);
  const base64 = readFileSync(absPath).toString("base64");
  return `data:${mime};base64,${base64}`;
}

async function runBasic() {
  const params: SeedanceRequest = {
    model: "doubao-seedance-2-0-260128",
    content: [
      {
        type: "text",
        text: "黄昏时分的城市天际线延时摄影，镜头缓慢推进，电影感光影",
      },
    ],
    resolution: "720p",
    ratio: "16:9",
    duration: 5,
    generate_audio: true,
    watermark: false,
    seed: -1,
    return_last_frame: false,
  };

  await createTask(params);
}

async function runCustom() {
  const args = process.argv.slice(3);

  let model = "doubao-seedance-2-0-260128";
  let prompt = "一段城市延时摄影风格视频";
  let duration = 5;
  let ratio: SeedanceRequest["ratio"] = "16:9";
  let resolution: SeedanceRequest["resolution"] = "720p";
  let generateAudio = true;
  let returnLastFrame = false;
  let seed = -1;
  let watermark = false;
  let shouldPoll = false;
  let intervalMs = 10000;
  let maxRetries = 90;
  const imageUrls: string[] = [];
  const imageFiles: string[] = [];
  const videoUrls: string[] = [];
  const audioUrls: string[] = [];
  let firstFrameUrl: string | undefined;
  let lastFrameUrl: string | undefined;
  let firstFrameFile: string | undefined;
  let lastFrameFile: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--poll") {
      shouldPoll = true;
      continue;
    }
    if (!arg.startsWith("--")) continue;

    const value = args[++i];
    if (value === undefined) {
      throw new Error(`参数 ${arg} 缺少值`);
    }

    switch (arg) {
      case "--model":
        model = value;
        break;
      case "--prompt":
        prompt = value;
        break;
      case "--duration":
        duration = Number(value);
        break;
      case "--ratio":
        ratio = value as SeedanceRequest["ratio"];
        break;
      case "--resolution":
        resolution = value as SeedanceRequest["resolution"];
        break;
      case "--generate-audio":
        generateAudio = parseBool(value, arg);
        break;
      case "--return-last-frame":
        returnLastFrame = parseBool(value, arg);
        break;
      case "--seed":
        seed = Number(value);
        break;
      case "--watermark":
        watermark = parseBool(value, arg);
        break;
      case "--interval":
        intervalMs = Number(value);
        break;
      case "--max-retries":
        maxRetries = Number(value);
        break;
      case "--image-url":
        imageUrls.push(value);
        break;
      case "--image-file":
        imageFiles.push(value);
        break;
      case "--video-url":
        videoUrls.push(value);
        break;
      case "--audio-url":
        audioUrls.push(value);
        break;
      case "--first-frame-url":
        firstFrameUrl = value;
        break;
      case "--last-frame-url":
        lastFrameUrl = value;
        break;
      case "--first-frame-file":
        firstFrameFile = value;
        break;
      case "--last-frame-file":
        lastFrameFile = value;
        break;
      default:
        throw new Error(`未知参数: ${arg}`);
    }
  }

  if (!Number.isInteger(duration)) throw new Error("--duration 必须是整数");
  if (!Number.isInteger(seed)) throw new Error("--seed 必须是整数");
  if (!Number.isInteger(intervalMs) || intervalMs <= 0) throw new Error("--interval 必须是正整数");
  if (!Number.isInteger(maxRetries) || maxRetries <= 0) throw new Error("--max-retries 必须是正整数");

  if (firstFrameUrl && firstFrameFile) {
    throw new Error("first frame 不能同时传 --first-frame-url 和 --first-frame-file");
  }
  if (lastFrameUrl && lastFrameFile) {
    throw new Error("last frame 不能同时传 --last-frame-url 和 --last-frame-file");
  }

  const hasFrameMode = Boolean(firstFrameUrl || firstFrameFile || lastFrameUrl || lastFrameFile);
  const hasReferenceMode = imageUrls.length > 0 || imageFiles.length > 0 || videoUrls.length > 0 || audioUrls.length > 0;
  if (hasFrameMode && hasReferenceMode) {
    throw new Error("首尾帧模式与多模态参考模式互斥，请二选一");
  }

  if (audioUrls.length > 0 && imageUrls.length === 0 && imageFiles.length === 0 && videoUrls.length === 0) {
    throw new Error("audio_url 不可单独传入，至少需要 1 个 image_url 或 video_url");
  }

  const content: SeedanceRequest["content"] = [];
  if (prompt.trim()) {
    content.push({ type: "text", text: prompt.trim() });
  }

  if (hasFrameMode) {
    const firstFrame = firstFrameFile ? imageFileToDataUrl(firstFrameFile) : firstFrameUrl;
    const lastFrame = lastFrameFile ? imageFileToDataUrl(lastFrameFile) : lastFrameUrl;
    if (firstFrame) {
      content.push({ type: "image_url", image_url: { url: firstFrame }, role: "first_frame" });
    }
    if (lastFrame) {
      content.push({ type: "image_url", image_url: { url: lastFrame }, role: "last_frame" });
    }
  } else if (hasReferenceMode) {
    for (const url of imageUrls) {
      content.push({ type: "image_url", image_url: { url }, role: "reference_image" });
    }
    for (const filePath of imageFiles) {
      content.push({ type: "image_url", image_url: { url: imageFileToDataUrl(filePath) }, role: "reference_image" });
    }
    for (const url of videoUrls) {
      content.push({ type: "video_url", video_url: { url }, role: "reference_video" });
    }
    for (const url of audioUrls) {
      content.push({ type: "audio_url", audio_url: { url }, role: "reference_audio" });
    }
  }

  if (content.length === 0) {
    throw new Error("content 不能为空，请传 --prompt 或媒体参数");
  }

  const params: SeedanceRequest = {
    model,
    content,
    duration,
    ratio,
    resolution,
    generate_audio: generateAudio,
    return_last_frame: returnLastFrame,
    seed,
    watermark,
  };

  const { taskId } = await createTask(params);

  if (shouldPoll && taskId) {
    await pollTask(taskId, intervalMs, maxRetries);
  } else if (shouldPoll) {
    console.log("[轮询] 未获取到 task id，跳过轮询");
  }
}

async function runQuery() {
  const taskId = process.argv[3];
  if (!taskId) {
    throw new Error("query 需要 task_id，例如: ... query <task_id>");
  }
  await queryTask(taskId);
}

async function main() {
  const action = process.argv[2];

  if (!action || action === "help" || action === "-h" || action === "--help") {
    usage();
    return;
  }

  if (action === "basic") {
    await runBasic();
    return;
  }

  if (action === "custom") {
    await runCustom();
    return;
  }

  if (action === "query") {
    await runQuery();
    return;
  }

  usage();
  throw new Error(`未知命令: ${action}`);
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error("执行失败:", msg);
  process.exit(1);
});
