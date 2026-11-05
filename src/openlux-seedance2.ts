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

// OpenLux 中转站 Seedance 2.0 视频生成接口（透传火山方舟 Ark 协议）
// 文档：
//   - 创建任务：https://doc.openlux.ai/reference/seedance?op=post-api-v3-contents-generations-tasks
//   - 查询任务：https://doc.openlux.ai/reference/volc?op=get-api-v3-contents-generations-tasks-id
// 说明：
//   - 文档只明确列出 model / content / generate_audio / ratio / duration 五个字段，
//     但示例里带了 watermark，查询响应里带 resolution / seed / service_tier，
//     可见是直接透传 Ark，因此本脚本沿用 Ark 全量字段（与 huoshan-seedance2.ts 一致）。
//   - 文档中 Doubao 分组同时存在 /volc/v1/... 与 /api/v3/... 两套路径，
//     本脚本按用户指定使用 /api/v3，可用 OPENLUX_SEEDANCE_API_BASE 覆盖。
//   - 创建响应文档未给出结构，按 Ark 惯例解析 { id }，并兼容 task_id / data.id。
//   - 查询响应终态：status = succeeded / failed / expired，成功时 content.video_url 为视频地址。
// 实测（2026-09-16）：
//   - 创建返回 { "id": "139513828" }，是 OpenLux 自己的数字 ID，不是 Ark 的 cgt-xxx。
//   - 状态流转 pending -> running -> succeeded，480p/5s 约 2.5 分钟。
//   - video_url 落在 tos.lingkeai.vip，非火山 TOS。
//   - 请求 generate_audio: false 时，查询响应仍返回 generate_audio: true，成品也带音轨，该字段疑似未透传。
const API_BASE = process.env.OPENLUX_SEEDANCE_API_BASE ?? "https://api.openlux.ai";
const CREATE_PATH = "/api/v3/contents/generations/tasks";
const API_KEY = process.env.OPENLUX_API_KEY;
const OUTPUT_DIR = resolve(import.meta.dirname ?? ".", "../output");
const REQUEST_TIMEOUT_MS = Number(process.env.OPENLUX_TIMEOUT_MS ?? "120000");

type SeedanceModel = "doubao-seedance-2-0-260128" | "doubao-seedance-2-0-fast-260128";
type Resolution = "480p" | "720p" | "1080p";
type Ratio = "16:9" | "4:3" | "1:1" | "3:4" | "9:16" | "21:9" | "adaptive";

const ALLOWED_MODELS: SeedanceModel[] = ["doubao-seedance-2-0-260128", "doubao-seedance-2-0-fast-260128"];
const ALLOWED_RESOLUTIONS: Resolution[] = ["480p", "720p", "1080p"];
const ALLOWED_RATIOS: Ratio[] = ["16:9", "4:3", "1:1", "3:4", "9:16", "21:9", "adaptive"];
const DEFAULT_MODEL: SeedanceModel = "doubao-seedance-2-0-260128";

interface SeedanceRequest {
  model: SeedanceModel;
  content: Array<
    | { type: "text"; text: string }
    | { type: "image_url"; image_url: { url: string }; role?: "first_frame" | "last_frame" | "reference_image" }
    | { type: "video_url"; video_url: { url: string }; role: "reference_video" }
    | { type: "audio_url"; audio_url: { url: string }; role: "reference_audio" }
  >;
  resolution?: Resolution;
  ratio?: Ratio;
  duration?: number;
  seed?: number;
  watermark?: boolean;
  generate_audio?: boolean;
  return_last_frame?: boolean;
  callback_url?: string;
  service_tier?: "default" | "flex";
  execution_expires_after?: number;
}

interface TaskResponse {
  id?: string;
  status?: string;
  model?: string;
  content?: {
    video_url?: string;
    last_frame_url?: string;
    [key: string]: unknown;
  };
  error?: { code?: string; message?: string; [key: string]: unknown };
  usage?: Record<string, unknown>;
  [key: string]: unknown;
}

if (!API_KEY || API_KEY === "your_api_key_here") {
  console.error("请在 .env 文件中设置 OPENLUX_API_KEY");
  process.exit(1);
}

