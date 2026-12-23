import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { loadEnvFile } from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

// 2026-11-23 Claude：OpenLux 万相（Wan）视频合成，透传阿里百炼 DashScope 异步接口。
// 来源：用户提供的 OpenLux「视频生成」文档：
//   POST /alibailian/api/v1/services/aigc/video-generation/video-synthesis → output.task_id
//   GET  /alibailian/api/v1/tasks/{task_id} → output.task_status / output.video_url
// 2026-11-23 实测 /v1/models 中可用的 wan 模型：wan2.5-i2v-preview、wan2.6-i2v、wan3.0-video。
const API_BASE = "https://api.openlux.ai";
const CREATE_PATH = "/alibailian/api/v1/services/aigc/video-generation/video-synthesis";
const DEFAULT_MODEL = "wan2.5-i2v-preview";
// 文档示例首帧图，便于无参数直接跑通。
const DEFAULT_IMAGE = "https://brainrot-yt-shorts.oss-cn-beijing.aliyuncs.com/images/cached/55a955b7e41723417281051d7bebdb45.png";
const DEFAULT_PROMPT = "镜头缓慢推进，光线由清晨的冷色调逐渐变为温暖的金色夕阳";
const RESOLUTIONS = new Set(["480P", "720P", "1080P"]);
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp"]);
// 签名有效期需覆盖排队+生成时长，取 1 小时。
const COS_SIGN_EXPIRES = 3600;
// DashScope 任务状态：PENDING / RUNNING 为进行中。
const SUCCESS = new Set(["SUCCEEDED"]);
const FAILURE = new Set(["FAILED", "CANCELED", "UNKNOWN"]);

type Payload = Record<string, unknown>;
export type CreateAction = "basic" | "custom";

export interface RequestOptions {
  model?: string;
  prompt?: string;
  image?: string;
  negativePrompt?: string;
  audioUrl?: string;
  resolution?: string;
  duration?: string;
  audio?: string;
  promptExtend?: string;
  watermark?: string;
  seed?: string;
  extra?: string;
}

export interface Config {
  apiBase: string;
  apiKey: string;
  timeout: number;
}

/** 上传函数签名：本地路径 + COS key → 公网 URL。默认使用 cos-upload.ts，测试可注入替身。 */
export type Uploader = (localPath: string, cosKey: string) => Promise<string>;

function positiveInteger(value: string, name: string, max = 2147483647): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0 || number > max) throw new Error(`${name} 必须是 1～${max} 的整数`);
  return number;
}

function nonempty(value: string, name: string): string {
  if (!value.trim()) throw new Error(`${name} 不能为空`);
  return value.trim();
}

