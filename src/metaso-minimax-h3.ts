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

// Metaso 中转站 MiniMax H3 视频生成接口（透传 MiniMax 官方 v2 协议，仅替换 host）
// 官方文档：
//   - 创建视频任务：https://platform.minimax.cn/docs/api-reference/video-generation-v2-create
//       POST /v2/video_generation  -> { task_id }
//   - 创建 H3-Context-IR 任务：https://platform.minimax.cn/docs/api-reference/video-generation-v2-h3-context-ir
//       POST /v2/h3_context_ir     -> { task_id }（只产出增强提示词，不生成视频）
//   - 查询任务：https://platform.minimax.cn/docs/api-reference/video-generation-v2-query
//       GET  /v2/query/video_generation/{task_id} -> { task: { status, content: { url, prompt }, ... } }
// 说明：
//   - metaso 示例：video_generation 走 https://metaso.cn/api/minimax/v2/...，
//     h3_context_ir 示例却写成 https://metaso.cn/minimax/v2/...（缺 /api），疑似笔误，
//     本脚本统一使用 /api/minimax 前缀，可用 METASO_MINIMAX_API_BASE 覆盖。
//   - metaso 未给出查询接口示例，按官方路径拼接到同一 host 下。
//   - 模型约束（官方）：
//       MiniMax-H3     resolution 768P | 2K，duration 4~15s
//       MiniMax-H3-Max resolution 480P | 768P，duration 5~15s
//     纯文生视频时 ratio 必填且不能为 adaptive；首尾帧模式与参考模式互斥；text 项必填。
//   - 查询响应终态：succeeded / failed / cancelled，成功时 task.content.url 为视频地址（有时效）。
// 实测（2026-09-16）：
//   - video_generation / h3_context_ir / query 三个接口都在 /api/minimax 前缀下透传正常，
//     metaso 给的 h3_context_ir 示例（无 /api）确实是笔误。
//   - task_id 为 19 位数字串，如 2100168330274414592；查询错误格式与官方一致（invalid task_id (2013)）。
//   - 状态流转 queued -> running -> succeeded，768P/5s 文生视频约 40s；h3_context_ir 约 2s。
//   - 查询响应额外带 estimated_remaining_seconds 字段。
//   - 成品 url 落在 files.metaso.cn（带 expires/signature），非 MiniMax 原始地址；768P 16:9 实际为 1344x768，含音轨。
const API_BASE = process.env.METASO_MINIMAX_API_BASE ?? "https://metaso.cn/api/minimax";
const CREATE_PATH = "/v2/video_generation";
const CONTEXT_IR_PATH = "/v2/h3_context_ir";
const QUERY_PATH = "/v2/query/video_generation";
const API_KEY = process.env.METASO_API_KEY;
const OUTPUT_DIR = resolve(import.meta.dirname ?? ".", "../output");
const REQUEST_TIMEOUT_MS = Number(process.env.METASO_TIMEOUT_MS ?? "120000");

type H3Model = "MiniMax-H3" | "MiniMax-H3-Max";
type Resolution = "480P" | "768P" | "2K";
type Ratio = "adaptive" | "21:9" | "16:9" | "4:3" | "1:1" | "3:4" | "9:16";
type PromptExpansionMode = "disabled" | "balanced" | "quality";

const ALLOWED_MODELS: H3Model[] = ["MiniMax-H3", "MiniMax-H3-Max"];
const ALLOWED_RESOLUTIONS: Resolution[] = ["480P", "768P", "2K"];
const ALLOWED_RATIOS: Ratio[] = ["adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"];
const ALLOWED_EXPANSION_MODES: PromptExpansionMode[] = ["disabled", "balanced", "quality"];
const MODEL_RESOLUTIONS: Record<H3Model, Resolution[]> = {
  "MiniMax-H3": ["768P", "2K"],
  "MiniMax-H3-Max": ["480P", "768P"],
};
const MODEL_DURATION: Record<H3Model, [number, number]> = {
  "MiniMax-H3": [4, 15],
  "MiniMax-H3-Max": [5, 15],
};
const DEFAULT_MODEL: H3Model = "MiniMax-H3";

