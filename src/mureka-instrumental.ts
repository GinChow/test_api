import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { loadEnvFile } from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

// 2026-11-30 Claude：Mureka 生成配乐（纯音乐）异步接口测试脚本。
// 来源：https://platform.mureka.ai/docs/api/operations/post-v1-instrumental-generate.html
//   POST /v1/instrumental/generate        → InstrumentalTask { id, status, ... }
//   GET  /v1/instrumental/query/{task_id} → InstrumentalTask { status, choices[].url/flac_url/wav_url }
// 字段约束取自文档站内嵌的 OpenAPI（InstrumentalGenerateReq / InstrumentalTask）。
const API_BASE = "https://api.mureka.ai";
const CREATE_PATH = "/v1/instrumental/generate";
const MODELS = new Set(["auto", "mureka-7.6", "mureka-8", "mureka-9", "mureka-9.5"]);
const DEFAULT_MODEL = "auto";
const DEFAULT_PROMPT = "Warm, gentle piano instrumental for a travel video";
const PROMPT_MAX = 1024;
const N_MAX = 3;
// duration 仅 mureka-9.5 支持，取值 120～300 秒。
const DURATION_MIN = 120;
const DURATION_MAX = 300;
const DURATION_MODEL = "mureka-9.5";
const SUCCESS = new Set(["succeeded"]);
const FAILURE = new Set(["failed", "timeouted", "cancelled"]);
const FORMATS = { mp3: "url", flac: "flac_url", wav: "wav_url" } as const;

type Payload = Record<string, unknown>;
export type CreateAction = "basic" | "custom";
export type AudioFormat = keyof typeof FORMATS;

export interface RequestOptions {
  model?: string;
  prompt?: string;
  n?: string;
  duration?: string;
  instrumentalId?: string;
  stream?: boolean;
}

export interface Config {
  apiBase: string;
  apiKey: string;
  timeout: number;
}

export interface Choice {
  index?: number;
  id?: string;
  url?: string;
  flac_url?: string;
  wav_url?: string;
  stream_url?: string;
  duration?: number;
}

function positiveInteger(value: string, name: string, min = 1, max = 2147483647): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) throw new Error(`${name} 必须是 ${min}～${max} 的整数`);
  return number;
}

function nonempty(value: string, name: string): string {
  if (!value.trim()) throw new Error(`${name} 不能为空`);
  return value.trim();
}

/** 按文档约束构造请求体；basic 补默认提示词并只生成 1 首以节省额度，custom 不补默认值。 */
export function buildRequest(action: CreateAction, options: RequestOptions = {}): Payload {
  const model = nonempty(options.model ?? DEFAULT_MODEL, "--model");
  if (!MODELS.has(model)) throw new Error(`--model 仅支持 ${[...MODELS].join(" / ")}`);
  const prompt = options.prompt ?? (action === "basic" && options.instrumentalId === undefined ? DEFAULT_PROMPT : undefined);
  const body: Payload = { model };

  if (options.instrumentalId !== undefined) {
    // 文档：instrumental_id 只能单独使用，不能与 prompt / duration 组合。
    if (prompt !== undefined || options.duration !== undefined) throw new Error("--instrumental-id 不能与 --prompt / --duration 同时使用");
    body.instrumental_id = nonempty(options.instrumentalId, "--instrumental-id");
  } else if (prompt !== undefined) {
    const text = nonempty(prompt, "--prompt");
    if ([...text].length > PROMPT_MAX) throw new Error(`--prompt 最多 ${PROMPT_MAX} 个字符`);
    body.prompt = text;
  } else {
    throw new Error("custom 需要 --prompt 或 --instrumental-id");
  }

  if (options.duration !== undefined) {
    // auto 实际可能解析为 mureka-9.5，交给服务端判断（不符时 400 且不扣费）；显式指定其他模型则本地拒绝。
    if (model !== DURATION_MODEL && model !== "auto") throw new Error(`--duration 仅 ${DURATION_MODEL} 支持`);
    body.duration = positiveInteger(options.duration, "--duration", DURATION_MIN, DURATION_MAX);
  }
  const n = options.n ?? (action === "basic" ? "1" : undefined);
  if (n !== undefined) body.n = positiveInteger(n, "--n", 1, N_MAX);
  if (options.stream) body.stream = true;
  return body;
}

function asObject(value: unknown): Payload {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Payload : {};
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string" && value.trim().length > 0)?.trim();
}

/** 解析 InstrumentalTask：任务 ID 与状态在顶层，结果在 choices[]。 */
export function inspectTask(payload: Payload): { taskId?: string; status?: string; choices: Choice[] } {
  const choices = Array.isArray(payload.choices) ? payload.choices.map((item) => asObject(item) as Choice) : [];
  const id = payload.id;
  return {
    taskId: typeof id === "number" ? String(id) : firstString(id),
    status: firstString(payload.status)?.toLowerCase(),
    choices,
  };
}