function usage() {
  console.log("用法:");
  console.log("  node --experimental-strip-types src/openlux-seedance2.ts basic          # 文生视频，创建并轮询到完成后下载");
  console.log("  node --experimental-strip-types src/openlux-seedance2.ts ref            # 文档示例：图+视频+音频多模态参考生视频");
  console.log("  node --experimental-strip-types src/openlux-seedance2.ts custom [options]");
  console.log("  node --experimental-strip-types src/openlux-seedance2.ts query <task_id>");
  console.log("");
  console.log("custom 可选参数:");
  console.log(`  --model <model_id>            默认 ${DEFAULT_MODEL}，可选 ${ALLOWED_MODELS.join(" | ")}`);
  console.log("  --prompt <text>               默认 一段城市延时摄影风格视频");
  console.log("  --duration <int>              默认 5");
  console.log(`  --ratio <${ALLOWED_RATIOS.join("|")}> 默认 16:9`);
  console.log(`  --resolution <${ALLOWED_RESOLUTIONS.join("|")}> 默认 720p`);
  console.log("  --generate-audio <true|false> 默认 true");
  console.log("  --return-last-frame <true|false> 默认 false");
  console.log("  --seed <int>                  默认 -1（随机）");
  console.log("  --watermark <true|false>      默认 false");
  console.log("  --poll                        创建后自动轮询并下载视频");
  console.log("  --interval <ms>               轮询间隔，默认 10000");
  console.log("  --max-retries <n>             最大轮询次数，默认 90");
  console.log("");
  console.log("参考生视频参数（与首尾帧参数互斥）:");
  console.log("  --image-url <url>             参考图片，可重复传入多次");
  console.log("  --image-file <path>           本地参考图片（转 base64 data url），可重复传入多次");
  console.log("  --video-url <url>             参考视频，可重复传入多次");
  console.log("  --audio-url <url>             参考音频，可重复传入多次（不可单独传）");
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

async function requestJson(method: "GET" | "POST", path: string, body?: unknown): Promise<TaskResponse> {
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
  return json as TaskResponse;
}

function extractTaskId(payload: TaskResponse): string | undefined {
  const data = (payload.data ?? {}) as Record<string, unknown>;
  const candidates = [payload.id, payload.task_id, data.id, data.task_id];
  for (const v of candidates) {
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

function extractStatus(payload: TaskResponse): string | undefined {
  const data = (payload.data ?? {}) as Record<string, unknown>;
  const candidates = [payload.status, payload.task_status, data.status, data.task_status];
  for (const v of candidates) {
    if (typeof v === "string" && v.length > 0) return v.toLowerCase();
  }
  return undefined;
}

function extractVideoUrl(payload: TaskResponse): string | undefined {
  const data = (payload.data ?? {}) as Record<string, unknown>;
  const dataContent = (data.content ?? {}) as Record<string, unknown>;
  const candidates = [payload.content?.video_url, dataContent.video_url, payload.video_url];
  for (const v of candidates) {
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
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

async function downloadResult(payload: TaskResponse, taskId: string): Promise<void> {
  const videoUrl = extractVideoUrl(payload);
  if (!videoUrl) {
    console.log("[下载] 响应中没有 content.video_url，跳过下载");
    return;
  }
  if (!existsSync(OUTPUT_DIR)) {
    mkdirSync(OUTPUT_DIR, { recursive: true });
  }
  const safeId = taskId.replace(/[^A-Za-z0-9_-]/g, "_");
  await downloadFile(videoUrl, join(OUTPUT_DIR, `openlux_seedance2_${safeId}.mp4`));

  const lastFrame = payload.content?.last_frame_url;
  if (typeof lastFrame === "string" && lastFrame) {
    await downloadFile(lastFrame, join(OUTPUT_DIR, `openlux_seedance2_${safeId}_last_frame.jpg`));
  }
}

async function createTask(params: SeedanceRequest): Promise<{ taskId?: string; raw: TaskResponse }> {
  validateRequest(params);
  const raw = await requestJson("POST", CREATE_PATH, params);
  const taskId = extractTaskId(raw);
  if (taskId) {
    console.log(`\n[任务ID] ${taskId}`);
  } else {
    console.log("\n[任务ID] 未在响应中解析到 task id，请检查响应结构");
  }
  return { taskId, raw };
}

async function queryTask(taskId: string): Promise<TaskResponse> {
  return await requestJson("GET", `${CREATE_PATH}/${encodeURIComponent(taskId)}`);
}

async function pollTask(taskId: string, intervalMs = 10000, maxRetries = 90): Promise<TaskResponse> {
  console.log(`\n开始轮询任务状态，间隔 ${intervalMs / 1000}s，最多 ${maxRetries} 次`);
  for (let i = 1; i <= maxRetries; i++) {
    if (i > 1) {
      await new Promise((resolveWait) => setTimeout(resolveWait, intervalMs));
    }

    const result = await queryTask(taskId);
    const status = extractStatus(result);
    console.log(`[轮询] 第 ${i}/${maxRetries} 次，状态: ${status ?? "unknown"}`);

    if (status === "succeeded" || status === "success") {
      await downloadResult(result, taskId);
      return result;
    }
    if (status === "failed" || status === "expired") {
      const msg = result.error?.message ?? JSON.stringify(result.error ?? {});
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

function validateRequest(params: SeedanceRequest): void {
  assertEnum("model", params.model, ALLOWED_MODELS);
  assertEnum("resolution", params.resolution, ALLOWED_RESOLUTIONS);
  assertEnum("ratio", params.ratio, ALLOWED_RATIOS);
  if (params.content.length === 0) {
    throw new Error("content 不能为空");
  }
  // 文档要求：text 在前，image_url 在后
  const firstNonText = params.content.findIndex((c) => c.type !== "text");
  const lastText = params.content.map((c) => c.type).lastIndexOf("text");
  if (firstNonText !== -1 && lastText > firstNonText) {
    throw new Error("content 顺序错误：text 必须排在媒体项之前");
  }
  if (params.duration !== undefined && (!Number.isInteger(params.duration) || params.duration <= 0)) {
    throw new Error("duration 必须是正整数");
  }
  const hasAudio = params.content.some((c) => c.type === "audio_url");
  const hasVisual = params.content.some((c) => c.type === "image_url" || c.type === "video_url");
  if (hasAudio && !hasVisual) {
    throw new Error("audio_url 不可单独传入，至少需要 1 个 image_url 或 video_url");
  }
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
    model: DEFAULT_MODEL,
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

  const { taskId } = await createTask(params);
  if (!taskId) {
    throw new Error("未获取到 task id，无法轮询");
  }
  await pollTask(taskId);
}

// 文档给出的请求体示例：2 张参考图 + 1 段参考视频 + 1 段参考音频
async function runRef() {
  const params: SeedanceRequest = {
    model: DEFAULT_MODEL,
    content: [
      {
        type: "text",
        text:
          "全程使用视频1的第一视角构图，全程使用音频1作为背景音乐。第一人称视角果茶宣传广告，seedance牌「苹苹安安」苹果果茶限定款；" +
          "首帧为图片1，你的手摘下一颗带晨露的阿克苏红苹果，轻脆的苹果碰撞声；2-4 秒：快速切镜，你的手将苹果块投入雪克杯，加入冰块与茶底，" +
          "用力摇晃，冰块碰撞声与摇晃声卡点轻快鼓点，背景音：「鲜切现摇」；4-6 秒：第一人称成品特写，分层果茶倒入透明杯，你的手轻挤奶盖在顶部铺展，" +
          "在杯身贴上粉红包标，镜头拉近看奶盖与果茶的分层纹理；6-8 秒：第一人称手持举杯，你将图片2中的果茶举到镜头前（模拟递到观众面前的视角），" +
          "杯身标签清晰可见，背景音「来一口鲜爽」，尾帧定格为图片2。背景声音统一为女生音色。",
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
        video_url: { url: "https://pro.filesystem.site/cdn/20260403/0e80a635b859e7716671a40d836135.mp4" },
        role: "reference_video",
      },
      {
        type: "audio_url",
        audio_url: { url: "https://ark-project.tos-cn-beijing.volces.com/doc_audio/r2v_tea_audio1.mp3" },
        role: "reference_audio",
      },
    ],
    generate_audio: true,
    ratio: "21:9",
    duration: 11,
    watermark: false,
  };

  const { taskId } = await createTask(params);
  if (!taskId) {
    throw new Error("未获取到 task id，无法轮询");
  }
  await pollTask(taskId);
}

async function runCustom() {
  const args = process.argv.slice(3);

  let model: SeedanceModel = DEFAULT_MODEL;
  let prompt = "一段城市延时摄影风格视频";
  let duration = 5;
  let ratio: Ratio = "16:9";
  let resolution: Resolution = "720p";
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
    if (!arg.startsWith("--")) continue;

    const value = args[++i];
    if (value === undefined) {
      throw new Error(`参数 ${arg} 缺少值`);
    }

    switch (arg) {
      case "--model":
        model = value as SeedanceModel;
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
  } else if (taskId) {
    console.log(`\n查询进度: npm run openlux:seedance:query -- ${taskId}`);
  }
}

async function runQuery() {
  const taskId = process.argv[3];
  if (!taskId) {
    throw new Error("query 需要 task_id，例如: ... query <task_id>");
  }
  const result = await queryTask(taskId);
  const status = extractStatus(result);
  if (status === "succeeded" || status === "success") {
    await downloadResult(result, taskId);
  }
}

async function main() {
  const action = process.argv[2];

  if (!action || action === "help" || action === "-h" || action === "--help") {
    usage();
    return;
  }

  switch (action) {
    case "basic":
      await runBasic();
      return;
    case "ref":
      await runRef();
      return;
    case "custom":
      await runCustom();
      return;
    case "query":
      await runQuery();
      return;
    default:
      usage();
      throw new Error(`未知命令: ${action}`);
  }
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error("执行失败:", msg);
  process.exit(1);
});
