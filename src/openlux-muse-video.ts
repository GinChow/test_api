import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { loadEnvFile } from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

// 2026-11-23 Claude：OpenLux muse-video（OpenAI videos 风格）。
// 来源：用户提供的 OpenLux「创建视频 muse-video」文档：
//   POST /v1/videos 提交 → GET /v1/videos/{id} 轮询 → completed 后下载（GET /v1/videos/{id}/content）。
// 参数：seconds 4–30（不是 duration），size 1280x720 / 720x1280，resolution 只能 720p，
// input_reference 为首帧图 URL 或 data URL（PNG/JPEG/WebP），prompt 最多 4000 字。
// 实际时长向上取档：4、5→5；6→6；7、8→8；9、10→10；11–15→15；16–20→20；21–25→25；26–30→30。
const API_BASE = "https://api.openlux.ai";
const MODEL = "muse-video";
const DEFAULT_PROMPT = "金色的枫叶在微风中飘落，阳光穿过树梢，电影感";
const SIZES = new Set(["1280x720", "720x1280"]);
const SUCCESS = new Set(["completed", "succeeded", "success", "done"]);
const FAILURE = new Set(["failed", "error", "expired", "cancelled", "canceled", "rejected"]);
const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };

type Payload = Record<string, unknown>;
export type CreateAction = "basic" | "i2v" | "custom";

export interface RequestOptions {
  prompt?: string;
  seconds?: string;
  size?: string;
  image?: string;
  resolution?: string;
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

/** 文档的计费档位：请求秒数向上取档后的实际时长。 */
export function billedSeconds(seconds: number): number {
  return [5, 6, 8, 10, 15, 20, 25, 30].find((tier) => seconds <= tier)!;
}

/** 首帧图：HTTP(S) URL / 图片 data URL 原样发送；本地 PNG/JPG/WebP 转 data URL（文档支持，无需上传 COS）。 */
export function resolveImage(value: string): string {
  const input = nonempty(value, "--image");
  if (/^data:image\/(png|jpeg|webp);base64,\S+$/i.test(input)) return input;
  if (/^https?:\/\//i.test(input)) return input;
  if (/^data:/i.test(input)) throw new Error("--image data URL 仅支持 PNG/JPEG/WebP 的 base64 编码");
  const mime = IMAGE_TYPES[extname(input).toLowerCase()];
  if (!mime) throw new Error(`--image 需要 HTTP(S) URL、图片 data URL 或本地 PNG/JPG/JPEG/WebP 文件: ${input}`);
  const path = resolve(input);
  if (!existsSync(path)) throw new Error(`--image 本地文件不存在: ${input}`);
  const bytes = readFileSync(path);
  if (!bytes.length) throw new Error(`--image 不能为空文件: ${input}`);
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

export function buildRequest(action: CreateAction, options: RequestOptions = {}): Payload {
  const prompt = nonempty(options.prompt ?? DEFAULT_PROMPT, "--prompt");
  // 文档按「字」限制，用码点计数，避免中文/emoji 被 UTF-16 长度误判。
  if ([...prompt].length > 4000) throw new Error("--prompt 最多 4000 字");
  const seconds = Number(options.seconds ?? "5");
  if (!Number.isInteger(seconds) || seconds < 4 || seconds > 30) throw new Error("--seconds 必须是 4～30 的整数");
  const size = options.size ?? "1280x720";
  if (!SIZES.has(size)) throw new Error("--size 仅支持 1280x720（横屏）或 720x1280（竖屏）");
  if (action === "i2v" && options.image === undefined) throw new Error("i2v 需要 --image 指定首帧图");
  if (action === "basic" && options.image !== undefined) throw new Error("basic 为文生视频，不接受 --image；请用 i2v 或 custom");

  // 文档示例 seconds 为字符串，按示例发送。
  const body: Payload = { model: MODEL, prompt, seconds: String(seconds), size };
  if (options.image !== undefined) body.input_reference = resolveImage(options.image);
  if (options.resolution !== undefined) {
    if (options.resolution.toLowerCase() !== "720p") throw new Error("--resolution 只能为 720p");
    body.resolution = "720p";
  }
  return body;
}

function asObject(value: unknown): Payload {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Payload : {};
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string" && value.trim().length > 0)?.trim();
}

export function inspectTask(payload: Payload): { taskId?: string; status?: string; videoUrl?: string; progress?: number } {
  // 只看任务层与明确的输出字段，不把 input_reference 误认为结果。
  const layers = [payload, asObject(payload.data)];
  const progress = layers.map((item) => item.progress).find((value) => typeof value === "number") as number | undefined;
  return {
    taskId: firstString(...layers.flatMap((item) => [item.id, item.task_id])),
    status: firstString(...layers.map((item) => item.status))?.toLowerCase(),
    videoUrl: firstString(...layers.flatMap((item) => [item.video_url, asObject(item.video).url, item.url])),
    progress,
  };
}

function errorMessage(payload: Payload): string | undefined {
  for (const item of [payload, asObject(payload.data)]) {
    if (item.error) return firstString(asObject(item.error).message, item.error) ?? JSON.stringify(item.error);
  }
  return undefined;
}

export async function requestJson(method: "GET" | "POST", path: string, body: unknown | undefined, config: Config): Promise<Payload> {
  const url = `${config.apiBase.replace(/\/+$/, "")}${path}`;
  console.log(`[${method}] ${url}`);
  // 超时覆盖响应体读取；POST 失败不自动重发，避免重复预扣费，已拿到 ID 时用 query 继续。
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
  // 带 status 的任务响应（如 status=failed + error）交给 isComplete 统一给出错误码提示。
  const error = errorMessage(payload);
  if (error && !inspectTask(payload).status) throw new Error(`API 错误: ${error}`);
  return payload;
}

export function queryPath(taskId: string): string {
  return `/v1/videos/${encodeURIComponent(nonempty(taskId, "task_id"))}`;
}

// 查询文档的失败错误码（error 字符串形如「[错误码] 说明」），失败任务已自动退款。
const FAILURE_HINTS: Record<string, string> = {
  video_generation_failed: "模型未出片（内容不合规或上游临时出错），改写 prompt 或稍后重试",
  video_rejected: "出片不合格已作废（如横竖不对、比请求的短），直接重试",
};

export function isComplete(payload: Payload, taskId: string): boolean {
  const { status } = inspectTask(payload);
  const error = errorMessage(payload);
  if ((status && FAILURE.has(status)) || (error && !(status && SUCCESS.has(status)))) {
    const code = error?.match(/^\[([\w.-]+)\]/)?.[1];
    const hint = code && FAILURE_HINTS[code] ? `；建议：${FAILURE_HINTS[code]}` : "";
    throw new Error(`任务 ${taskId} 失败（${status ?? "error"}，已自动退款）: ${error ?? firstString(payload.message) ?? JSON.stringify(payload)}${hint}`);
  }
  if (status && SUCCESS.has(status)) return true;
  if (!status) throw new Error(`任务 ${taskId} 响应缺少任务状态`);
  // queued / in_progress 等均视为进行中。
  return false;
}

export async function pollTask(
  taskId: string, config: Config, interval = 15000, maxAttempts = 60,
  onResponse?: (payload: Payload) => void,
): Promise<Payload> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) await sleep(interval);
    const payload = await requestJson("GET", queryPath(taskId), undefined, config);
    onResponse?.(payload);
    const { status, progress } = inspectTask(payload);
    console.log(`[轮询] ${attempt}/${maxAttempts} task=${taskId} status=${status ?? "无状态字段"}${progress !== undefined ? ` progress=${progress}%` : ""}`);
    if (isComplete(payload, taskId)) return payload;
  }
  throw new Error(`轮询达到上限 ${maxAttempts} 次，任务 ID: ${taskId}；可用 npm run openlux:muse:query -- ${JSON.stringify(taskId)} --poll 继续`);
}

