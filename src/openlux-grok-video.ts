import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { loadEnvFile } from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

// 2026-11-06 Codex：OpenLux Grok Imagine 原生 JSON 入口，协议差异及来源见 docs/openlux-grok-video.md。
const API_BASE = "https://api.openlux.ai";
const DEFAULT_MODEL = "grok-imagine-video";
const DEFAULT_PROMPT = "A serene lake at sunrise with mist rolling over the water";
const SUCCESS = new Set(["done", "completed", "succeeded", "success"]);
const FAILURE = new Set(["failed", "error", "expired", "cancelled", "canceled", "rejected"]);

type Payload = Record<string, unknown>;
type CreateAction = "basic" | "custom" | "i2v" | "edit";

interface RequestOptions {
  model?: string;
  prompt?: string;
  duration?: string;
  ratio?: string;
  resolution?: string;
  imageUrl?: string;
  imageFile?: string;
  videoUrl?: string;
}

interface Config {
  apiBase: string;
  apiKey: string;
  timeout: number;
}

function positiveInteger(value: string, name: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0 || number > 2147483647) {
    throw new Error(`${name} 必须是 1～2147483647 的整数`);
  }
  return number;
}

function nonempty(value: string, name: string): string {
  if (!value.trim()) throw new Error(`${name} 不能为空`);
  return value.trim();
}

function mediaUrl(value: string, name: string, allowData = false): string {
  const url = nonempty(value, name);
  if (allowData && /^data:image\/(png|jpeg|webp);base64,\S+$/i.test(url)) return url;
  let parsed: URL;
  try { parsed = new URL(url); }
  catch { throw new Error(`${name} 必须是 HTTP(S) URL${allowData ? " 或图片 data URL" : ""}`); }
  if (!["http:", "https:"].includes(parsed.protocol)) throw new Error(`${name} 必须是 HTTP(S) URL`);
  return url;
}

function imageFileToDataUrl(file: string): string {
  const types: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };
  const mime = types[extname(file).toLowerCase()];
  if (!mime) throw new Error("--image-file 仅支持 PNG/JPG/JPEG/WebP");
  const bytes = readFileSync(resolve(file));
  if (!bytes.length) throw new Error("--image-file 不能为空文件");
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

export function buildRequest(action: CreateAction, options: RequestOptions = {}): Payload {
  const model = nonempty(options.model ?? DEFAULT_MODEL, "--model");
  if (!model.startsWith("grok-imagine-video")) throw new Error("--model 需要 grok-imagine-video 系列模型");
  const prompt = nonempty(options.prompt ?? (action === "edit" ? "Give the woman a silver necklace" : DEFAULT_PROMPT), "--prompt");
  const body: Payload = { model, prompt };

  if (action === "edit") {
    if (!options.videoUrl) throw new Error("edit 需要 --video-url 指定公开可访问的源视频");
    if (options.imageUrl !== undefined || options.imageFile !== undefined) throw new Error("edit 不接受图片输入");
    if (options.duration !== undefined) throw new Error("edit 不支持 --duration，时长沿用源视频");
    body.video = { url: mediaUrl(options.videoUrl, "--video-url") };
  } else {
    if (options.videoUrl !== undefined) throw new Error("--video-url 仅用于 edit");
    if (options.imageUrl !== undefined && options.imageFile !== undefined) throw new Error("--image-url 与 --image-file 只能提供一个");
    if (action === "i2v" && options.imageUrl === undefined && options.imageFile === undefined) {
      throw new Error("i2v 需要 --image-url 或 --image-file");
    }
    body.duration = positiveInteger(options.duration ?? "4", "--duration");
    if (options.imageUrl !== undefined) body.image = { url: mediaUrl(options.imageUrl, "--image-url", true) };
    if (options.imageFile !== undefined) body.image = { url: imageFileToDataUrl(options.imageFile) };
  }

  // OpenLux 编辑示例包含这两项；原生 xAI 不支持，故编辑时只透传显式输入。
  const ratio = options.ratio ?? (action === "edit" ? undefined : "16:9");
  const resolution = options.resolution ?? (action === "edit" ? undefined : "480p");
  if (ratio !== undefined) {
    if (!/^[1-9]\d*:[1-9]\d*$/.test(ratio)) throw new Error("--ratio 必须是宽:高，例如 16:9");
    body.aspect_ratio = ratio;
  }
  if (resolution !== undefined) body.resolution = nonempty(resolution, "--resolution");
  return body;
}