type ContentItem =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string }; role: "first_frame" | "last_frame" | "reference_image" }
  | { type: "video_url"; video_url: { url: string }; role: "reference_video" }
  | { type: "audio_url"; audio_url: { url: string }; role: "reference_audio" };

interface H3Request {
  model: H3Model;
  content: ContentItem[];
  resolution: Resolution;
  duration: number;
  ratio?: Ratio;
  extra?: { prompt_expansion_mode?: PromptExpansionMode };
  callback_url?: string;
  aigc_watermark?: boolean;
}

// h3_context_ir 不接受 resolution / extra / aigc_watermark
interface ContextIrRequest {
  model: "MiniMax-H3";
  content: ContentItem[];
  duration: number;
  ratio?: Ratio;
  callback_url?: string;
}

interface TaskInfo {
  id?: string;
  model?: string;
  status?: string;
  task_type?: string;
  modality?: string;
  content?: { url?: string; prompt?: string; [key: string]: unknown };
  error?: { code?: string; message?: string; [key: string]: unknown };
  usage?: Record<string, unknown>;
  [key: string]: unknown;
}

interface ApiResponse {
  task_id?: string;
  task?: TaskInfo;
  error?: { type?: string; message?: string; [key: string]: unknown };
  request_id?: string;
  [key: string]: unknown;
}

if (!API_KEY || API_KEY === "your_api_key_here") {
  console.error("请在 .env 文件中设置 METASO_API_KEY");
  process.exit(1);
}

function usage() {
  console.log("用法:");
  console.log("  node --experimental-strip-types src/metaso-minimax-h3.ts basic          # 文生视频（官方示例），创建并轮询到完成后下载");
  console.log("  node --experimental-strip-types src/metaso-minimax-h3.ts i2v            # 首帧图生视频（官方示例）");
  console.log("  node --experimental-strip-types src/metaso-minimax-h3.ts ref            # 参考视频+参考音频生视频（官方示例）");
  console.log("  node --experimental-strip-types src/metaso-minimax-h3.ts ir             # H3-Context-IR：只生成增强提示词，不出视频");
  console.log("  node --experimental-strip-types src/metaso-minimax-h3.ts custom [options]");
  console.log("  node --experimental-strip-types src/metaso-minimax-h3.ts query <task_id>");
  console.log("");
  console.log("custom 可选参数:");
  console.log(`  --model <model_id>            默认 ${DEFAULT_MODEL}，可选 ${ALLOWED_MODELS.join(" | ")}`);
  console.log("  --prompt <text>               默认 一段城市延时摄影风格视频");
  console.log("  --duration <int>              默认 5（H3 4~15，H3-Max 5~15）");
  console.log(`  --ratio <${ALLOWED_RATIOS.join("|")}> 默认 16:9（纯文生视频不能为 adaptive）`);
  console.log(`  --resolution <${ALLOWED_RESOLUTIONS.join("|")}> 默认 768P（H3 仅 768P|2K，H3-Max 仅 480P|768P）`);
  console.log(`  --expansion <${ALLOWED_EXPANSION_MODES.join("|")}> 提示词扩写模式，默认不传`);
  console.log("  --watermark <true|false>      aigc_watermark，默认 false");
  console.log("  --context-ir                  改走 h3_context_ir 接口（只出增强提示词）");
  console.log("  --poll                        创建后自动轮询并下载视频");
  console.log("  --interval <ms>               轮询间隔，默认 10000");
  console.log("  --max-retries <n>             最大轮询次数，默认 90");
  console.log("");
  console.log("参考生视频参数（与首尾帧参数互斥）:");
  console.log("  --image-url <url>             参考图片，可重复传入多次");
  console.log("  --image-file <path>           本地参考图片（转 base64 data url），可重复传入多次");
  console.log("  --video-url <url>             参考视频，可重复传入多次");
  console.log("  --audio-url <url>             参考音频，可重复传入多次");
  console.log("");
  console.log("首尾帧参数（与参考生视频参数互斥）:");
  console.log("  --first-frame-url <url>       首帧图");
  console.log("  --first-frame-file <path>     本地首帧图");
  console.log("  --last-frame-url <url>        尾帧图");
  console.log("  --last-frame-file <path>      本地尾帧图");
}