/** 下载：响应里有视频 URL 就直接拉取；否则走文档的「下载视频」接口 GET /v1/videos/{id}/content（需鉴权）。 */
export async function downloadVideo(payload: Payload, taskId: string, file: string, config: Config): Promise<number> {
  const direct = inspectTask(payload).videoUrl;
  const url = direct ?? `${config.apiBase.replace(/\/+$/, "")}${queryPath(taskId)}/content`;
  console.log(`[下载] ${url}`);
  const response = await fetch(url, {
    headers: direct ? {} : { Authorization: `Bearer ${config.apiKey}` },
    signal: AbortSignal.timeout(config.timeout),
  });
  if (!response.ok) throw new Error(`视频下载失败 HTTP ${response.status}: ${await response.text()}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length) throw new Error("视频下载返回空文件");
  writeFileSync(file, bytes);
  console.log(`[视频已保存] ${file} (${bytes.length} bytes)`);
  return bytes.length;
}

function usage() {
  console.log(`OpenLux muse-video 视频测试（2026-11-23 Claude）
用法：npm run openlux:muse:<basic|i2v|custom|query> -- [选项]
  basic                  文生视频，自动轮询并下载
  i2v                    图生视频（首帧），需 --image，自动轮询并下载
  custom                 自定义参数，默认只提交；加 --poll 轮询
  query <task_id>        单次查询；加 --poll 持续轮询，完成后下载
选项：
  --prompt <text>        画面描述，中英文均可，最多 4000 字
  --seconds <4-30>       默认 5；按请求秒数计费，实际时长向上取档（4/5→5，7/8→8，11-15→15 ...）
  --size <WxH>           1280x720（默认，横屏）或 720x1280（竖屏）
  --image <url|path>     首帧图：HTTP(S) URL、图片 data URL 或本地 PNG/JPG/WebP（自动转 data URL）
  --resolution 720p      可不传；仅显式传入时发送
  --poll                 提交/查询后轮询到完成
  --interval <ms>        轮询间隔，默认 15000（文档建议 10–20 秒）
  --max-retries <n>      最大查询次数，默认 60
  --timeout <ms>         单次请求及下载超时，默认 120000
  --no-download          成功后不下载视频
  --output <dir>         保存目录，默认项目 output/
  --dry-run              打印 URL 和请求体，不联网、不要求密钥
环境变量：OPENLUX_API_KEY、OPENLUX_MUSE_API_BASE、OPENLUX_TIMEOUT_MS（支持项目 .env）`);
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    prompt: { type: "string" }, seconds: { type: "string" }, size: { type: "string" },
    image: { type: "string" }, resolution: { type: "string" },
    poll: { type: "boolean" }, "no-download": { type: "boolean" }, "dry-run": { type: "boolean" },
    interval: { type: "string", default: "15000" }, "max-retries": { type: "string", default: "60" },
    timeout: { type: "string" }, output: { type: "string" }, help: { type: "boolean", short: "h" },
  } });
  const action = positionals[0];
  if (values.help || !action || action === "help") { usage(); return; }
  if (!["basic", "i2v", "custom", "query"].includes(action)) throw new Error(`未知命令: ${action}`);
  const isQuery = action === "query";
  if (positionals.length !== (isQuery ? 2 : 1)) throw new Error(isQuery ? "query 需要且仅接受一个 task_id" : "命令不接受额外位置参数，请使用 --prompt 等选项");
  if (isQuery && [values.prompt, values.seconds, values.size, values.image, values.resolution].some((v) => v !== undefined)) {
    throw new Error("query 不接受生成参数");
  }
  const taskId = isQuery ? nonempty(positionals[1], "task_id") : undefined;
  const body = isQuery ? undefined : buildRequest(action as CreateAction, {
    prompt: values.prompt, seconds: values.seconds, size: values.size, image: values.image, resolution: values.resolution,
  });
  const interval = positiveInteger(values.interval, "--interval");
  const attempts = positiveInteger(values["max-retries"], "--max-retries");
  const envPath = resolve(import.meta.dirname, "../.env");
  if (existsSync(envPath)) loadEnvFile(envPath);
  const apiBase = (process.env.OPENLUX_MUSE_API_BASE ?? API_BASE).replace(/\/+$/, "");
  const timeout = positiveInteger(values.timeout ?? process.env.OPENLUX_TIMEOUT_MS ?? "120000", "--timeout");
  const path = isQuery ? queryPath(taskId!) : "/v1/videos";

  if (values["dry-run"]) {
    // 本地图片可能很大，预览省略 data URL 内容。
    const preview = JSON.stringify(body, (_key, value: unknown) => typeof value === "string" && value.startsWith("data:") ? `[图片 data URL，${value.length} 字符]` : value, 2);
    const seconds = body ? Number(body.seconds) : undefined;
    console.log(`[dry-run] ${isQuery ? "GET" : "POST"} ${apiBase}${path}\n${preview ?? "（无请求体）"}`);
    if (seconds) console.log(`[计费] 按 ${seconds} 秒计费，实际时长约 ${billedSeconds(seconds)} 秒`);
    return;
  }
  const apiKey = process.env.OPENLUX_API_KEY;
  if (!apiKey?.trim() || apiKey === "your_api_key_here") throw new Error("请在 .env 设置 OPENLUX_API_KEY");
  const config = { apiBase, apiKey, timeout };
  const output = resolve(values.output ?? resolve(import.meta.dirname, "../output"));
  mkdirSync(output, { recursive: true });
  const prefix = resolve(output, `openlux_muse_${Date.now()}_${randomUUID()}`);
  const save = (suffix: string, payload: Payload) => {
    writeFileSync(`${prefix}_${suffix}.json`, JSON.stringify(payload, null, 2) + "\n");
    console.log(`[响应已保存] ${prefix}_${suffix}.json`);
  };

  if (isQuery) {
    const result = values.poll
      ? await pollTask(taskId!, config, interval, attempts, (payload) => save("query", payload))
      : await requestJson("GET", path, undefined, config);
    if (!values.poll) save("query", result);
    if (isComplete(result, taskId!) && !values["no-download"]) await downloadVideo(result, taskId!, `${prefix}.mp4`, config);
    return;
  }

  const started = Date.now();
  let result = await requestJson("POST", path, body, config);
  save("create", result);
  const createdId = inspectTask(result).taskId;
  if (!createdId) throw new Error("创建响应缺少任务 ID，请检查已保存的原始响应");
  console.log(`[任务 ID] ${createdId}\n继续查询: npm run openlux:muse:query -- ${JSON.stringify(createdId)} --poll`);
  const completed = inspectTask(result).status ? isComplete(result, createdId) : false;
  if (!completed && (action !== "custom" || values.poll)) {
    result = await pollTask(createdId, config, interval, attempts, (payload) => save("query", payload));
  } else if (!completed) {
    return;
  }
  console.log(`[完成] 耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
  if (!values["no-download"]) await downloadVideo(result, createdId, `${prefix}.mp4`, config);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(`[错误] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
