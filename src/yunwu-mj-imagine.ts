import { readFileSync, existsSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";

function loadEnv() {
  try {
    const envPath = resolve(import.meta.dirname ?? ".", "../.env");
    const content = readFileSync(envPath, "utf-8");
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const idx = trimmed.indexOf("=");
      if (idx === -1) continue;
      const key = trimmed.slice(0, idx).trim();
      const value = trimmed.slice(idx + 1).trim();
      if (!process.env[key]) process.env[key] = value;
    }
  } catch {
    // .env 文件不存在时忽略，方便直接使用 shell 环境变量运行。
  }
}
loadEnv();

type BotType = "MID_JOURNEY" | "NIJI_JOURNEY";

interface MjImagineRequest {
  botType: BotType;
  prompt: string;
  base64Array: string[];
  notifyHook: string;
  state: string;
}

interface MjImagineResponse {
  code?: number;
  description?: string;
  result?: string;
  properties?: {
    discordChannelId?: string;
    discordInstanceId?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface ParsedImagineArgs {
  request: MjImagineRequest;
  wait: boolean;
  pollIntervalMs: number;
  pollMaxRetries: number;
}

const API_URL = "https://yunwu.ai/mj/submit/imagine";
const TASK_API_BASE = "https://yunwu.ai/mj/task";
const API_KEY = process.env.YUNWU_API_KEY ?? process.env.KLING_API_KEY;
const REQUEST_TIMEOUT_MS = Number(process.env.YUNWU_TIMEOUT_MS ?? "120000");
const POLL_INTERVAL_MS = Number(process.env.YUNWU_MJ_POLL_INTERVAL_MS ?? "10000");
const POLL_MAX_RETRIES = Number(process.env.YUNWU_MJ_POLL_MAX_RETRIES ?? "60");
const IMAGE_MAX_BYTES = Number(process.env.YUNWU_MJ_IMAGE_MAX_BYTES ?? String(10 * 1024 * 1024));
const ALLOWED_BOT_TYPES: BotType[] = ["MID_JOURNEY", "NIJI_JOURNEY"];

if (!API_KEY || API_KEY === "your_api_key_here") {
  console.error("请在 .env 文件中设置 YUNWU_API_KEY 或 KLING_API_KEY");
  process.exit(1);
}

function validateRequest(params: MjImagineRequest): void {
  if (!ALLOWED_BOT_TYPES.includes(params.botType)) {
    throw new Error(`botType 只能是: ${ALLOWED_BOT_TYPES.join(", ")}`);
  }
  if (!params.prompt.trim()) {
    throw new Error("prompt 不能为空");
  }
  for (const [index, item] of params.base64Array.entries()) {
    if (!item.trim()) {
      throw new Error(`base64Array[${index}] 不能为空`);
    }
    validateImageDataUrl(item, `base64Array[${index}]`);
  }
}

function stripDataUrlPrefix(value: string): string {
  const marker = ";base64,";
  const markerIndex = value.indexOf(marker);
  if (value.startsWith("data:") && markerIndex !== -1) {
    return value.slice(markerIndex + marker.length);
  }
  return value;
}

function mimeByExt(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  throw new Error(`垫图只支持 png、jpg、jpeg、webp: ${filePath}`);
}

function normalizeBase64(value: string, label: string): string {
  const normalized = stripDataUrlPrefix(value).replace(/\s/g, "");
  if (!normalized) {
    throw new Error(`${label} 不能为空`);
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
    throw new Error(`${label} 不是有效的标准 base64 字符串`);
  }
  if (normalized.length % 4 !== 0) {
    throw new Error(`${label} 长度不是 4 的倍数，请检查是否缺少 base64 padding`);
  }
  return normalized;
}

function validateImageDataUrl(value: string, label: string): void {
  const match = /^data:image\/(?:png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(value);
  if (!match) {
    throw new Error(`${label} 必须是 data:image/<type>;base64,<data> 格式`);
  }
  normalizeBase64(match[1], label);
}

function readBase64Input(input: string): string {
  const trimmed = input.trim();
  if (trimmed.startsWith("data:image/")) {
    validateImageDataUrl(trimmed, "垫图 data URL");
    return trimmed;
  }

  const absPath = resolve(trimmed);
  if (existsSync(absPath)) {
    const size = statSync(absPath).size;
    if (size > IMAGE_MAX_BYTES) {
      throw new Error(`垫图文件超过限制 ${IMAGE_MAX_BYTES} bytes: ${absPath}`);
    }
    const mimeType = mimeByExt(absPath);
    const base64 = readFileSync(absPath).toString("base64");
    return `data:${mimeType};base64,${base64}`;
  }

  // 允许直接传入纯 base64；缺少 MIME 时按 png 包装，建议优先传文件路径或完整 data URL。
  return `data:image/png;base64,${normalizeBase64(trimmed, "垫图 base64")}`;
}

function readPromptFile(input: string): string {
  const absPath = resolve(input);
  if (!existsSync(absPath)) {
    throw new Error(`prompt 文件不存在: ${absPath}`);
  }
  return readFileSync(absPath, "utf-8").trim();
}

function maskBase64Array(base64Array: string[]): string[] {
  return base64Array.map((item) => {
    const commaIndex = item.indexOf(",");
    const prefix = commaIndex === -1 ? "" : item.slice(0, commaIndex + 1);
    return `[${prefix} length=${item.length}]`;
  });
}

function printSubmitSummary(params: MjImagineRequest): void {
  const promptPreview = params.prompt.length > 100 ? `${params.prompt.slice(0, 100)}...` : params.prompt;
  console.log("\n============================================================");
  console.log("开始提交 Imagine 请求");
  console.log("============================================================");
  console.log(`API URL: ${API_URL}`);
  console.log(`机器人类型: ${params.botType}`);
  console.log(`提示词: ${promptPreview}`);
  console.log(`垫图数量: ${params.base64Array.length}`);
  console.log(`通知回调: ${params.notifyHook || "(无)"}`);
  console.log(`状态标识: ${params.state || "(无)"}`);
  console.log(`超时时间: ${Math.floor(REQUEST_TIMEOUT_MS / 1000)}秒`);
  console.log("============================================================");
}

function parseJsonResponse(text: string): MjImagineResponse {
  try {
    return JSON.parse(text) as MjImagineResponse;
  } catch {
    throw new Error(`响应不是有效 JSON: ${text.slice(0, 500)}`);
  }
}

function extractTaskStatus(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const queue: unknown[] = [payload];
  const seen = new Set<unknown>();

  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);

    if (Array.isArray(cur)) {
      for (const item of cur) queue.push(item);
      continue;
    }

    const obj = cur as Record<string, unknown>;
    for (const key of ["status", "action", "state", "task_status", "taskStatus"]) {
      const value = obj[key];
      if (typeof value === "string" && value.trim()) return value.toLowerCase();
    }

    for (const value of Object.values(obj)) {
      if (value && typeof value === "object") queue.push(value);
    }
  }

  return undefined;
}

function isCompletedStatus(status: string): boolean {
  return ["success", "succeed", "completed", "done", "finish", "finished"].includes(status);
}

function isFailedStatus(status: string): boolean {
  return ["fail", "failed", "error", "canceled", "cancelled", "timeout"].includes(status);
}

async function submitImagine(params: MjImagineRequest): Promise<MjImagineResponse> {
  validateRequest(params);

  const logParams = {
    ...params,
    base64Array: maskBase64Array(params.base64Array),
  };

  printSubmitSummary(params);
  console.log(`\n[请求] POST ${API_URL}`);
  console.log("[参数]", JSON.stringify(logParams, null, 2));
  console.log(`[状态] 等待接口响应中（超时 ${Math.floor(REQUEST_TIMEOUT_MS / 1000)}s）...`);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let res: Response;
  try {
    res = await fetch(API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${API_KEY}`,
      },
      body: JSON.stringify(params),
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(`请求超时: 超过 ${Math.floor(REQUEST_TIMEOUT_MS / 1000)}s 未收到响应`);
    }
    if (err instanceof TypeError) {
      throw new Error(`网络请求失败: ${err.message}`);
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }

  const text = await res.text();
  const json = parseJsonResponse(text);
  console.log(`[响应] HTTP ${res.status}`);
  console.log(JSON.stringify(json, null, 2));

  if (!res.ok) {
    const message = json.description ?? (json as { message?: string }).message ?? "未知错误";
    throw new Error(`请求失败: HTTP ${res.status} - ${message}`);
  }

  if (json.code !== undefined && json.code !== 1) {
    throw new Error(`提交失败: code=${json.code}, description=${json.description ?? "未知错误"}`);
  }

  if (json.result) {
    console.log("\n[成功] 任务已提交");
    console.log(`[任务ID] ${json.result}`);
    console.log("[提示] 你可以使用这个 ID 查询任务状态");
  }

  return json;
}

async function fetchTask(taskId: string): Promise<MjImagineResponse> {
  if (!taskId.trim()) {
    throw new Error("taskId 不能为空");
  }

  const url = `${TASK_API_BASE}/${encodeURIComponent(taskId)}/fetch`;
  console.log(`\n[查询] GET ${url}`);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let res: Response;
  try {
    res = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${API_KEY}`,
      },
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(`查询超时: 超过 ${Math.floor(REQUEST_TIMEOUT_MS / 1000)}s 未收到响应`);
    }
    if (err instanceof TypeError) {
      throw new Error(`网络请求失败: ${err.message}`);
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }

  const text = await res.text();
  const json = parseJsonResponse(text);
  console.log(`[响应] HTTP ${res.status}`);
  console.log(JSON.stringify(json, null, 2));

  if (!res.ok) {
    const message = json.description ?? (json as { message?: string }).message ?? "未知错误";
    throw new Error(`查询失败: HTTP ${res.status} - ${message}`);
  }

  return json;
}

async function waitForTask(taskId: string, intervalMs: number, maxRetries: number): Promise<MjImagineResponse> {
  console.log(`\n[轮询] 任务ID: ${taskId}，间隔 ${intervalMs / 1000}s，最多 ${maxRetries} 次`);

  for (let i = 0; i < maxRetries; i++) {
    if (i > 0) {
      await new Promise((resolveSleep) => setTimeout(resolveSleep, intervalMs));
    }

    const result = await fetchTask(taskId);
    const status = extractTaskStatus(result);
    console.log(`[轮询] 第 ${i + 1} 次，状态: ${status ?? "unknown"}`);

    if (status && isCompletedStatus(status)) return result;
    if (status && isFailedStatus(status)) {
      throw new Error(`任务已结束且失败，状态: ${status}`);
    }
  }

  throw new Error(`轮询超时: ${maxRetries} 次后任务仍未完成`);
}

function parseImagineArgs(args: string[]): ParsedImagineArgs {
  let botType: BotType = "MID_JOURNEY";
  let notifyHook = "";
  let state = "";
  let promptFileContent = "";
  let wait = false;
  let pollIntervalMs = POLL_INTERVAL_MS;
  let pollMaxRetries = POLL_MAX_RETRIES;
  const promptTokens: string[] = [];
  const base64Array: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--botType" || arg === "--bot") {
      botType = args[++i] as BotType;
    } else if (arg === "--notifyHook" || arg === "--notify") {
      notifyHook = args[++i] ?? "";
    } else if (arg === "--state") {
      state = args[++i] ?? "";
    } else if (arg === "--wait") {
      wait = true;
    } else if (arg === "--poll-interval-ms") {
      pollIntervalMs = Number(args[++i]);
    } else if (arg === "--poll-max-retries") {
      pollMaxRetries = Number(args[++i]);
    } else if (arg === "--prompt-file" || arg === "-p") {
      const value = args[++i];
      if (!value) {
        throw new Error(`${arg} 需要提供 prompt 文本文件路径`);
      }
      promptFileContent = readPromptFile(value);
    } else if (arg === "--image" || arg === "--base64" || arg === "-i") {
      const value = args[++i];
      if (!value) {
        throw new Error(`${arg} 需要提供文件路径、data URL 或纯 base64`);
      }
      base64Array.push(readBase64Input(value));
    } else if (!arg.startsWith("-")) {
      promptTokens.push(arg);
    }
  }

  const prompt = [promptFileContent, promptTokens.join(" ").trim()].filter(Boolean).join("\n").trim();

  return {
    request: {
      botType,
      prompt,
      base64Array,
      notifyHook,
      state,
    },
    wait,
    pollIntervalMs,
    pollMaxRetries,
  };
}

