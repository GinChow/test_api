import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { loadEnvFile } from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

// 2026-11-23 Claude：OpenLux VEO 统一视频接口（POST /v1/video/create + GET /v1/video/query?id=）。
// 来源：用户提供的 OpenLux「创建视频（参考图）」文档；images 能力按模型族区分：
//   veo2 / veo2-fast / veo2-pro：仅首帧（≤1 张）；*-components：参考图 1~3 张；其余：首帧或首尾帧（≤2 张）。
// 2026-11-23 实测：当前 token 的 /v1/models 只有 veo_3_1、veo_3_1-fast、veo_3_1-components，点号写法返回 404 model_not_found。
const API_BASE = "https://api.openlux.ai";
const DEFAULT_PROMPT = "A cow slowly floats up into a bright blue sky above a green meadow, cinematic";
const DEFAULT_MODELS: Record<CreateAction, string> = {
  basic: "veo_3_1-fast",
  custom: "veo_3_1-fast",
  frames: "veo_3_1-fast",
  components: "veo_3_1-components",
};
const SUCCESS = new Set(["completed", "succeeded", "success", "succeed", "done", "finished"]);
const FAILURE = new Set(["failed", "fail", "error", "expired", "cancelled", "canceled", "rejected"]);

type Payload = Record<string, unknown>;
export type CreateAction = "basic" | "custom" | "frames" | "components";

export interface RequestOptions {
  model?: string;
  prompt?: string;
  ratio?: string;
  images?: string[];
  enhancePrompt?: string;
  upsample?: string;
  flClose?: string;
  watermark?: string;
}

