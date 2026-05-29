import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";

// ---------- 读取 .env ----------
export function loadEnv() {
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
    // .env 文件不存在也没关系
  }
}
loadEnv();

// ---------- 配置 ----------
export const API_BASE = "https://yunwu.ai/kling/v1";
export const API_KEY = process.env.KLING_API_KEY;

if (!API_KEY || API_KEY === "your_api_key_here") {
  console.error("请在 .env 文件中设置 KLING_API_KEY");
  process.exit(1);
}

// ---------- 公共类型 ----------
export interface CameraControl {
  type: string;
  config: {
    horizontal?: number;
    vertical?: number;
    pan?: number;
    tilt?: number;
    roll?: number;
    zoom?: number;
  };
}

export interface MultiPromptItem {
  index: number;
  prompt: string;
  duration: string;
}

export interface VideoWork {
  id: string;
  url: string;
  cover_url?: string;
}

export interface ApiResponse {
  code: number;
  message: string;
  request_id: string;
  data?: {
    task_id: string;
    task_status: string;
    task_status_msg?: string;
    task_result?: {
      videos?: VideoWork[];
    };
    task_info?: Record<string, unknown>;
  };
}

function isLikelyBase64(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 200) return false;
  return /^[A-Za-z0-9+/=\r\n]+$/.test(trimmed);
}

function redactLogValue(key: string, value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactLogValue(key, item));
  }

  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(value)) {
      result[childKey] = redactLogValue(childKey, childValue);
    }
    return result;
  }

  if (typeof value !== "string") {
    return value;
  }

  const lowerKey = key.toLowerCase();
  const isImageField = lowerKey.includes("image") || lowerKey.includes("mask");
  if (value.startsWith("data:image/")) {
    return `[base64图片已省略，长度 ${value.length}]`;
  }
  if (isImageField && isLikelyBase64(value)) {
    return `[base64图片已省略，长度 ${value.length}]`;
  }
  return value;
}

function redactLogParams(params: Record<string, unknown>): Record<string, unknown> {
  return redactLogValue("params", params) as Record<string, unknown>;
}

// ---------- 通用 API 请求 ----------
export async function postApi(path: string, params: Record<string, unknown>): Promise<ApiResponse> {
  const url = `${API_BASE}${path}`;
  console.log(`\n[请求] POST ${url}`);
  console.log("[参数]", JSON.stringify(redactLogParams(params), null, 2));

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${API_KEY}`,
    },
    body: JSON.stringify(params),
  });

  const json = (await res.json()) as ApiResponse;
  console.log(`[响应] HTTP ${res.status}`);
  console.log(JSON.stringify(json, null, 2));
  return json;
}

export async function getApi(path: string): Promise<ApiResponse> {
  const url = `${API_BASE}${path}`;
  console.log(`\n[查询] GET ${url}`);

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${API_KEY}` },
  });

  const json = (await res.json()) as ApiResponse;
  console.log(`[响应] HTTP ${res.status}`);
  console.log(JSON.stringify(json, null, 2));
  return json;
}

// ---------- 下载视频 ----------
const OUTPUT_DIR = resolve(import.meta.dirname ?? ".", "../output");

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

export async function downloadVideos(result: ApiResponse, prefix: string): Promise<void> {
  const videos = result.data?.task_result?.videos;
  if (!videos || videos.length === 0) {
    console.log("[下载] 没有找到可下载的视频");
    return;
  }

  if (!existsSync(OUTPUT_DIR)) {
    mkdirSync(OUTPUT_DIR, { recursive: true });
  }

  for (let i = 0; i < videos.length; i++) {
    const video = videos[i];
    if (video.url) {
      const fileName = `${prefix}_${result.data!.task_id}_${i}.mp4`;
      await downloadFile(video.url, join(OUTPUT_DIR, fileName));
    }
    if (video.cover_url) {
      const coverName = `${prefix}_${result.data!.task_id}_${i}_cover.jpg`;
      await downloadFile(video.cover_url, join(OUTPUT_DIR, coverName));
    }
  }
}

// ---------- 轮询等待任务完成 ----------
export async function waitForCompletion(
  queryPath: string,
  taskId: string,
  intervalMs = 10000,
  maxRetries = 60,
): Promise<ApiResponse> {
  console.log(`\n开始轮询任务状态，间隔 ${intervalMs / 1000}s，最多 ${maxRetries} 次`);
  for (let i = 0; i < maxRetries; i++) {
    await new Promise((r) => setTimeout(r, intervalMs));
    const result = await getApi(`${queryPath}/${taskId}`);
    const status = result.data?.task_status;
    console.log(`  第 ${i + 1} 次查询，状态: ${status}`);

    if (status === "succeed" || status === "failed") {
      return result;
    }
  }
  throw new Error("轮询超时，任务未完成");
}