async function testBasic() {
  console.log("\n========== Yunwu Midjourney Imagine: 基础测试 ==========");
  await submitImagine({
    botType: "MID_JOURNEY",
    prompt: "Cat",
    base64Array: [],
    notifyHook: "",
    state: "",
  });
}

async function testCustom() {
  const args = process.argv.slice(3);
  if (args.length === 0) {
    console.error("用法: ... custom <prompt> [--prompt-file <path>] [--botType MID_JOURNEY|NIJI_JOURNEY] [--image <file|data-url|base64>] [--notifyHook <url>] [--state <value>] [--wait] [--poll-interval-ms 10000] [--poll-max-retries 60]");
    process.exit(1);
  }

  console.log("\n========== Yunwu Midjourney Imagine: 自定义参数 ==========");
  const parsed = parseImagineArgs(args);
  const response = await submitImagine(parsed.request);
  if (parsed.wait) {
    if (!response.result) {
      throw new Error("提交响应中没有 taskId，无法轮询");
    }
    await waitForTask(response.result, parsed.pollIntervalMs, parsed.pollMaxRetries);
  }
}

async function testQuery() {
  const taskId = process.argv[3];
  if (!taskId) {
    console.error("用法: ... query <taskId>");
    process.exit(1);
  }
  await fetchTask(taskId);
}

const testMap: Record<string, () => Promise<void>> = {
  basic: testBasic,
  custom: testCustom,
  query: testQuery,
};

const testName = process.argv[2] ?? "basic";
const runner = testMap[testName];

console.log("\nYunwu Midjourney Imagine 工具");
console.log("============================================================");

if (!runner) {
  console.error(`未知测试: ${testName}`);
  console.log("可用: basic | custom | query");
  process.exit(1);
}

runner().catch((err) => {
  console.error("执行出错:", err);
  process.exit(1);
});
