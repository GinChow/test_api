import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { uploadFile } from "./cos-upload.ts";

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

// 即梦（aiznt provider）Seedance 2.0 / 2.0 fast 多模态参考生视频
// 文档 V2.4：POST 请求地址 baseUrl/api/v3/contents/generations/tasks
// 注意：memory 里记过 tasks 接口曾在 api.aiznt.com 且前缀映射成 /seedance/v3，
// 与当前默认（api-cn.aiznt.com + /api/v3）不一致。两者均可经环境变量覆盖排查。
const API_BASE = process.env.AIZNT_BASE_URL || "https://api-cn.aiznt.com";
const TASKS_PREFIX = process.env.AIZNT_TASKS_PREFIX || "/api/v3/contents/generations";
const TASKS_PATH = `${TASKS_PREFIX}/tasks`;

// Seedance 2.0 / 2.0 fast 模型 ID
const MODEL_SEEDANCE_2 = "doubao-seedance-2-0-260128";
const MODEL_SEEDANCE_2_FAST = "doubao-seedance-2-0-fast-260128";

// V2.6：同一任务查询间隔需 ≥ 3 秒
const MIN_QUERY_INTERVAL_MS = 3000;

// 任务终态（对齐 aiznt-seedance-query.ts）
const TERMINAL_STATUS = ["succeeded", "success", "failed", "expired", "cancelled"];

type ImageRole = "first_frame" | "last_frame" | "reference_image";

type Content =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string }; role: ImageRole }
  | { type: "video_url"; video_url: { url: string }; role: "reference_video" }
  | { type: "audio_url"; audio_url: { url: string }; role: "reference_audio" };

interface SeedanceRequest {
  model: string;
  content: Content[];
  generate_audio?: boolean;
  resolution?: string; // 480p | 720p | 1080p
  ratio?: string; // 16:9 | 4:3 | 1:1 | 3:4 | 9:16 | 21:9 | adaptive
  duration?: number; // [4,15] 或 -1
  watermark?: boolean;
  tools?: Array<{ type: string }>;
}

// 解析阶段先收集媒体项，保留用户传参顺序（保证提示词里的 [图1][图2] 顺序对应）
type MediaKind = "image" | "video" | "audio";
type MediaOrigin = "url" | "file" | "asset";
interface MediaSpec {
  kind: MediaKind;
  origin: MediaOrigin;
  value: string; // url / 本地路径 / asset id
  role: ImageRole | "reference_video" | "reference_audio";
}

