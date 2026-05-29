import { readFileSync } from "node:fs";
import { resolve } from "node:path";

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

// 即梦（aiznt provider）查询 Seedance 视频生成任务
// 文档：GET baseUrl/api/v3/contents/generations/tasks/:id
// 与 aiznt-seedance-reference.ts 保持同一套域名/前缀约定，均可经环境变量覆盖。
const API_BASE = process.env.AIZNT_BASE_URL || "https://api-cn.aiznt.com";
const TASKS_PREFIX = process.env.AIZNT_TASKS_PREFIX || "/api/v3/contents/generations";
const TASKS_PATH = `${TASKS_PREFIX}/tasks`;

// V2.6：同一任务查询间隔需 ≥ 3 秒
const MIN_QUERY_INTERVAL_MS = 3000;

// 任务终态
const TERMINAL_STATUS = ["succeeded", "success", "failed", "expired", "cancelled"];

function usage() {
  console.log("用法（查询 Seedance 视频生成任务）:");
  console.log("  node --experimental-strip-types src/aiznt-seedance-query.ts <task_id> [options]");
  console.log("");
  console.log("参数:");
  console.log("  --poll                 轮询直至任务进入终态");
  console.log(`  --interval <ms>        轮询间隔，默认 10000（下限 ${MIN_QUERY_INTERVAL_MS}）`);
  console.log("  --max-retries <n>      最大轮询次数，默认 90");
  console.log("  --raw                  仅打印原始响应 JSON，不做字段摘要");
  console.log("");
  console.log("示例:");
  console.log("  node --experimental-strip-types src/aiznt-seedance-query.ts cgt-2026... ");
  console.log("  node --experimental-strip-types src/aiznt-seedance-query.ts cgt-2026... --poll --interval 5000");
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

// 兼容直接返回与 data 包裹两种结构，取业务主体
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

// 文档查询返回的关键字段摘要
function printSummary(payload: unknown) {
  const body = taskBody(payload);
  const content = asRecord(body.content);
  const error = body.error;
  const usage = asRecord(body.usage);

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

  if (Object.keys(usage).length > 0) {
    console.log("[用量]");
    line("completion_tokens", usage.completion_tokens);
    const toolUsage = asRecord(usage.tool_usage);
    if (Object.keys(toolUsage).length > 0) line("tool_usage", toolUsage);
  }

  if (error) {
    const e = asRecord(error);
    console.log("[错误]");
    line("code", e.code);
    line("message", e.message);
  }
}

async function queryTask(taskId: string): Promise<unknown> {
  return await requestJson("GET", `${TASKS_PATH}/${taskId}`);
}

async function pollTask(taskId: string, intervalMs: number, maxRetries: number, raw: boolean): Promise<unknown> {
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
      return result;
    }
  }

  throw new Error("轮询超时，任务未进入终态");
}

async function main() {
  const args = process.argv.slice(2);

  if (args.length === 0 || args[0] === "help" || args[0] === "-h" || args[0] === "--help") {
    usage();
    return;
  }

  const taskId = args.find((a) => !a.startsWith("--"));
  if (!taskId) {
    usage();
    throw new Error("缺少 task_id");
  }

  let shouldPoll = false;
  let intervalMs = 10000;
  let maxRetries = 90;
  let raw = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--poll") shouldPoll = true;
    else if (arg === "--raw") raw = true;
    else if (arg === "--interval") intervalMs = Number(args[++i]);
    else if (arg === "--max-retries") maxRetries = Number(args[++i]);
    else if (arg.startsWith("--")) throw new Error(`未知参数: ${arg}`);
  }

  if (!Number.isInteger(intervalMs) || intervalMs <= 0) throw new Error("--interval 必须是正整数");
  if (!Number.isInteger(maxRetries) || maxRetries <= 0) throw new Error("--max-retries 必须是正整数");

  if (shouldPoll) {
    await pollTask(taskId, intervalMs, maxRetries, raw);
  } else {
    const result = await queryTask(taskId);
    if (!raw) printSummary(result);
  }
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error("执行失败:", msg);
  process.exit(1);
});