export interface Config {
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

function bool(value: string, name: string): boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${name} 只能是 true 或 false`);
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
// 签名有效期需覆盖排队+生成时长，取 1 小时。
const COS_SIGN_EXPIRES = 3600;

/** 上传函数签名：本地路径 + COS key → 公网 URL。默认使用 cos-upload.ts，测试可注入替身。 */
export type Uploader = (localPath: string, cosKey: string) => Promise<string>;

async function cosUploader(localPath: string, cosKey: string): Promise<string> {
  // 动态导入：只有真正上传本地图片时才加载 COS SDK 并校验 COS 凭证。
  // 2026-11-23 实测存储桶为私有读（匿名访问 403），必须生成签名 URL 才能被 OpenLux 拉取。
  const { uploadFile } = await import("./cos-upload.ts");
  return uploadFile(localPath, cosKey, COS_SIGN_EXPIRES);
}

function imageUrl(value: string): string {
  const input = nonempty(value, "--image");
  if (!/^https?:\/\//i.test(input)) throw new Error(`images 只接受 HTTP(S) URL，本地文件需先上传 COS: ${input}`);
  return input;
}

/** 把 --image 中的本地文件上传到腾讯云 COS 换成 URL；HTTP(S) URL 原样保留，顺序不变。 */
export async function resolveImages(images: string[], upload: Uploader = cosUploader): Promise<string[]> {
  const result: string[] = [];
  for (const raw of images) {
    const input = nonempty(raw, "--image");
    if (/^https?:\/\//i.test(input)) { result.push(input); continue; }
    const ext = extname(input).toLowerCase();
    if (!IMAGE_EXTS.has(ext)) throw new Error(`--image 需要 HTTP(S) URL 或本地 PNG/JPG/JPEG/WebP 文件: ${input}`);
    const path = resolve(input);
    if (!existsSync(path)) throw new Error(`--image 本地文件不存在: ${input}`);
    if (!statSync(path).size) throw new Error(`--image 不能为空文件: ${input}`);
    const url = await upload(path, `openlux-veo/${randomUUID()}${ext}`);
    console.log(`[COS] ${input} -> ${url}`);
    result.push(url);
  }
  return result;
}

/** 按模型名返回 images 的数量上限与能力说明。 */
export function imageLimit(model: string): { min: number; max: number; kind: string } {
  if (model.includes("components")) return { min: 1, max: 3, kind: "参考图" };
  if (/^veo2(-fast|-pro)?$/.test(model)) return { min: 0, max: 1, kind: "首帧" };
  return { min: 0, max: 2, kind: "首帧/首尾帧" };
}

export function buildRequest(action: CreateAction, options: RequestOptions = {}): Payload {
  const model = nonempty(options.model ?? DEFAULT_MODELS[action], "--model");
  if (!/^veo/i.test(model)) throw new Error("--model 需要 veo 系列模型（例如 veo3.1-fast）");
  const prompt = nonempty(options.prompt ?? DEFAULT_PROMPT, "--prompt");
  const ratio = options.ratio ?? "16:9";
  if (!["16:9", "9:16"].includes(ratio)) throw new Error("--ratio 仅支持 16:9 或 9:16");
  const images = (options.images ?? []).map(imageUrl);

  const limit = imageLimit(model);
  if (action === "frames") {
    if (model.includes("components")) throw new Error("frames 不能使用 components 模型，请改用 components 命令");
    if (images.length < 1) throw new Error("frames 需要 1～2 个 --image（首帧，可选尾帧）");
  }
  if (action === "components" && !model.includes("components")) {
    throw new Error("components 需要 *-components 模型，例如 veo3.1-fast-components");
  }
  if (action === "basic" && images.length) throw new Error("basic 为纯文生视频，不接受 --image；请用 frames/components/custom");
  // basic/custom 允许 components 模型不传图时由服务端报错，这里仍按文档下限提前拦截。
  if (images.length < limit.min || images.length > limit.max) {
    throw new Error(`${model} 支持${limit.kind}，--image 数量需在 ${limit.min}～${limit.max} 之间，当前 ${images.length}`);
  }

  const body: Payload = {
    model,
    prompt,
    aspect_ratio: ratio,
    // VEO 仅支持英文提示词，中文提示词需开启自动翻译，默认开启。
    enhance_prompt: bool(options.enhancePrompt ?? "true", "--enhance-prompt"),
    enable_upsample: bool(options.upsample ?? "false", "--upsample"),
    veo_fl_close: bool(options.flClose ?? "false", "--fl-close"),
  };
  if (images.length) body.images = images;
  if (options.watermark !== undefined) body.watermark = bool(options.watermark, "--watermark");
  return body;
}

function asObject(value: unknown): Payload {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Payload : {};
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string" && value.trim().length > 0)?.trim();
}

export function inspectTask(payload: Payload): { taskId?: string; status?: string; videoUrl?: string } {
  // 只检查任务层与明确的输出字段，避免把 images 等输入素材误认为结果。
  const layers = [payload, asObject(payload.data), asObject(payload.detail)];
  return {
    taskId: firstString(...layers.flatMap((item) => [item.id, item.task_id])),
    status: firstString(...layers.map((item) => item.status))?.toLowerCase(),
    videoUrl: firstString(...layers.flatMap((item) => [item.video_url, asObject(item.video).url, item.upsample_video_url])),
  };
}

function errorMessage(payload: Payload): string | undefined {
  for (const item of [payload, asObject(payload.data), asObject(payload.detail)]) {
    if (item.error) return firstString(asObject(item.error).message, item.error) ?? JSON.stringify(item.error);
  }
  return undefined;
}

export async function requestJson(method: "GET" | "POST", path: string, body: unknown | undefined, config: Config): Promise<Payload> {
  const url = `${config.apiBase.replace(/\/+$/, "")}${path}`;
  console.log(`[${method}] ${url}`);
  // 超时覆盖响应体读取；POST 失败不自动重发，避免重复扣费，已拿到 ID 时用 query 继续。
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

export function queryPath(taskId: string): string {
  return `/v1/video/query?id=${encodeURIComponent(nonempty(taskId, "task_id"))}`;
}

function isComplete(payload: Payload, taskId: string): boolean {
  const { status, videoUrl } = inspectTask(payload);
  if (status && FAILURE.has(status)) {
    throw new Error(`任务 ${taskId} 失败（${status}）: ${firstString(payload.message, payload.fail_reason) ?? JSON.stringify(payload)}`);
  }
  if (status && SUCCESS.has(status)) {
    if (!videoUrl) throw new Error(`任务 ${taskId} 状态为 ${status}，但缺少视频 URL，请检查原始响应`);
    return true;
  }
  if (!status && videoUrl) return true;
  if (!status) throw new Error(`任务 ${taskId} 响应缺少任务状态和视频 URL`);
  // pending / processing / video_generating / video_upsampling 等均视为进行中。
  return false;
}

export async function pollTask(
  taskId: string, config: Config, interval = 10000, maxAttempts = 90,
  onResponse?: (payload: Payload) => void,
): Promise<Payload> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) await sleep(interval);
    const payload = await requestJson("GET", queryPath(taskId), undefined, config);
    onResponse?.(payload);
    console.log(`[轮询] ${attempt}/${maxAttempts} task=${taskId} status=${inspectTask(payload).status ?? "无状态字段"}${typeof payload.progress === "number" ? ` progress=${payload.progress}%` : ""}`);
    if (isComplete(payload, taskId)) return payload;
  }
  throw new Error(`轮询达到上限 ${maxAttempts} 次，任务 ID: ${taskId}；可用 npm run openlux:veo:query -- ${JSON.stringify(taskId)} --poll 继续`);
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
  console.log(`OpenLux VEO 视频测试（2026-11-23 Claude）
用法：npm run openlux:veo:<basic|frames|components|custom|query> -- [选项]
  basic                  文生视频（默认 veo_3_1-fast），自动轮询并下载
  frames                 首帧/首尾帧（默认 veo_3_1-fast），--image 1～2 个，自动轮询并下载
  components             参考图（默认 veo_3_1-components），--image 1～3 个，自动轮询并下载
  custom                 自定义参数，默认只提交；加 --poll 轮询
  query <task_id>        单次查询；加 --poll 持续轮询
选项：
  --model <id>           veo2 / veo2-fast / veo2-pro / veo3 / veo3-fast / veo3-pro / veo3.1 / veo3.1-fast /
                         veo3.1-pro / veo3.1-4k / veo3.1-components / veo3.1-fast-components 等
  --prompt <text>        提示词
  --image <url|path>     可重复；HTTP(S) URL 或本地 PNG/JPG/WebP（自动上传腾讯云 COS 换 URL）
  --ratio <16:9|9:16>    默认 16:9
  --enhance-prompt <b>   中文自动转英文，默认 true
  --upsample <b>         超分 enable_upsample，默认 false
  --fl-close <b>         veo_fl_close 关闭自动首尾帧，默认 false
  --watermark <b>        仅显式传入时发送
  --poll                 提交/查询后轮询到完成
  --interval <ms>        轮询间隔，默认 10000
  --max-retries <n>      最大查询次数，默认 90
  --timeout <ms>         单次请求及下载超时，默认 120000
  --no-download          成功后不下载视频
  --output <dir>         保存目录，默认项目 output/
  --dry-run              打印 URL 和请求体，不联网、不要求密钥
环境变量：OPENLUX_API_KEY、OPENLUX_VEO_API_BASE、OPENLUX_TIMEOUT_MS；本地图片另需 COS_SECRET_ID、COS_SECRET_KEY（可选 COS_BUCKET、COS_REGION）`);
}

export async function main(argv = process.argv.slice(2), upload: Uploader = cosUploader): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    model: { type: "string" }, prompt: { type: "string" }, ratio: { type: "string" },
    image: { type: "string", multiple: true },
    "enhance-prompt": { type: "string" }, upsample: { type: "string" },
    "fl-close": { type: "string" }, watermark: { type: "string" },
    poll: { type: "boolean" }, "no-download": { type: "boolean" }, "dry-run": { type: "boolean" },
    interval: { type: "string", default: "10000" }, "max-retries": { type: "string", default: "90" },
    timeout: { type: "string" }, output: { type: "string" }, help: { type: "boolean", short: "h" },
  } });
  const action = positionals[0];
  if (values.help || !action || action === "help") { usage(); return; }
  if (!["basic", "custom", "frames", "components", "query"].includes(action)) throw new Error(`未知命令: ${action}`);
  const isQuery = action === "query";
  if (positionals.length !== (isQuery ? 2 : 1)) throw new Error(isQuery ? "query 需要且仅接受一个 task_id" : "命令不接受额外位置参数，请使用 --prompt 等选项");
  const createOptions = [values.model, values.prompt, values.ratio, values.image, values["enhance-prompt"], values.upsample, values["fl-close"], values.watermark];
  if (isQuery && createOptions.some((v) => v !== undefined)) throw new Error("query 不接受生成参数");

  const taskId = isQuery ? nonempty(positionals[1], "task_id") : undefined;
  const options: RequestOptions = {
    model: values.model, prompt: values.prompt, ratio: values.ratio, images: values.image ?? [],
    enhancePrompt: values["enhance-prompt"], upsample: values.upsample, flClose: values["fl-close"], watermark: values.watermark,
  };
  // 先用占位 URL 校验全部参数（含图片数量），避免参数错误时白白上传 COS。
  const placeholders = options.images!.map((item, i) => /^https?:\/\//i.test(item.trim()) ? item : `https://local-image.pending/${i}`);
  if (!isQuery) buildRequest(action as CreateAction, { ...options, images: placeholders });
  const interval = positiveInteger(values.interval, "--interval");
  const attempts = positiveInteger(values["max-retries"], "--max-retries");
  const envPath = resolve(import.meta.dirname, "../.env");
  if (existsSync(envPath)) loadEnvFile(envPath);
  const apiBase = (process.env.OPENLUX_VEO_API_BASE ?? API_BASE).replace(/\/+$/, "");
  const timeout = positiveInteger(values.timeout ?? process.env.OPENLUX_TIMEOUT_MS ?? "120000", "--timeout");
  const path = isQuery ? queryPath(taskId!) : "/v1/video/create";