function usage() {
  console.log("用法（Seedance 2.0 / 2.0 fast 多模态参考生视频）:");
  console.log("  node --experimental-strip-types src/aiznt-seedance-reference.ts basic");
  console.log("  node --experimental-strip-types src/aiznt-seedance-reference.ts custom [提示词] [options]");
  console.log("  node --experimental-strip-types src/aiznt-seedance-reference.ts query <task_id>");
  console.log("");
  console.log("custom 通用参数:");
  console.log(`  --model <id>           默认 ${MODEL_SEEDANCE_2}；fast 用 ${MODEL_SEEDANCE_2_FAST}`);
  console.log("  --prompt <text>        文本提示词（也可作为第一个位置参数传入）");
  console.log("  --prompt-file <path>   从文本文件读取提示词（与 --prompt 互斥，后者优先级更高）");
  console.log("  --ratio <r>            16:9|4:3|1:1|3:4|9:16|21:9|adaptive，默认 16:9");
  console.log("  --resolution <r>       480p|720p|1080p，默认 1080p（别名 --rs）");
  console.log("  --duration <int>       时长(秒) [4,15] 或 -1(模型自选)，默认 5（别名 --dur）");
  console.log("  --generate-audio <b>   true|false，是否生成同步音频（缺省走 API 默认 true）");
  console.log("  --no-audio             等价 --generate-audio false");
  console.log("  --web-search           开启联网搜索 tools（仅文生视频支持）");
  console.log("  --watermark <b>        true|false，是否加水印");
  console.log("");
  console.log("图片参数（reference_image 场景，可重复，1~9 张）:");
  console.log("  --image-url <url>      参考图公网 URL");
  console.log("  --image-file <path>    本地参考图（<5MB 转 base64，超出传 COS）");
  console.log("  --image-asset <id>     素材 ID，引用为 asset://<id>");
  console.log("");
  console.log("首尾帧参数（与 reference_image 互斥）:");
  console.log("  --first-frame <src>    首帧，src 可为 URL / 本地路径 / asset://<id>");
  console.log("  --last-frame <src>     尾帧，同上");
  console.log("");
  console.log("视频参数（reference_video，仅 2.0 支持，最多 3 个，总时长≤15s）:");
  console.log("  --video-url <url>      参考视频公网 URL");
  console.log("  --video-file <path>    本地参考视频（不支持 base64，一律传 COS）");
  console.log("  --video-asset <id>     素材 ID，引用为 asset://<id>");
  console.log("");
  console.log("音频参数（reference_audio，仅 2.0 支持，最多 3 段，总时长≤15s，不可单独输入）:");
  console.log("  --audio-url <url>      参考音频公网 URL");
  console.log("  --audio-file <path>    本地参考音频（<5MB 转 base64，超出传 COS）");
  console.log("  --audio-asset <id>     素材 ID，引用为 asset://<id>");
  console.log("");
  console.log("轮询参数:");
  console.log("  --poll                 创建后自动轮询任务状态");
  console.log(`  --interval <ms>        轮询间隔，默认 10000（下限 ${MIN_QUERY_INTERVAL_MS}）`);
  console.log("  --max-retries <n>      最大轮询次数，默认 90");
  console.log("  --raw                  终态仅返回原始响应，不打印字段摘要");
  console.log("  （任务成功后 video_url 自动下载到 output/aiznt_seedance_<task_id>.mp4）");
}