function isLikelyBase64(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 200) return false;
  return /^[A-Za-z0-9+/=\r\n]+$/.test(trimmed);
}

function redactForLog(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactForLog);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactForLog(v);
    return out;
  }
  if (typeof value === "string") {
    if (value.startsWith("data:")) return `[base64 已省略，长度 ${value.length}]`;
    if (isLikelyBase64(value)) return `[base64 已省略，长度 ${value.length}]`;
  }
  return value;
}

async function requestJson(method: "GET" | "POST", path: string, body?: unknown): Promise<ApiResponse> {
  const url = `${API_BASE}${path}`;
  console.log(`\n[${method}] ${url}`);
  if (body) {
    console.log("[请求参数]", JSON.stringify(redactForLog(body), null, 2));
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${API_KEY}`,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(`请求超时（${REQUEST_TIMEOUT_MS}ms）`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }

  const text = await res.text();
  let json: unknown = text;
  try {
    json = JSON.parse(text);
  } catch {
    // 兼容非 JSON 返回（如网关 HTML 错误页）
  }

  console.log(`[响应状态] HTTP ${res.status}`);
  console.log("[响应内容]", typeof json === "string" ? json : JSON.stringify(json, null, 2));

  if (!res.ok) {
    throw new Error(`请求失败: HTTP ${res.status}`);
  }
  if (typeof json !== "object" || json === null) {
    throw new Error("响应不是 JSON 对象");
  }
  return json as ApiResponse;
}

function extractTaskId(payload: ApiResponse): string | undefined {
  const data = (payload.data ?? {}) as Record<string, unknown>;
  const candidates = [payload.task_id, payload.task?.id, payload.id, data.task_id, data.id];
  for (const v of candidates) {
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

function extractTask(payload: ApiResponse): TaskInfo {
  // 官方结构是 { task: {...} }，兼容直接平铺的情况
  if (payload.task && typeof payload.task === "object") return payload.task;
  return payload as TaskInfo;
}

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

async function saveResult(task: TaskInfo, taskId: string): Promise<void> {
  if (!existsSync(OUTPUT_DIR)) {
    mkdirSync(OUTPUT_DIR, { recursive: true });
  }
  const safeId = taskId.replace(/[^A-Za-z0-9_-]/g, "_");

  // h3_context_ir 任务：结果是增强提示词，落到 txt
  const prompt = task.content?.prompt;
  if (typeof prompt === "string" && prompt) {
    const filePath = join(OUTPUT_DIR, `metaso_h3_context_ir_${safeId}.txt`);
    writeFileSync(filePath, prompt, "utf-8");
    console.log(`\n[增强提示词] 已保存 -> ${filePath}`);
    console.log(prompt);
  }

  const videoUrl = task.content?.url;
  if (typeof videoUrl === "string" && videoUrl) {
    await downloadFile(videoUrl, join(OUTPUT_DIR, `metaso_h3_${safeId}.mp4`));
  } else if (!prompt) {
    console.log("[下载] 响应中没有 task.content.url，跳过下载");
  }
}

async function createTask(path: string, params: H3Request | ContextIrRequest): Promise<{ taskId?: string; raw: ApiResponse }> {
  const raw = await requestJson("POST", path, params);
  const taskId = extractTaskId(raw);
  if (taskId) {
    console.log(`\n[任务ID] ${taskId}`);
  } else {
    console.log("\n[任务ID] 未在响应中解析到 task id，请检查响应结构");
  }
  return { taskId, raw };
}

async function queryTask(taskId: string): Promise<ApiResponse> {
  return await requestJson("GET", `${QUERY_PATH}/${encodeURIComponent(taskId)}`);
}

async function pollTask(taskId: string, intervalMs = 10000, maxRetries = 90): Promise<TaskInfo> {
  console.log(`\n开始轮询任务状态，间隔 ${intervalMs / 1000}s，最多 ${maxRetries} 次`);
  for (let i = 1; i <= maxRetries; i++) {
    if (i > 1) {
      await new Promise((resolveWait) => setTimeout(resolveWait, intervalMs));
    }

    const task = extractTask(await queryTask(taskId));
    const status = task.status?.toLowerCase();
    console.log(`[轮询] 第 ${i}/${maxRetries} 次，状态: ${status ?? "unknown"}`);

    if (status === "succeeded" || status === "success") {
      await saveResult(task, taskId);
      return task;
    }
    if (status === "failed" || status === "cancelled") {
      const msg = task.error?.message ?? JSON.stringify(task.error ?? {});
      throw new Error(`任务终态 ${status}: ${msg}`);
    }
  }

  throw new Error("轮询超时，任务未进入终态");
}

function assertEnum<T extends string>(name: string, value: T | undefined, allowed: T[]): void {
  if (value !== undefined && !allowed.includes(value)) {
    throw new Error(`${name} 只能是: ${allowed.join(", ")}（当前: ${value}）`);
  }
}

function validateContent(content: ContentItem[], ratio: Ratio | undefined): void {
  if (content.length === 0) {
    throw new Error("content 不能为空");
  }
  const textItems = content.filter((c) => c.type === "text");
  if (textItems.length === 0 || textItems.some((c) => c.type === "text" && !c.text.trim())) {
    throw new Error("content 必须包含一个非空的 text 项");
  }
  if (textItems.length > 1) {
    throw new Error("content 只能包含一个 text 项");
  }
  const hasFrame = content.some((c) => c.type === "image_url" && (c.role === "first_frame" || c.role === "last_frame"));
  const hasReference = content.some(
    (c) => c.type === "video_url" || c.type === "audio_url" || (c.type === "image_url" && c.role === "reference_image"),
  );
  if (hasFrame && hasReference) {
    throw new Error("首尾帧模式与多模态参考模式互斥，请二选一");
  }
  // 官方：纯文生视频 ratio 必填且不能为 adaptive
  const textOnly = content.every((c) => c.type === "text");
  if (textOnly && (ratio === undefined || ratio === "adaptive")) {
    throw new Error("纯文生视频时 ratio 必填且不能为 adaptive");
  }
}

function validateRequest(params: H3Request): void {
  assertEnum("model", params.model, ALLOWED_MODELS);
  assertEnum("resolution", params.resolution, ALLOWED_RESOLUTIONS);
  assertEnum("ratio", params.ratio, ALLOWED_RATIOS);
  assertEnum("extra.prompt_expansion_mode", params.extra?.prompt_expansion_mode, ALLOWED_EXPANSION_MODES);
  if (!MODEL_RESOLUTIONS[params.model].includes(params.resolution)) {
    throw new Error(`${params.model} 的 resolution 只能是: ${MODEL_RESOLUTIONS[params.model].join(", ")}（当前: ${params.resolution}）`);
  }
  const [minDur, maxDur] = MODEL_DURATION[params.model];
  if (!Number.isInteger(params.duration) || params.duration < minDur || params.duration > maxDur) {
    throw new Error(`${params.model} 的 duration 必须是 ${minDur}~${maxDur} 的整数（当前: ${params.duration}）`);
  }
  validateContent(params.content, params.ratio);
}

function validateContextIrRequest(params: ContextIrRequest): void {
  if (params.model !== "MiniMax-H3") {
    throw new Error("h3_context_ir 的 model 固定为 MiniMax-H3");
  }
  assertEnum("ratio", params.ratio, ALLOWED_RATIOS);
  if (!Number.isInteger(params.duration) || params.duration < 4 || params.duration > 15) {
    throw new Error(`h3_context_ir 的 duration 必须是 4~15 的整数（当前: ${params.duration}）`);
  }
  validateContent(params.content, params.ratio);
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
  if (ext === ".heic") return "image/heic";
  if (ext === ".heif") return "image/heif";
  throw new Error(`不支持的图片格式: ${ext || "unknown"}（官方支持 jpg/jpeg/png/webp/heic/heif）`);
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

async function createAndPoll(path: string, params: H3Request | ContextIrRequest): Promise<void> {
  const { taskId } = await createTask(path, params);
  if (!taskId) {
    throw new Error("未获取到 task id，无法轮询");
  }
  await pollTask(taskId);
}

// 官方文档 / metaso 示例：文生视频
async function runBasic() {
  const params: H3Request = {
    model: DEFAULT_MODEL,
    content: [
      {
        type: "text",
        text: "史诗级太空歌剧院线预告：女舰长独自站在巨大观景窗前，最后一支舰队正在集结并跃迁离去，强光爆闪、舰桥震动，她被留在原地。",
      },
    ],
    resolution: "768P",
    duration: 5,
    ratio: "16:9",
  };
  validateRequest(params);
  await createAndPoll(CREATE_PATH, params);
}

// 官方文档 / metaso 示例：首帧图生视频
async function runI2v() {
  const params: H3Request = {
    model: DEFAULT_MODEL,
    content: [
      { type: "text", text: "Pull focus to the people in the background and add more steam to the ramen bowl." },
      {
        type: "image_url",
        image_url: {
          url: "https://cdn.hailuoai.com/prod/hailuo_demo/testsets/H3_AA_I2VA/gallery/sr_v17_variants_seed42_43_20260724/inputs/4a3a90bf9100_KDmcbkhzYo5sjjxr9FqcVmWVnzb.png",
        },
        role: "first_frame",
      },
    ],
    resolution: "768P",
    duration: 5,
    ratio: "adaptive",
  };
  validateRequest(params);
  await createAndPoll(CREATE_PATH, params);
}

const REF_VIDEO_URL =
  "https://cdn.hailuoai.com/prod/hailuo_demo/testsets/h3_promo_eval_ref2va/gallery/sr_v2p26_trio_seed42_20260724/inputs/297573323635_00_%E8%A7%86%E9%A2%911_YnyRbxEwio_video_20260525_163755_1927e9d3.mp4";
const REF_AUDIO_URL =
  "https://cdn.hailuoai.com/prod/hailuo_demo/testsets/h3_promo_eval_ref2va/gallery/sr_v2p26_trio_seed42_20260724/inputs/f463d523c5ce_01_%E9%9F%B3%E9%A2%911_RSLcbpzJPo_6%E6%9C%885%E6%97%A5(1).mp3";

// 官方文档 / metaso 示例：参考视频 + 参考音频生视频
async function runRef() {
  const params: H3Request = {
    model: DEFAULT_MODEL,
    content: [
      { type: "text", text: "角色说话：Follow the wind, live free.Leave worries behind, enjoy the moment，音色参考音频1" },
      { type: "video_url", video_url: { url: REF_VIDEO_URL }, role: "reference_video" },
      { type: "audio_url", audio_url: { url: REF_AUDIO_URL }, role: "reference_audio" },
    ],
    resolution: "768P",
    duration: 5,
    ratio: "adaptive",
  };
  validateRequest(params);
  await createAndPoll(CREATE_PATH, params);
}

// 官方文档 / metaso 示例：H3-Context-IR，只产出增强提示词
async function runContextIr() {
  const params: ContextIrRequest = {
    model: "MiniMax-H3",
    content: [
      {
        type: "text",
        text: "Epic space-opera theatrical teaser: a female captain stands alone before a massive observation window as the last fleet gathers and jumps away in a blinding flash, the bridge shaking, leaving her behind.",
      },
    ],
    duration: 5,
    ratio: "16:9",
  };
  validateContextIrRequest(params);
  await createAndPoll(CONTEXT_IR_PATH, params);
}

async function runCustom() {
  const args = process.argv.slice(3);

  let model: H3Model = DEFAULT_MODEL;
  let prompt = "一段城市延时摄影风格视频";
  let duration = 5;
  let ratio: Ratio = "16:9";
  let resolution: Resolution = "768P";
  let expansion: PromptExpansionMode | undefined;
  let watermark = false;
  let contextIr = false;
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

  if (args.includes("--help") || args.includes("-h")) {
    usage();
    return;
  }

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--poll") {
      shouldPoll = true;
      continue;
    }
    if (arg === "--context-ir") {
      contextIr = true;
      continue;
    }
    if (!arg.startsWith("--")) continue;

    const value = args[++i];
    if (value === undefined) {
      throw new Error(`参数 ${arg} 缺少值`);
    }

    switch (arg) {
      case "--model":
        model = value as H3Model;
        break;
      case "--prompt":
        prompt = value;
        break;
      case "--duration":
        duration = Number(value);
        break;
      case "--ratio":
        ratio = value as Ratio;
        break;
      case "--resolution":
        resolution = value as Resolution;
        break;
      case "--expansion":
        expansion = value as PromptExpansionMode;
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

  const content: ContentItem[] = [{ type: "text", text: prompt.trim() }];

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

  let path: string;
  let params: H3Request | ContextIrRequest;
  if (contextIr) {
    path = CONTEXT_IR_PATH;
    const irParams: ContextIrRequest = { model: "MiniMax-H3", content, duration, ratio };
    validateContextIrRequest(irParams);
    params = irParams;
  } else {
    path = CREATE_PATH;
    const genParams: H3Request = {
      model,
      content,
      resolution,
      duration,
      ratio,
      aigc_watermark: watermark,
    };
    if (expansion) genParams.extra = { prompt_expansion_mode: expansion };
    validateRequest(genParams);
    params = genParams;
  }

  const { taskId } = await createTask(path, params);

  if (shouldPoll && taskId) {
    await pollTask(taskId, intervalMs, maxRetries);
  } else if (shouldPoll) {
    console.log("[轮询] 未获取到 task id，跳过轮询");
  } else if (taskId) {
    console.log(`\n查询进度: npm run metaso:h3:query -- ${taskId}`);
  }
}

async function runQuery() {
  const taskId = process.argv[3];
  if (!taskId) {
    throw new Error("请提供 task_id，例如: npm run metaso:h3:query -- <task_id>");
  }
  const task = extractTask(await queryTask(taskId));
  const status = task.status?.toLowerCase();
  console.log(`\n[状态] ${status ?? "unknown"}`);
  if (status === "succeeded" || status === "success") {
    await saveResult(task, taskId);
  }
}

async function main() {
  const mode = process.argv[2] ?? "basic";
  switch (mode) {
    case "basic":
      await runBasic();
      break;
    case "i2v":
      await runI2v();
      break;
    case "ref":
      await runRef();
      break;
    case "ir":
      await runContextIr();
      break;
    case "custom":
      await runCustom();
      break;
    case "query":
      await runQuery();
      break;
    case "help":
    case "--help":
    case "-h":
      usage();
      break;
    default:
      console.error(`未知模式: ${mode}`);
      usage();
      process.exit(1);
  }
}

main().catch((err) => {
  console.error("\n[错误]", err instanceof Error ? err.message : err);
  process.exit(1);
});