function bool(value: string, name: string): boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${name} 只能是 true 或 false`);
}

function httpUrl(value: string, name: string): string {
  const input = nonempty(value, name);
  if (!/^https?:\/\//i.test(input)) throw new Error(`${name} 只接受 HTTP(S) URL，本地文件需先上传 COS: ${input}`);
  return input;
}

async function cosUploader(localPath: string, cosKey: string): Promise<string> {
  // 动态导入：只有真正上传本地图片时才加载 COS SDK；存储桶私有读，需签名 URL。
  const { uploadFile } = await import("./cos-upload.ts");
  return uploadFile(localPath, cosKey, COS_SIGN_EXPIRES);
}

/** --image 为本地文件时上传 COS 换签名 URL；HTTP(S) URL 原样返回。 */
export async function resolveImage(input: string | undefined, upload: Uploader = cosUploader): Promise<string | undefined> {
  if (input === undefined) return undefined;
  const value = nonempty(input, "--image");
  if (/^https?:\/\//i.test(value)) return value;
  const ext = extname(value).toLowerCase();
  if (!IMAGE_EXTS.has(ext)) throw new Error(`--image 需要 HTTP(S) URL 或本地 PNG/JPG/JPEG/WebP/BMP 文件: ${value}`);
  const path = resolve(value);
  if (!existsSync(path)) throw new Error(`--image 本地文件不存在: ${value}`);
  if (!statSync(path).size) throw new Error(`--image 不能为空文件: ${value}`);
  const url = await upload(path, `openlux-wan/${randomUUID()}${ext}`);
  console.log(`[COS] ${value} -> ${url}`);
  return url;
}

/** i2v 模型必须有首帧图；wan3.0-video 等通用模型交给服务端判断。 */
export function requiresImage(model: string): boolean {
  return /-i2v/.test(model);
}

export function buildRequest(action: CreateAction, options: RequestOptions = {}): Payload {
  const model = nonempty(options.model ?? DEFAULT_MODEL, "--model");
  if (!/^wan/i.test(model)) throw new Error("--model 需要 wan 系列模型（例如 wan2.5-i2v-preview、wan2.6-i2v、wan3.0-video）");
  const prompt = nonempty(options.prompt ?? DEFAULT_PROMPT, "--prompt");
  // basic 未传图时使用文档示例图；custom 不补默认值，便于测试纯文生能力。
  const rawImage = options.image ?? (action === "basic" ? DEFAULT_IMAGE : undefined);
  if (!rawImage && requiresImage(model)) throw new Error(`${model} 为图生视频模型，需要 --image 首帧图`);

  const input: Payload = { prompt };
  if (rawImage) input.img_url = httpUrl(rawImage, "--image");
  if (options.negativePrompt !== undefined) input.negative_prompt = nonempty(options.negativePrompt, "--negative-prompt");
  if (options.audioUrl !== undefined) input.audio_url = httpUrl(options.audioUrl, "--audio-url");

  const resolution = (options.resolution ?? "480P").toUpperCase();
  if (!RESOLUTIONS.has(resolution)) throw new Error("--resolution 仅支持 480P / 720P / 1080P");
  const parameters: Payload = {
    resolution,
    prompt_extend: bool(options.promptExtend ?? "true", "--prompt-extend"),
    audio: bool(options.audio ?? "true", "--audio"),
  };
  if (options.duration !== undefined) parameters.duration = positiveInteger(options.duration, "--duration", 60);
  if (options.watermark !== undefined) parameters.watermark = bool(options.watermark, "--watermark");
  if (options.seed !== undefined) {
    const seed = Number(options.seed);
    if (!Number.isSafeInteger(seed) || seed < 0 || seed > 2147483647) throw new Error("--seed 必须是 0～2147483647 的整数");
    parameters.seed = seed;
  }
  if (options.extra !== undefined) {
    // --extra 以 JSON 对象合并进 parameters，用于 shot_type 等文档未列出的字段。
    let extra: unknown;
    try { extra = JSON.parse(options.extra); }
    catch { throw new Error("--extra 必须是 JSON 对象"); }
    if (!extra || typeof extra !== "object" || Array.isArray(extra)) throw new Error("--extra 必须是 JSON 对象");
    Object.assign(parameters, extra);
  }
  return { model, input, parameters };
}

function asObject(value: unknown): Payload {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Payload : {};
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string" && value.trim().length > 0)?.trim();
}

export function inspectTask(payload: Payload): { taskId?: string; status?: string; videoUrl?: string } {
  const output = asObject(payload.output);
  return {
    taskId: firstString(output.task_id),
    status: firstString(output.task_status)?.toUpperCase(),
    videoUrl: firstString(output.video_url),
  };
}

/** 兼容 NewApiError {error:{message}} 与 DashScope {code,message}。 */
function errorMessage(payload: Payload): string | undefined {
  if (payload.error) return firstString(asObject(payload.error).message, payload.error) ?? JSON.stringify(payload.error);
  if (typeof payload.code === "string" && payload.code) return `${payload.code}: ${firstString(payload.message) ?? ""}`;
  return undefined;
}

export async function requestJson(method: "GET" | "POST", path: string, body: unknown | undefined, config: Config): Promise<Payload> {
  const url = `${config.apiBase.replace(/\/+$/, "")}${path}`;
  console.log(`[${method}] ${url}`);
  const headers: Record<string, string> = { Authorization: `Bearer ${config.apiKey}`, Accept: "application/json" };
  if (method === "POST") {
    headers["Content-Type"] = "application/json";
    // DashScope 视频合成只支持异步调用，原生接口要求该头；中转站透传时一并带上。
    headers["X-DashScope-Async"] = "enable";
  }
  // POST 失败不自动重发，避免重复扣费；已拿到 task_id 时用 query 继续。
  const response = await fetch(url, {
    method, headers,
    body: method === "POST" ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(config.timeout),
  });
  const raw = await response.text();
  console.log(`[响应] HTTP ${response.status}\n${raw}`);
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${raw}`);
  let json: unknown;
  try { json = JSON.parse(raw); }
  catch { throw new Error(`响应不是有效 JSON: ${raw}`); }
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new Error("响应必须是 JSON 对象");
  const payload = json as Payload;
  const error = errorMessage(payload);
  if (error) throw new Error(`API 错误: ${error}`);
  return payload;
}

export function queryPath(taskId: string): string {
  return `/alibailian/api/v1/tasks/${encodeURIComponent(nonempty(taskId, "task_id"))}`;
}