function getApiKey(): string {
  const key = process.env.AIZNT_API_KEY;
  if (!key) {
    throw new Error("缺少 API Key，请在 .env 设置 AIZNT_API_KEY");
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
  const candidates = [obj.task_id, obj.id, data.task_id, data.id];
  for (const v of candidates) {
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

// 兼容直接返回与 data 包裹两种结构，取业务主体（对齐 aiznt-seedance-query.ts）
function taskBody(payload: unknown): Record<string, unknown> {
  const obj = asRecord(payload);
  const data = asRecord(obj.data);
  // 若 data 里带 status/id/content 等任意业务字段，则以 data 为主体
  if (data.status !== undefined || data.content !== undefined || data.id !== undefined) {
    return data;
  }
  return obj;
}

function extractStatus(payload: unknown): string | undefined {
  const body = taskBody(payload);
  const candidates = [body.status, body.task_status];
  for (const v of candidates) {
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

// 文档查询返回的关键字段摘要（对齐 aiznt-seedance-query.ts）
function printSummary(payload: unknown) {
  const body = taskBody(payload);
  const content = asRecord(body.content);
  const error = body.error;
  const usageInfo = asRecord(body.usage);

  const line = (label: string, value: unknown) => {
    if (value === undefined || value === null || value === "") return;
    console.log(`  ${label}: ${typeof value === "object" ? JSON.stringify(value) : value}`);
  };

  console.log("\n[任务摘要]");
  line("id", body.id);
  line("model", body.model);
  line("status", body.status);
  line("created_at", body.created_at);
  line("updated_at", body.updated_at);
  line("resolution", body.resolution);
  line("ratio", body.ratio);
  line("duration", body.duration);
  line("frames", body.frames);
  line("framespersecond", body.framespersecond);
  line("generate_audio", body.generate_audio);
  line("seed", body.seed);
  line("revised_prompt", body.revised_prompt);
  line("_request_id", body._request_id);

  if (Object.keys(content).length > 0) {
    console.log("[输出内容]");
    line("video_url", content.video_url);
    line("file_url", content.file_url);
    line("last_frame_url", content.last_frame_url);
  }

  if (Object.keys(usageInfo).length > 0) {
    console.log("[用量]");
    line("completion_tokens", usageInfo.completion_tokens);
    const toolUsage = asRecord(usageInfo.tool_usage);
    if (Object.keys(toolUsage).length > 0) line("tool_usage", toolUsage);
  }

  if (error) {
    const e = asRecord(error);
    console.log("[错误]");
    line("code", e.code);
    line("message", e.message);
  }
}

async function createTask(params: SeedanceRequest): Promise<{ taskId?: string; raw: unknown }> {
  const raw = await requestJson("POST", TASKS_PATH, params);
  const taskId = extractTaskId(raw);
  if (taskId) {
    console.log(`\n[任务ID] ${taskId}`);
  } else {
    console.log("\n[任务ID] 未在响应中解析到 task_id，请检查响应结构");
  }
  return { taskId, raw };
}

async function queryTask(taskId: string): Promise<unknown> {
  return await requestJson("GET", `${TASKS_PATH}/${taskId}`);
}

// 下载产物到 output/（对齐项目其它脚本的下载惯例）
const OUTPUT_DIR = resolve(import.meta.dirname ?? ".", "../output");

async function downloadFile(url: string, filePath: string): Promise<void> {
  console.log(`[下载] ${url}`);
  console.log(`  -> ${filePath}`);
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`下载失败: HTTP ${res.status}`);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  writeFileSync(filePath, buffer);
  console.log(`  完成，文件大小: ${(buffer.length / 1024 / 1024).toFixed(2)} MB`);
}

// 从终态响应里取 video_url 保存到 output/；无 url 则跳过
async function saveVideo(payload: unknown, taskId: string): Promise<void> {
  const content = asRecord(taskBody(payload).content);
  const url = content.video_url;
  if (typeof url !== "string" || url.length === 0) {
    console.log("[保存] 响应中没有 video_url，跳过下载");
    return;
  }
  if (!existsSync(OUTPUT_DIR)) {
    mkdirSync(OUTPUT_DIR, { recursive: true });
  }
  const fileName = `aiznt_seedance_${taskId}.mp4`;
  await downloadFile(url, join(OUTPUT_DIR, fileName));
}

async function pollTask(taskId: string, intervalMs = 10000, maxRetries = 90, raw = false): Promise<unknown> {
  // V2.6：同一任务查询间隔需 ≥ 3 秒
  const interval = Math.max(intervalMs, MIN_QUERY_INTERVAL_MS);
  if (interval !== intervalMs) {
    console.log(`[轮询] 查询间隔 ${intervalMs}ms 低于下限，已调整为 ${interval}ms（V2.6 同任务≥3s）`);
  }

  for (let i = 1; i <= maxRetries; i++) {
    if (i > 1) {
      await new Promise((resolveWait) => setTimeout(resolveWait, interval));
    }

    const result = await queryTask(taskId);
    const status = extractStatus(result)?.toLowerCase();
    console.log(`[轮询] 第 ${i}/${maxRetries} 次，状态: ${status ?? "unknown"}`);

    if (TERMINAL_STATUS.includes(status ?? "")) {
      if (!raw) printSummary(result);
      await saveVideo(result, taskId);
      return result;
    }
  }

  throw new Error("轮询超时，任务未进入终态");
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

function audioMimeByPath(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  // 文档要求格式 data:audio/<小写格式>;base64,...，仅支持 wav、mp3
  if (ext === ".wav") return "audio/wav";
  if (ext === ".mp3") return "audio/mp3";
  throw new Error(`不支持的音频格式: ${ext || "unknown"}（仅 wav、mp3）`);
}

// 本地媒体：图片/音频小文件内联 base64，超过阈值传 COS；视频不支持 base64，一律传 COS
const MAX_BASE64_SIZE = 5 * 1024 * 1024; // 5MB

async function loadLocalImage(filePath: string): Promise<string> {
  const absPath = resolve(filePath);
  if (!existsSync(absPath)) throw new Error(`本地图片不存在: ${absPath}`);
  const size = statSync(absPath).size;
  if (size > MAX_BASE64_SIZE) {
    console.log(`[参考图] ${absPath} 较大 (${(size / 1024 / 1024).toFixed(2)} MB)，上传到 COS...`);
    return await uploadFile(filePath);
  }
  const mime = imageMimeByPath(absPath);
  const base64 = readFileSync(absPath).toString("base64");
  console.log(`[参考图] ${absPath} (${(size / 1024).toFixed(1)} KB) 内联为 base64`);
  return `data:${mime};base64,${base64}`;
}

async function loadLocalAudio(filePath: string): Promise<string> {
  const absPath = resolve(filePath);
  if (!existsSync(absPath)) throw new Error(`本地音频不存在: ${absPath}`);
  const size = statSync(absPath).size;
  if (size > MAX_BASE64_SIZE) {
    console.log(`[参考音频] ${absPath} 较大 (${(size / 1024 / 1024).toFixed(2)} MB)，上传到 COS...`);
    return await uploadFile(filePath);
  }
  const mime = audioMimeByPath(absPath);
  const base64 = readFileSync(absPath).toString("base64");
  console.log(`[参考音频] ${absPath} (${(size / 1024).toFixed(1)} KB) 内联为 base64`);
  return `data:${mime};base64,${base64}`;
}

async function loadLocalVideo(filePath: string): Promise<string> {
  const absPath = resolve(filePath);
  if (!existsSync(absPath)) throw new Error(`本地视频不存在: ${absPath}`);
  const size = statSync(absPath).size;
  // 文档：视频不支持 base64，仅 URL / asset://
  console.log(`[参考视频] ${absPath} (${(size / 1024 / 1024).toFixed(2)} MB)，上传到 COS（视频不支持 base64）...`);
  return await uploadFile(filePath);
}

function toAssetUrl(id: string): string {
  const clean = id.startsWith("asset://") ? id.slice("asset://".length) : id;
  if (!clean) throw new Error("素材 ID 不能为空");
  return `asset://${clean}`;
}

function detectOrigin(src: string): MediaOrigin {
  if (src.startsWith("asset://")) return "asset";
  if (/^https?:\/\//.test(src) || src.startsWith("data:")) return "url";
  return "file";
}

// 把一个 MediaSpec 解析为最终的 url 字符串
async function resolveMediaUrl(spec: MediaSpec): Promise<string> {
  if (spec.origin === "url") return spec.value;
  if (spec.origin === "asset") return toAssetUrl(spec.value);
  // origin === "file"
  if (spec.kind === "image") return await loadLocalImage(spec.value);
  if (spec.kind === "audio") return await loadLocalAudio(spec.value);
  return await loadLocalVideo(spec.value);
}

async function specToContent(spec: MediaSpec): Promise<Content> {
  const url = await resolveMediaUrl(spec);
  if (spec.kind === "image") {
    return { type: "image_url", image_url: { url }, role: spec.role as ImageRole };
  }
  if (spec.kind === "video") {
    return { type: "video_url", video_url: { url }, role: "reference_video" };
  }
  return { type: "audio_url", audio_url: { url }, role: "reference_audio" };
}

function parseBool(value: string, flag: string): boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${flag} 仅接受 true | false`);
}

async function runBasic() {
  // 文档「多模态参考」官方示例：图片1 + 图片2 + 视频1 + 音频1 → 果茶宣传广告
  const params: SeedanceRequest = {
    model: MODEL_SEEDANCE_2,
    content: [
      {
        type: "text",
        text:
          "全程使用视频1的第一视角构图，全程使用音频1作为背景音乐。第一人称视角果茶宣传广告，" +
          "seedance牌「苹苹安安」苹果果茶限定款；首帧为图片1，你的手摘下一颗带晨露的阿克苏红苹果，" +
          "轻脆的苹果碰撞声；快速切镜，你的手将苹果块投入雪克杯摇晃；成品特写分层果茶倒入透明杯；" +
          "第一人称手持举杯，你将图片2中的果茶举到镜头前，尾帧定格为图片2。背景声音统一为女生音色。",
      },
      {
        type: "image_url",
        image_url: { url: "https://ark-project.tos-cn-beijing.volces.com/doc_image/r2v_tea_pic1.jpg" },
        role: "reference_image",
      },
      {
        type: "image_url",
        image_url: { url: "https://ark-project.tos-cn-beijing.volces.com/doc_image/r2v_tea_pic2.jpg" },
        role: "reference_image",
      },
      {
        type: "video_url",
        video_url: { url: "https://ark-project.tos-cn-beijing.volces.com/doc_video/r2v_tea_video1.mp4" },
        role: "reference_video",
      },
      {
        type: "audio_url",
        audio_url: { url: "https://ark-project.tos-cn-beijing.volces.com/doc_audio/r2v_tea_audio1.mp3" },
        role: "reference_audio",
      },
    ],
    generate_audio: true,
    ratio: "16:9",
    duration: 11,
    watermark: false,
  };

  await createTask(params);
}

async function runCustom() {
  const args = process.argv.slice(3);

  let model = MODEL_SEEDANCE_2;
  let prompt = "[图1]的角色在[图2]的场景中自然走动，电影感镜头。";
  let promptFile: string | undefined;
  let ratio = "16:9";
  let resolution = "1080p";
  let duration = 5;
  let generateAudio: boolean | undefined;
  let watermark: boolean | undefined;
  let webSearch = false;
  let shouldPoll = false;
  let raw = false;
  let intervalMs = 10000;
  let maxRetries = 90;
  const mediaSpecs: MediaSpec[] = [];

  let promptSet = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    // 无值开关
    if (arg === "--poll") {
      shouldPoll = true;
      continue;
    }
    if (arg === "--web-search") {
      webSearch = true;
      continue;
    }
    if (arg === "--raw") {
      raw = true;
      continue;
    }
    if (arg === "--no-audio") {
      generateAudio = false;
      continue;
    }
    // 第一个非 -- 位置参数视为提示词
    if (!arg.startsWith("--")) {
      if (!promptSet) {
        prompt = arg;
        promptSet = true;
      }
      continue;
    }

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
        promptSet = true;
        break;
      case "--prompt-file":
        promptFile = value;
        break;
      case "--ratio":
        ratio = value;
        break;
      case "--resolution":
      case "--rs":
        resolution = value;
        break;
      case "--duration":
      case "--dur":
        duration = Number(value);
        break;
      case "--generate-audio":
        generateAudio = parseBool(value, "--generate-audio");
        break;
      case "--watermark":
        watermark = parseBool(value, "--watermark");
        break;
      case "--interval":
        intervalMs = Number(value);
        break;
      case "--max-retries":
        maxRetries = Number(value);
        break;
      case "--image-url":
        mediaSpecs.push({ kind: "image", origin: "url", value, role: "reference_image" });
        break;
      case "--image-file":
        mediaSpecs.push({ kind: "image", origin: "file", value, role: "reference_image" });
        break;
      case "--image-asset":
        mediaSpecs.push({ kind: "image", origin: "asset", value, role: "reference_image" });
        break;
      case "--first-frame":
        mediaSpecs.push({ kind: "image", origin: detectOrigin(value), value, role: "first_frame" });
        break;
      case "--last-frame":
        mediaSpecs.push({ kind: "image", origin: detectOrigin(value), value, role: "last_frame" });
        break;
      case "--video-url":
        mediaSpecs.push({ kind: "video", origin: "url", value, role: "reference_video" });
        break;
      case "--video-file":
        mediaSpecs.push({ kind: "video", origin: "file", value, role: "reference_video" });
        break;
      case "--video-asset":
        mediaSpecs.push({ kind: "video", origin: "asset", value, role: "reference_video" });
        break;
      case "--audio-url":
        mediaSpecs.push({ kind: "audio", origin: "url", value, role: "reference_audio" });
        break;
      case "--audio-file":
        mediaSpecs.push({ kind: "audio", origin: "file", value, role: "reference_audio" });
        break;
      case "--audio-asset":
        mediaSpecs.push({ kind: "audio", origin: "asset", value, role: "reference_audio" });
        break;
      default:
        throw new Error(`未知参数: ${arg}`);
    }
  }

  // --prompt-file：从文本文件读取提示词；显式 --prompt / 位置参数优先级更高
  if (promptFile !== undefined) {
    if (promptSet) {
      console.log("[提示] 同时指定了 --prompt 与 --prompt-file，已采用 --prompt 文本，忽略文件");
    } else {
      const absPath = resolve(promptFile);
      if (!existsSync(absPath)) throw new Error(`提示词文件不存在: ${absPath}`);
      const text = readFileSync(absPath, "utf-8").trim();
      if (!text) throw new Error(`提示词文件内容为空: ${absPath}`);
      prompt = text;
      console.log(`[提示词] 已从文件读取: ${absPath} (${text.length} 字)`);
    }
  }

  if (!(duration === -1 || (Number.isInteger(duration) && duration >= 4 && duration <= 15))) {
    throw new Error("--duration 必须是 [4,15] 的整数或 -1");
  }
  if (!Number.isInteger(intervalMs) || intervalMs <= 0) throw new Error("--interval 必须是正整数");
  if (!Number.isInteger(maxRetries) || maxRetries <= 0) throw new Error("--max-retries 必须是正整数");

  const images = mediaSpecs.filter((m) => m.kind === "image");
  const videos = mediaSpecs.filter((m) => m.kind === "video");
  const audios = mediaSpecs.filter((m) => m.kind === "audio");

  // 文档约束的轻校验（不硬失败，仅提醒）
  const hasFrame = images.some((m) => m.role === "first_frame" || m.role === "last_frame");
  const hasRefImage = images.some((m) => m.role === "reference_image");
  if (hasFrame && hasRefImage) {
    console.log("[警告] 首/尾帧 与 reference_image 属互斥场景，混用可能不被接受");
  }
  if (images.filter((m) => m.role === "reference_image").length > 9) {
    console.log("[警告] reference_image 最多 9 张");
  }
  if (videos.length > 3) console.log("[警告] reference_video 最多 3 个，总时长≤15s");
  if (audios.length > 3) console.log("[警告] reference_audio 最多 3 段，总时长≤15s");
  if (audios.length > 0 && videos.length === 0 && images.length === 0) {
    throw new Error("不可单独输入音频，应至少包含 1 个参考视频或图片");
  }
  if (mediaSpecs.length === 0) {
    console.log("[提示] 未传任何图片/视频/音频，将按文生视频处理");
  }

  // 文本在前，其余媒体按用户传参顺序拼接，保证 [图1][图2] 引用对应
  const content: Content[] = [{ type: "text", text: prompt.trim() }];
  for (const spec of mediaSpecs) {
    content.push(await specToContent(spec));
  }

  const params: SeedanceRequest = { model, content, ratio, resolution, duration };
  if (generateAudio !== undefined) params.generate_audio = generateAudio;
  if (watermark !== undefined) params.watermark = watermark;
  if (webSearch) params.tools = [{ type: "web_search" }];

  const { taskId } = await createTask(params);

  if (shouldPoll && taskId) {
    await pollTask(taskId, intervalMs, maxRetries, raw);
  } else if (shouldPoll) {
    console.log("[轮询] 未获取到 task_id，跳过轮询");
  }
}

async function runQuery() {
  const taskId = process.argv[3];
  if (!taskId) {
    throw new Error("query 需要 task_id，例如: ... query <task_id>");
  }
  const result = await queryTask(taskId);
  printSummary(result);
  await saveVideo(result, taskId);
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