  if (values["dry-run"]) {
    // dry-run 仍校验本地文件，但不上传，用 https://cos.dry-run/<文件名> 占位。
    const body = isQuery ? undefined : buildRequest(action as CreateAction, {
      ...options, images: await resolveImages(options.images!, async (local) => `https://cos.dry-run/${basename(local)}`),
    });
    const preview = JSON.stringify(body, null, 2);
    console.log(`[dry-run] ${isQuery ? "GET" : "POST"} ${apiBase}${path}\n${preview ?? "（无请求体）"}`);
    return;
  }
  const apiKey = process.env.OPENLUX_API_KEY;
  if (!apiKey?.trim() || apiKey === "your_api_key_here") throw new Error("请在 .env 设置 OPENLUX_API_KEY");
  const config = { apiBase, apiKey, timeout };
  const output = resolve(values.output ?? resolve(import.meta.dirname, "../output"));
  mkdirSync(output, { recursive: true });
  const prefix = resolve(output, `openlux_veo_${Date.now()}_${randomUUID()}`);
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
  const body = buildRequest(action as CreateAction, { ...options, images: await resolveImages(options.images!, upload) });
  result = await requestJson("POST", path, body, config);
  save("create", result);
  const createdId = inspectTask(result).taskId;
  if (!createdId) throw new Error("创建响应缺少任务 ID，请检查已保存的原始响应");
  console.log(`[任务 ID] ${createdId}\n继续查询: npm run openlux:veo:query -- ${JSON.stringify(createdId)} --poll`);
  const submitted = inspectTask(result);
  const completed = submitted.status || submitted.videoUrl ? isComplete(result, createdId) : false;
  if (!completed && (action !== "custom" || values.poll)) {
    result = await pollTask(createdId, config, interval, attempts, (payload) => save("query", payload));
  } else if (!completed) {
    return;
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