export function isComplete(payload: Payload, taskId: string): boolean {
  const { status, videoUrl } = inspectTask(payload);
  const output = asObject(payload.output);
  if (status && FAILURE.has(status)) {
    const reason = firstString(output.message, output.code, payload.message) ?? JSON.stringify(payload);
    throw new Error(`任务 ${taskId} 失败（${status}）: ${reason}`);
  }
  if (status && SUCCESS.has(status)) {
    if (!videoUrl) throw new Error(`任务 ${taskId} 状态为 ${status}，但缺少 output.video_url，请检查原始响应`);
    return true;
  }
  if (!status) throw new Error(`任务 ${taskId} 响应缺少 output.task_status`);
  return false;
}

export async function pollTask(
  taskId: string, config: Config, interval = 15000, maxAttempts = 80,
  onResponse?: (payload: Payload) => void,
): Promise<Payload> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) await sleep(interval);
    const payload = await requestJson("GET", queryPath(taskId), undefined, config);
    onResponse?.(payload);
    console.log(`[轮询] ${attempt}/${maxAttempts} task=${taskId} status=${inspectTask(payload).status ?? "无状态字段"}`);
    if (isComplete(payload, taskId)) return payload;
  }
  throw new Error(`轮询达到上限 ${maxAttempts} 次，任务 ID: ${taskId}；可用 npm run openlux:wan:query -- ${JSON.stringify(taskId)} --poll 继续`);
}

