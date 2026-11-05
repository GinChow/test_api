import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { loadEnvFile } from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

// 2026-10-28 Codex：录音文件识别标准版，接口来源见 docs/huoshan-asr.md。
const API_BASE = "https://openspeech.bytedance.com/api/v3/auc/bigmodel";
const FORMATS = ["wav", "mp3", "ogg", "spx", "amr", "aac", "m4a"];
const PENDING = new Set(["20000001", "20000002"]);
const DEMO_URL = "https://lf3-static.bytednsdoc.com/obj/eden-cn/lm_hz_ihsph/ljhwZthlaukjlkulzlp/console/bigtts/zh_female_cancan_mars_bigtts.mp3";

interface Config {
  apiKey: string;
  resourceId: string;
  timeout: number;
}

interface ApiResult {
  code: string;
  message: string;
  logId: string;
  body: Record<string, unknown>;
}

function positiveInteger(value: string, name: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0 || number > 2147483647) {
    throw new Error(`${name} 必须是 1～2147483647 的整数`);
  }
  return number;
}

export function buildRequest(url: string, format?: string, language?: string, speaker = false) {
  const parsed = new URL(url);
  if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("音频必须是 HTTP(S) URL");
  const audioFormat = format ?? extname(parsed.pathname).slice(1).toLowerCase();
  if (!FORMATS.includes(audioFormat)) throw new Error(`请用 --format 指定音频格式：${FORMATS.join("/")}`);
  return {
    audio: { url, format: audioFormat, ...(language ? { language } : {}) },
    request: {
      model_name: "bigmodel",
      enable_itn: true,
      enable_punc: true,
      show_utterances: true,
      enable_speaker_info: speaker,
    },
  };
}

export async function requestApi(
  action: "submit" | "query", taskId: string, body: unknown, config: Config,
): Promise<ApiResult> {
  const response = await fetch(`${API_BASE}/${action}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Api-Key": config.apiKey,
      "X-Api-Resource-Id": config.resourceId,
      "X-Api-Request-Id": taskId,
      ...(action === "submit" ? { "X-Api-Sequence": "-1" } : {}),
    },
    body: JSON.stringify(body),
    // 超时覆盖响应体读取；提交失败不自动重发，避免重复创建任务。
    signal: AbortSignal.timeout(config.timeout),
  });
  const raw = await response.text();
  const code = response.headers.get("X-Api-Status-Code") ?? "";
  const message = response.headers.get("X-Api-Message") ?? "";
  const logId = response.headers.get("X-Tt-Logid") ?? "";
  console.log(`[${action}] HTTP ${response.status} code=${code} message=${message} logid=${logId}`);
  if (code === "45000010") {
    throw new Error(`语音服务拒绝当前 API Key（HTTP ${response.status}, code=${code}）。请从豆包语音控制台获取有效 Key 并设置 HUOSHAN_ASR_API_KEY；ARK_API_KEY 中的值不一定可用于语音服务。logid=${logId}`);
  }
  if (code === "45000006") {
    throw new Error(`音频下载失败（code=${code}）：请检查 URL 是否可访问、签名是否过期，以及 COS 凭证是否有读取对象权限。logid=${logId}`);
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${raw}; logid=${logId}`);
  if (code !== "20000000" && !(action === "query" && PENDING.has(code))) {
    throw new Error(`ASR 失败 code=${code || "缺少状态头"}: ${message}; logid=${logId}; ${raw}`);
  }
  let parsed: unknown = {};
  if (raw.trim()) {
    try { parsed = JSON.parse(raw); }
    catch { throw new Error(`响应不是有效 JSON: ${raw}; logid=${logId}`); }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("响应必须是 JSON 对象");
  return { code, message, logId, body: parsed as Record<string, unknown> };
}

export async function pollTask(taskId: string, config: Config, interval: number, maxWait: number) {
  const deadline = Date.now() + maxWait;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const response = await requestApi("query", taskId, {}, {
      ...config, timeout: Math.max(1, Math.min(config.timeout, remaining)),
    });
    if (response.code === "20000000") return response;
    await sleep(Math.max(0, Math.min(interval, deadline - Date.now())));
  }
  throw new Error(`轮询超时，任务未取消，可继续查询 task_id=${taskId}`);
}

function saveResult(taskId: string, result: ApiResult, output: string) {
  const bodyResult = result.body.result;
  const items = Array.isArray(bodyResult) ? bodyResult : [bodyResult];
  const texts = items.flatMap((item) => {
    if (item && typeof item === "object" && typeof item.text === "string") return [item.text];
    return [];
  });
  if (texts.length === 0) throw new Error("成功响应缺少 result.text，请检查接口响应");
  mkdirSync(output, { recursive: true });
  const prefix = resolve(output, `huoshan_asr_${Date.now()}_${randomUUID()}`);
  writeFileSync(`${prefix}.json`, JSON.stringify({ task_id: taskId, ...result }, null, 2) + "\n");
  writeFileSync(`${prefix}.txt`, texts.join("\n") + "\n");
  console.log(`[识别文本]\n${texts.join("\n")}\n[保存] ${prefix}.json / .txt`);
}