/** 兼容 {error:{message}} 与 {error:"..."} 两种错误体。 */
function errorMessage(payload: Payload): string | undefined {
  if (payload.error === undefined || payload.error === null) return undefined;
  return firstString(asObject(payload.error).message, payload.error) ?? JSON.stringify(payload.error);
}

export async function requestJson(method: "GET" | "POST", path: string, body: unknown | undefined, config: Config): Promise<Payload> {
  const url = `${config.apiBase.replace(/\/+$/, "")}${path}`;
  console.log(`[${method}] ${url}`);
  const headers: Record<string, string> = { Authorization: `Bearer ${config.apiKey}`, Accept: "application/json" };
  if (method === "POST") headers["Content-Type"] = "application/json";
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
  return `/v1/instrumental/query/${encodeURIComponent(nonempty(taskId, "task_id"))}`;
}

export function isComplete(payload: Payload, taskId: string): boolean {
  const { status, choices } = inspectTask(payload);
  if (!status) throw new Error(`任务 ${taskId} 响应缺少 status`);
  if (FAILURE.has(status)) {
    throw new Error(`任务 ${taskId} 失败（${status}）: ${firstString(payload.failed_reason) ?? JSON.stringify(payload)}`);
  }
  if (SUCCESS.has(status)) {
    if (!choices.some((choice) => firstString(choice.url, choice.flac_url, choice.wav_url))) {
      throw new Error(`任务 ${taskId} 状态为 ${status}，但 choices 中没有音频 URL，请检查原始响应`);
    }
    return true;
  }
  // streaming 阶段可播放 stream_url，打印出来便于边生成边试听。
  if (status === "streaming") {
    for (const choice of choices) if (choice.stream_url) console.log(`[流式试听] #${choice.index ?? "?"} ${choice.stream_url}`);
  }
  return false;
}

export async function pollTask(
  taskId: string, config: Config, interval = 5000, maxAttempts = 120,
  onResponse?: (payload: Payload) => void,
): Promise<Payload> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) await sleep(interval);
    const payload = await requestJson("GET", queryPath(taskId), undefined, config);
    onResponse?.(payload);
    console.log(`[轮询] ${attempt}/${maxAttempts} task=${taskId} status=${inspectTask(payload).status ?? "无状态字段"}`);
    if (isComplete(payload, taskId)) return payload;
  }
  throw new Error(`轮询达到上限 ${maxAttempts} 次，任务 ID: ${taskId}；可用 npm run mureka:instrumental:query -- ${JSON.stringify(taskId)} --poll 继续`);
}