async function downloadVideo(payload: Payload, prefix: string, timeout: number): Promise<void> {
  const url = inspectTask(payload).videoUrl!;
  const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
  if (!response.ok) throw new Error(`视频下载失败 HTTP ${response.status}: ${url}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length) throw new Error("视频下载返回空文件");
  writeFileSync(`${prefix}.mp4`, bytes);
  console.log(`[视频已保存] ${prefix}.mp4 (${bytes.length} bytes)`);
}

function usage() {
  console.log(`OpenLux 万相（Wan）视频测试（2026-11-23 Claude）
用法：npm run openlux:wan:<basic|custom|query> -- [选项]
  basic                  图生视频（默认 ${DEFAULT_MODEL} + 文档示例图，480P），自动轮询并下载
  custom                 自定义参数，不补默认图；默认只提交，加 --poll 轮询
  query <task_id>        单次查询；加 --poll 持续轮询
选项：
  --model <id>           wan2.5-i2v-preview / wan2.6-i2v / wan3.0-video
  --prompt <text>        提示词
  --image <url|path>     首帧图：HTTP(S) URL 或本地图片（自动上传腾讯云 COS 换签名 URL）
  --negative-prompt <t>  反向提示词
  --audio-url <url>      自定义音频 URL（input.audio_url）
  --resolution <r>       480P / 720P / 1080P，默认 480P
  --duration <秒>        视频时长，不传由服务端默认
  --audio <b>            自动配音，默认 true
  --prompt-extend <b>    提示词智能改写，默认 true
  --watermark <b>        仅显式传入时发送
  --seed <n>             随机种子
  --extra <json>         合并进 parameters 的额外字段，如 '{"shot_type":"multi"}'
  --poll                 提交/查询后轮询到完成
  --interval <ms>        轮询间隔，默认 15000
  --max-retries <n>      最大查询次数，默认 80
  --timeout <ms>         单次请求及下载超时，默认 120000
  --no-download          成功后不下载视频
  --output <dir>         保存目录，默认项目 output/
  --dry-run              打印 URL 和请求体，不联网、不要求密钥
环境变量：OPENLUX_API_KEY、OPENLUX_WAN_API_BASE、OPENLUX_TIMEOUT_MS；本地图片另需 COS_SECRET_ID、COS_SECRET_KEY`);
}

export async function main(argv = process.argv.slice(2), upload: Uploader = cosUploader): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    model: { type: "string" }, prompt: { type: "string" }, image: { type: "string" },
    "negative-prompt": { type: "string" }, "audio-url": { type: "string" },
    resolution: { type: "string" }, duration: { type: "string" }, audio: { type: "string" },
    "prompt-extend": { type: "string" }, watermark: { type: "string" }, seed: { type: "string" }, extra: { type: "string" },
    poll: { type: "boolean" }, "no-download": { type: "boolean" }, "dry-run": { type: "boolean" },
    interval: { type: "string", default: "15000" }, "max-retries": { type: "string", default: "80" },
    timeout: { type: "string" }, output: { type: "string" }, help: { type: "boolean", short: "h" },
  } });
  const action = positionals[0];
  if (values.help || !action || action === "help") { usage(); return; }
  if (!["basic", "custom", "query"].includes(action)) throw new Error(`未知命令: ${action}`);
  const isQuery = action === "query";
  if (positionals.length !== (isQuery ? 2 : 1)) throw new Error(isQuery ? "query 需要且仅接受一个 task_id" : "命令不接受额外位置参数，请使用 --prompt 等选项");

  const options: RequestOptions = {
    model: values.model, prompt: values.prompt, image: values.image,
    negativePrompt: values["negative-prompt"], audioUrl: values["audio-url"],
    resolution: values.resolution, duration: values.duration, audio: values.audio,
    promptExtend: values["prompt-extend"], watermark: values.watermark, seed: values.seed, extra: values.extra,
  };
  if (isQuery && Object.values(options).some((v) => v !== undefined)) throw new Error("query 不接受生成参数");
  const taskId = isQuery ? nonempty(positionals[1], "task_id") : undefined;
  // 先用占位 URL 校验全部参数，避免参数错误时白白上传 COS。
  const placeholder = options.image && !/^https?:\/\//i.test(options.image.trim()) ? "https://local-image.pending/0" : options.image;
  if (!isQuery) buildRequest(action as CreateAction, { ...options, image: placeholder });
  const interval = positiveInteger(values.interval, "--interval");
  const attempts = positiveInteger(values["max-retries"], "--max-retries");
  const envPath = resolve(import.meta.dirname, "../.env");
  if (existsSync(envPath)) loadEnvFile(envPath);
  const apiBase = (process.env.OPENLUX_WAN_API_BASE ?? API_BASE).replace(/\/+$/, "");
  const timeout = positiveInteger(values.timeout ?? process.env.OPENLUX_TIMEOUT_MS ?? "120000", "--timeout");
  const path = isQuery ? queryPath(taskId!) : CREATE_PATH;

  if (values["dry-run"]) {
    // dry-run 仍校验本地文件，但不上传，用 https://cos.dry-run/<文件名> 占位。
    const body = isQuery ? undefined : buildRequest(action as CreateAction, {
      ...options, image: await resolveImage(options.image, async (local) => `https://cos.dry-run/${basename(local)}`),
    });
    console.log(`[dry-run] ${isQuery ? "GET" : "POST"} ${apiBase}${path}\n${JSON.stringify(body, null, 2) ?? "（无请求体）"}`);
    return;
  }
  const apiKey = process.env.OPENLUX_API_KEY;
  if (!apiKey?.trim() || apiKey === "your_api_key_here") throw new Error("请在 .env 设置 OPENLUX_API_KEY");
  const config = { apiBase, apiKey, timeout };
  const output = resolve(values.output ?? resolve(import.meta.dirname, "../output"));
  mkdirSync(output, { recursive: true });
  const prefix = resolve(output, `openlux_wan_${Date.now()}_${randomUUID()}`);
  const save = (suffix: string, payload: Payload) => {
    writeFileSync(`${prefix}_${suffix}.json`, JSON.stringify(payload, null, 2) + "\n");
    console.log(`[响应已保存] ${prefix}_${suffix}.json`);
  };

  let result: Payload;
  if (isQuery) {
    result = values.poll
      ? await pollTask(taskId!, config, interval, attempts, (payload) => save("query", payload))
      : await requestJson("GET", path, undefined, config);
    if (!values.poll) save("query", result);
    if (isComplete(result, taskId!) && !values["no-download"]) await downloadVideo(result, prefix, timeout);
    return;
  }

  const started = Date.now();
  const body = buildRequest(action as CreateAction, { ...options, image: await resolveImage(options.image, upload) });
  result = await requestJson("POST", path, body, config);
  save("create", result);
  const createdId = inspectTask(result).taskId;
  if (!createdId) throw new Error("创建响应缺少 output.task_id，请检查已保存的原始响应");
  console.log(`[任务 ID] ${createdId}\n继续查询: npm run openlux:wan:query -- ${JSON.stringify(createdId)} --poll`);
  if (action === "custom" && !values.poll) return;
  if (!isComplete(result, createdId)) {
    result = await pollTask(createdId, config, interval, attempts, (payload) => save("query", payload));
  }
  console.log(`[完成] 耗时 ${((Date.now() - started) / 1000).toFixed(1)}s，视频: ${inspectTask(result).videoUrl}`);
  if (!values["no-download"]) await downloadVideo(result, prefix, timeout);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(`[错误] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