export async function main(args = process.argv.slice(2)) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    help: { type: "boolean", short: "h" },
    format: { type: "string" }, language: { type: "string" },
    speaker: { type: "boolean", default: false }, wait: { type: "boolean", default: false },
    "resource-id": { type: "string" }, interval: { type: "string", default: "5000" },
    "max-wait": { type: "string", default: "10800000" },
    timeout: { type: "string", default: "30000" }, output: { type: "string" },
  } });
  if (values.help) {
    console.log(`用法：
  npm run huoshan:asr:basic -- [音频URL] [选项]   提交并轮询，省略 URL 使用官方样例
  npm run huoshan:asr:file -- <本地文件> [选项]  上传 COS 后提交并轮询
  npm run huoshan:asr:submit -- <音频URL> [选项]  仅提交，打印任务 ID
  npm run huoshan:asr:query -- <任务ID> [--wait]  单次查询或持续轮询
选项：
  --format <格式>       URL 无后缀时必填，支持 ${FORMATS.join("/")}
  --language <语种>     例如 zh-CN、en-US；默认不指定
  --speaker            启用说话人分离（不指定语种或 zh-CN 时有效）
  --resource-id <资源>  默认 volc.seedasr.auc，可选 volc.bigasr.auc
  --interval <毫秒>     默认 5000
  --max-wait <毫秒>     默认 10800000（3 小时）
  --timeout <毫秒>      单次 HTTP 超时，默认 30000
  --output <目录>       默认项目 output/
环境变量：HUOSHAN_ASR_API_KEY（优先）、OPENSPEECH_API_KEY 或 ARK_API_KEY、HUOSHAN_ASR_RESOURCE_ID
本地文件另需 COS_SECRET_ID、COS_SECRET_KEY，可设置 COS_BUCKET、COS_REGION；自动生成签名下载 URL，支持私有桶。`);
    return;
  }
  const [mode = "basic", input] = positionals;
  if (!["basic", "file", "submit", "query"].includes(mode) || positionals.length > 2) throw new Error("参数错误，请使用 --help");
  if (mode !== "basic" && !input?.trim()) throw new Error(`${mode} 需要${mode === "query" ? "任务 ID" : mode === "file" ? "本地文件路径" : "音频 URL"}`);
  const timeout = positiveInteger(values.timeout!, "timeout");
  const interval = positiveInteger(values.interval!, "interval");
  const maxWait = positiveInteger(values["max-wait"]!, "max-wait");
  // 本地输入先验证，防止参数错误时仍执行上传。
  const localPath = mode === "file" ? resolve(input!) : undefined;
  if (localPath) {
    const file = statSync(localPath);
    if (!file.isFile()) throw new Error("本地路径必须是文件");
    if (file.size === 0 || file.size > 512 * 1024 * 1024) throw new Error("音频文件不能为空且不能超过 512 MB");
  }
  const format = values.format ?? (localPath ? extname(localPath).slice(1).toLowerCase() : undefined);
  const body = mode === "query" ? undefined : buildRequest(
    localPath ? "https://local-audio.invalid/" : input ?? DEMO_URL, format, values.language, values.speaker,
  );
  if (values.speaker && values.language && values.language !== "zh-CN") throw new Error("说话人分离仅支持不指定语种或 zh-CN");
  const apiKey = process.env.HUOSHAN_ASR_API_KEY || process.env.OPENSPEECH_API_KEY || process.env.ARK_API_KEY;
  if (!apiKey) throw new Error("请在 .env 设置 ARK_API_KEY（或 HUOSHAN_ASR_API_KEY、OPENSPEECH_API_KEY）");
  const resourceId = values["resource-id"] ?? process.env.HUOSHAN_ASR_RESOURCE_ID ?? "volc.seedasr.auc";
  if (!["volc.seedasr.auc", "volc.bigasr.auc"].includes(resourceId)) throw new Error("不支持的 resource-id");
  const config = { apiKey, resourceId, timeout };
  if (localPath) {
    const { uploadFile } = await import("./cos-upload.ts");
    // 至少覆盖三小时处理窗口，并在本地轮询等待上限之外预留一小时。
    const expires = Math.max(14400, Math.ceil(maxWait / 1000) + 3600);
    body!.audio.url = await uploadFile(localPath, `asr/${randomUUID()}.${body!.audio.format}`, expires);
  }
  let taskId = input!;
  if (mode !== "query") {
    taskId = randomUUID();
    console.log(`[提交请求ID] ${taskId}`);
    const submitted = await requestApi("submit", taskId, body, config);
    // 新版返回 task_id；仅返回状态头的接口沿用提交请求 ID。
    if (typeof submitted.body.task_id === "string" && submitted.body.task_id) taskId = submitted.body.task_id;
    console.log(`[任务ID] ${taskId}\n继续查询：npm run huoshan:asr:query -- ${taskId} --resource-id ${resourceId} --wait`);
    if (mode === "submit" && !values.wait) return;
  }
  const result = mode === "query" && !values.wait
    ? await requestApi("query", taskId, {}, config)
    : await pollTask(taskId, config, interval, maxWait);
  if (PENDING.has(result.code)) {
    console.log(`[等待] task_id=${taskId}，可添加 --wait 持续查询`);
    return;
  }
  saveResult(taskId, result, resolve(values.output ?? resolve(import.meta.dirname, "../output")));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const envPath = resolve(import.meta.dirname, "../.env");
  if (existsSync(envPath)) loadEnvFile(envPath);
  main().catch((error: unknown) => {
    console.error("执行出错:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