function asObject(value: unknown): Payload {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Payload : {};
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string" && value.trim().length > 0)?.trim();
}

export function inspectTask(payload: Payload): { taskId?: string; status?: string; videoUrl?: string } {
  // 仅检查任务层和明确的输出字段，避免把 detail.input 中的原素材识别为结果。
  const layers = [payload, asObject(payload.data), asObject(payload.detail)];
  return {
    taskId: firstString(...layers.flatMap((item) => [item.id, item.request_id, item.task_id])),
    status: firstString(...layers.map((item) => item.status))?.toLowerCase(),
    videoUrl: firstString(...layers.flatMap((item) => [item.video_url, asObject(item.video).url])),
  };
}

function errorMessage(payload: Payload): string | undefined {
  const layers = [payload, asObject(payload.data), asObject(payload.detail)];
  for (const item of layers) {
    if (item.error) {
      return firstString(asObject(item.error).message, item.error) ?? JSON.stringify(item.error);
    }
  }
  return undefined;
}

export async function requestJson(method: "GET" | "POST", path: string, body: unknown | undefined, config: Config): Promise<Payload> {
  const url = `${config.apiBase.replace(/\/+$/, "")}${path}`;
  console.log(`[${method}] ${url}`);
  // 超时包含响应体读取；POST 失败不重试，已有 ID 可用 query 继续查询。
  const response = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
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

function isComplete(payload: Payload, taskId: string): boolean {
  const { status, videoUrl } = inspectTask(payload);
  const error = errorMessage(payload);
  if (error || (status && FAILURE.has(status))) {
    throw new Error(`任务 ${taskId} 失败（${status ?? "error"}）: ${error ?? firstString(payload.message) ?? JSON.stringify(payload)}`);
  }
  if (status && SUCCESS.has(status)) {
    if (!videoUrl) throw new Error(`任务 ${taskId} 状态为 ${status}，但缺少视频 URL，请检查原始响应`);
    return true;
  }
  // 原生服务也可能直接返回 video.url 而省略 status；pending 即使带 URL 也不提前完成。
  if (!status && videoUrl) return true;
  if (!status) throw new Error(`任务 ${taskId} 响应缺少任务状态和视频 URL`);
  return false;
}

export async function pollTask(
  taskId: string, config: Config, interval = 10000, maxAttempts = 90,
  onResponse?: (payload: Payload) => void,
): Promise<Payload> {
  positiveInteger(String(interval), "--interval");
  positiveInteger(String(maxAttempts), "--max-retries");
  nonempty(taskId, "task_id");
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) await sleep(interval);
    const payload = await requestJson("GET", `/v1/videos/${encodeURIComponent(taskId)}`, undefined, config);
    onResponse?.(payload);
    console.log(`[轮询] ${attempt}/${maxAttempts} task=${taskId} status=${inspectTask(payload).status ?? "无状态字段"}`);
    if (isComplete(payload, taskId)) return payload;
  }
  throw new Error(`轮询达到上限 ${maxAttempts} 次，任务 ID: ${taskId}；可用 query ${taskId} --poll 继续查询`);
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
  console.log(`OpenLux Grok Imagine 视频测试（2026-11-06 Codex）
用法：npm run openlux:grok:<basic|custom|i2v|edit|query> -- [选项]
  basic                 文生视频，自动轮询并下载
  custom                自定义生成，默认只提交
  i2v                   图生视频，必须指定 --image-url 或 --image-file
  edit                  编辑视频，必须指定 --video-url
  query <task_id>        单次查询；添加 --poll 持续轮询
选项：
  --prompt <text>        提示词
  --model <id>           默认 grok-imagine-video
  --duration <seconds>   默认 4，生成时使用；编辑不支持
  --ratio <width:height> 默认 16:9，编辑时仅显式传入
  --resolution <value>  默认 480p，编辑时仅显式传入
  --image-url <url>      图片 URL 或 data URL，发送 image.url
  --image-file <path>    本地 PNG/JPG/JPEG/WebP，转图片 data URL
  --video-url <url>      编辑的源视频，发送 video.url
  --poll                提交/查询后轮询到完成
  --interval <ms>        轮询间隔，默认 10000
  --max-retries <n>      最大查询次数，默认 90
  --timeout <ms>         单次请求及下载超时，默认 120000
  --no-download         成功后只保留响应和视频地址
  --output <dir>        保存目录，默认项目 output/
  --dry-run             打印 URL 和请求体，不联网、不要求密钥
  --help                显示帮助
环境变量：OPENLUX_API_KEY、OPENLUX_GROK_API_BASE、OPENLUX_TIMEOUT_MS（支持项目 .env）`);
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    model: { type: "string" }, prompt: { type: "string" }, duration: { type: "string" },
    ratio: { type: "string" }, resolution: { type: "string" },
    "image-url": { type: "string" }, "image-file": { type: "string" }, "video-url": { type: "string" },
    poll: { type: "boolean" }, "no-download": { type: "boolean" }, "dry-run": { type: "boolean" },
    interval: { type: "string", default: "10000" }, "max-retries": { type: "string", default: "90" },
    timeout: { type: "string" }, output: { type: "string" }, help: { type: "boolean", short: "h" },
  } });
  const action = positionals[0];
  if (values.help || !action || action === "help") { usage(); return; }
  if (!["basic", "custom", "i2v", "edit", "query"].includes(action)) throw new Error(`未知命令: ${action}`);
  const isQuery = action === "query";
  if (positionals.length !== (isQuery ? 2 : 1)) throw new Error(isQuery ? "query 需要且仅接受一个 task_id" : "命令不接受额外位置参数，请使用 --prompt 等选项");
  if (isQuery && [values.model, values.prompt, values.duration, values.ratio, values.resolution, values["image-url"], values["image-file"], values["video-url"]].some((v) => v !== undefined)) {
    throw new Error("query 不接受生成或编辑参数");
  }
  const taskId = isQuery ? nonempty(positionals[1], "task_id") : undefined;
  const body = isQuery ? undefined : buildRequest(action as CreateAction, {
    model: values.model, prompt: values.prompt, duration: values.duration,
    ratio: values.ratio, resolution: values.resolution,
    imageUrl: values["image-url"], imageFile: values["image-file"], videoUrl: values["video-url"],
  });
  const interval = positiveInteger(values.interval, "--interval");
  const attempts = positiveInteger(values["max-retries"], "--max-retries");
  const envPath = resolve(import.meta.dirname, "../.env");
  if (existsSync(envPath)) loadEnvFile(envPath);
  const apiBase = (process.env.OPENLUX_GROK_API_BASE ?? API_BASE).replace(/\/+$/, "");
  const timeout = positiveInteger(values.timeout ?? process.env.OPENLUX_TIMEOUT_MS ?? "120000", "--timeout");
  const path = isQuery ? `/v1/videos/${encodeURIComponent(taskId!)}` : `/v1/videos/${action === "edit" ? "edits" : "generations"}`;
  if (values["dry-run"]) {
    // 本地图片可很大，预览省略编码但保留实际发送字段。
    const preview = JSON.stringify(body, (_key, value: unknown) => typeof value === "string" && value.startsWith("data:") ? `[图片 data URL，${value.length} 字符]` : value, 2);
    console.log(`[dry-run] ${isQuery ? "GET" : "POST"} ${apiBase}${path}\n${preview ?? "（无请求体）"}`);
    return;
  }
  const apiKey = process.env.OPENLUX_API_KEY;
  if (!apiKey?.trim() || apiKey === "your_api_key_here") throw new Error("请在 .env 设置 OPENLUX_API_KEY");
  const config = { apiBase, apiKey, timeout };
  const output = resolve(values.output ?? resolve(import.meta.dirname, "../output"));
  mkdirSync(output, { recursive: true });
  const prefix = resolve(output, `openlux_grok_${Date.now()}_${randomUUID()}`);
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
  result = await requestJson("POST", path, body, config);
  save("create", result);
  const createdId = inspectTask(result).taskId;
  if (!createdId) throw new Error("创建响应缺少任务 ID（id/request_id/task_id），请检查已保存的原始响应");
  console.log(`[任务 ID] ${createdId}\n继续查询: npm run openlux:grok:query -- ${JSON.stringify(createdId)} --poll`);
  // 提交响应通常只有 ID；若已有状态则立即识别失败或完成。
  const submitted = inspectTask(result);
  const completed = submitted.status || submitted.videoUrl ? isComplete(result, createdId) : false;
  if (!completed && (action === "basic" || values.poll)) {
    result = await pollTask(createdId, config, interval, attempts, (payload) => save("query", payload));
  } else if (!completed) {
    return;
  }
  if (!values["no-download"]) await downloadVideo(result, prefix, timeout);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(`[错误] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