/** 下载每个 choice 指定格式的音频；指定格式缺失时回退到 mp3 url。 */
export async function downloadAudios(payload: Payload, prefix: string, format: AudioFormat, timeout: number): Promise<string[]> {
  const saved: string[] = [];
  for (const [position, choice] of inspectTask(payload).choices.entries()) {
    const url = firstString(choice[FORMATS[format]], choice.url);
    if (!url) continue;
    const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
    if (!response.ok) throw new Error(`音频下载失败 HTTP ${response.status}: ${url}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length) throw new Error(`音频下载返回空文件: ${url}`);
    const ext = extname(new URL(url).pathname).toLowerCase() || `.${format}`;
    const file = `${prefix}_${choice.index ?? position}${ext}`;
    writeFileSync(file, bytes);
    const seconds = typeof choice.duration === "number" ? `，时长 ${(choice.duration / 1000).toFixed(1)}s` : "";
    console.log(`[音频已保存] ${file} (${bytes.length} bytes${seconds})`);
    saved.push(file);
  }
  return saved;
}

function usage() {
  console.log(`Mureka 生成配乐测试（2026-11-30 Claude）
用法：npm run mureka:instrumental:<basic|custom|query> -- [选项]
  basic                    默认提示词 + model=auto + n=1，自动轮询并下载
  custom                   自定义参数，需 --prompt 或 --instrumental-id；默认只提交，加 --poll 轮询
  query <task_id>          单次查询；加 --poll 持续轮询
选项：
  --model <id>             auto / mureka-7.6 / mureka-8 / mureka-9 / mureka-9.5，默认 auto
  --prompt <text>          风格描述，最多 ${PROMPT_MAX} 字符
  --n <1-3>                生成数量（按数量计费），basic 默认 1，custom 不传则服务端默认 2
  --duration <秒>          目标时长 ${DURATION_MIN}～${DURATION_MAX}，仅 ${DURATION_MODEL}
  --instrumental-id <id>   参考音乐 ID（files/upload 上传，purpose=instrumental），不能与 prompt/duration 同用
  --stream                 开启 streaming 阶段，轮询时打印 stream_url
  --format <mp3|flac|wav>  下载格式，默认 mp3
  --poll                   提交/查询后轮询到完成
  --interval <ms>          轮询间隔，默认 5000
  --max-retries <n>        最大查询次数，默认 120
  --timeout <ms>           单次请求及下载超时，默认 120000
  --no-download            成功后不下载音频
  --output <dir>           保存目录，默认项目 output/
  --dry-run                打印 URL 和请求体，不联网、不要求密钥
环境变量：MUREKA_API_KEY、MUREKA_API_BASE、MUREKA_TIMEOUT_MS`);
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    model: { type: "string" }, prompt: { type: "string" }, n: { type: "string" }, duration: { type: "string" },
    "instrumental-id": { type: "string" }, stream: { type: "boolean" }, format: { type: "string", default: "mp3" },
    poll: { type: "boolean" }, "no-download": { type: "boolean" }, "dry-run": { type: "boolean" },
    interval: { type: "string", default: "5000" }, "max-retries": { type: "string", default: "120" },
    timeout: { type: "string" }, output: { type: "string" }, help: { type: "boolean", short: "h" },
  } });
  const action = positionals[0];
  if (values.help || !action || action === "help") { usage(); return; }
  if (!["basic", "custom", "query"].includes(action)) throw new Error(`未知命令: ${action}`);
  const isQuery = action === "query";
  if (positionals.length !== (isQuery ? 2 : 1)) throw new Error(isQuery ? "query 需要且仅接受一个 task_id" : "命令不接受额外位置参数，请使用 --prompt 等选项");

  const options: RequestOptions = {
    model: values.model, prompt: values.prompt, n: values.n, duration: values.duration,
    instrumentalId: values["instrumental-id"], stream: values.stream,
  };
  if (isQuery && Object.values(options).some((v) => v !== undefined)) throw new Error("query 不接受生成参数");
  if (!(values.format in FORMATS)) throw new Error("--format 仅支持 mp3 / flac / wav");
  const format = values.format as AudioFormat;
  const taskId = isQuery ? nonempty(positionals[1], "task_id") : undefined;
  // 先在本地完成全部参数校验，避免无效请求消耗额度。
  const body = isQuery ? undefined : buildRequest(action as CreateAction, options);
  const interval = positiveInteger(values.interval, "--interval");
  const attempts = positiveInteger(values["max-retries"], "--max-retries");
  const envPath = resolve(import.meta.dirname, "../.env");
  if (existsSync(envPath)) loadEnvFile(envPath);
  const apiBase = (process.env.MUREKA_API_BASE ?? API_BASE).replace(/\/+$/, "");
  const timeout = positiveInteger(values.timeout ?? process.env.MUREKA_TIMEOUT_MS ?? "120000", "--timeout");
  const path = isQuery ? queryPath(taskId!) : CREATE_PATH;

  if (values["dry-run"]) {
    console.log(`[dry-run] ${isQuery ? "GET" : "POST"} ${apiBase}${path}\n${JSON.stringify(body, null, 2) ?? "（无请求体）"}`);
    return;
  }
  const apiKey = process.env.MUREKA_API_KEY;
  if (!apiKey?.trim() || apiKey === "your_api_key_here") throw new Error("请在 .env 设置 MUREKA_API_KEY");
  const config = { apiBase, apiKey, timeout };
  const output = resolve(values.output ?? resolve(import.meta.dirname, "../output"));
  mkdirSync(output, { recursive: true });
  const prefix = resolve(output, `mureka_instrumental_${Date.now()}_${randomUUID()}`);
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
    if (isComplete(result, taskId!) && !values["no-download"]) await downloadAudios(result, prefix, format, timeout);
    return;
  }

  const started = Date.now();
  result = await requestJson("POST", path, body, config);
  save("create", result);
  const createdId = inspectTask(result).taskId;
  if (!createdId) throw new Error("创建响应缺少 id，请检查已保存的原始响应");
  console.log(`[任务 ID] ${createdId}\n继续查询: npm run mureka:instrumental:query -- ${JSON.stringify(createdId)} --poll`);
  if (action === "custom" && !values.poll) return;
  if (!isComplete(result, createdId)) {
    result = await pollTask(createdId, config, interval, attempts, (payload) => save("query", payload));
  }
  const urls = inspectTask(result).choices.map((choice) => choice.url).filter(Boolean).join("\n  ");
  console.log(`[完成] 耗时 ${((Date.now() - started) / 1000).toFixed(1)}s，音频:\n  ${urls}`);
  if (!values["no-download"]) await downloadAudios(result, prefix, format, timeout);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(`[错误] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
