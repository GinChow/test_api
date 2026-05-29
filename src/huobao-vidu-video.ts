import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { resolve, join, extname } from "node:path";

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
    // .env 文件不存在时忽略
  }
}
loadEnv();

type ViduModel =
  | "viduq2-pro_720p"
  | "viduq2-pro_1080p"
  | "viduq2-turbo_720p"
  | "viduq2-turbo_1080p"
  | "vidu-q3-turbo"
  | "vidu-q3-pro";

type ViduSize = "1280x720" | "720x1280";

interface ViduRequest {
  model: ViduModel;
  prompt: string;
  seconds?: string;
  size?: ViduSize;
  input_reference?: string;
}

interface ViduResponse {
  [key: string]: unknown;
}

const API_BASE = "https://api.chatfire.site";
const API_KEY = process.env.CHATFIRE_API_KEY;
const OUTPUT_DIR = resolve(import.meta.dirname ?? ".", "../output");
const ALLOWED_MODELS: ViduModel[] = [
  "viduq2-pro_720p",
  "viduq2-pro_1080p",
  "viduq2-turbo_720p",
  "viduq2-turbo_1080p",
  "vidu-q3-turbo",
  "vidu-q3-pro",
];
const ALLOWED_SIZES: ViduSize[] = ["1280x720", "720x1280"];

if (!API_KEY || API_KEY === "your_api_key_here") {
  console.error("请在 .env 文件中设置 CHATFIRE_API_KEY");
  process.exit(1);
}

async function createVideo(params: ViduRequest): Promise<ViduResponse> {
  const endpoint = params.input_reference
    ? "/vidu/ent/v2/img2video"
    : "/vidu/ent/v2/text2video";
  const url = `${API_BASE}${endpoint}`;
  const logParams: ViduRequest = { ...params };
  if (logParams.input_reference?.startsWith("data:image/")) {
    logParams.input_reference = `[data-url base64, length=${logParams.input_reference.length}]`;
  }
  console.log(`\n[请求] POST ${url}`);
  console.log("[参数]", JSON.stringify(logParams, null, 2));

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${API_KEY}`,
    },
    body: JSON.stringify(params),
  });

  const json = (await res.json()) as ViduResponse;
  console.log(`[响应] HTTP ${res.status}`);
  console.log(JSON.stringify(json, null, 2));

  if (!res.ok) {
    const message =
      ((json as { error?: { message?: string }; message?: string })?.error?.message ??
        (json as { message?: string })?.message ??
        "未知错误");
    throw new Error(`请求失败: HTTP ${res.status} - ${message}`);
  }
  return json;
}

function getImageMimeByExt(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  return "application/octet-stream";
}

function resolveInputReference(inputReference?: string): string | undefined {
  if (!inputReference) return undefined;
  if (inputReference.startsWith("http://") || inputReference.startsWith("https://")) {
    return inputReference;
  }
  if (inputReference.startsWith("data:image/")) {
    return inputReference;
  }

  const absPath = resolve(inputReference);
  if (!existsSync(absPath)) {
    throw new Error(`input_reference 文件不存在: ${absPath}`);
  }
  const fileBuffer = readFileSync(absPath);
  const base64 = fileBuffer.toString("base64");
  const mime = getImageMimeByExt(absPath);
  return `data:${mime};base64,${base64}`;
}

function collectVideoUrls(payload: unknown): string[] {
  const urls: string[] = [];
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
    for (const [key, value] of Object.entries(obj)) {
      if (
        typeof value === "string" &&
        /^https?:\/\//.test(value) &&
        (key.toLowerCase().includes("video") || key.toLowerCase().includes("url"))
      ) {
        urls.push(value);
      } else if (typeof value === "object" && value !== null) {
        queue.push(value);
      }
    }
  }

  return [...new Set(urls)];
}

async function downloadFile(url: string, filePath: string): Promise<void> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`下载失败: HTTP ${res.status}, url=${url}`);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  writeFileSync(filePath, buffer);
  console.log(`[下载] ${url}`);
  console.log(`  -> ${filePath}`);
  console.log(`  完成，文件大小: ${(buffer.length / 1024 / 1024).toFixed(2)} MB`);
}

async function tryDownloadVideos(response: ViduResponse, prefix: string): Promise<void> {
  const urls = collectVideoUrls(response);
  if (urls.length === 0) {
    console.log("[下载] 未在响应中找到视频 URL，跳过下载");
    return;
  }

  if (!existsSync(OUTPUT_DIR)) {
    mkdirSync(OUTPUT_DIR, { recursive: true });
  }

  for (let i = 0; i < urls.length; i++) {
    const fileName = `${prefix}_${Date.now()}_${i}.mp4`;
    await downloadFile(urls[i], join(OUTPUT_DIR, fileName));
  }
}

async function testBasic() {
  console.log("\n========== huobao Vidu 视频生成: 基础测试 ==========");
  const response = await createVideo({
    model: "viduq2-turbo_1080p",
    prompt: "展示一天的阳光以及黑夜",
    seconds: "6",
    size: "1280x720",
  });
  await tryDownloadVideos(response, "huobao_vidu_basic");
}

async function testCustom() {
  const args = process.argv.slice(3);
  if (args.length === 0) {
    console.error("用法: ... custom <prompt> [--model <name>] [--seconds <>=1>] [--size <1280x720|720x1280>] [--input-reference <url>]");
    process.exit(1);
  }

  let model: ViduModel = "viduq2-turbo_1080p";
  let seconds: string | undefined = "6";
  let size: ViduSize | undefined = "1280x720";
  let inputReference: string | undefined;
  const promptTokens: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--model" || arg === "-m") {
      model = args[++i] as ViduModel;
    } else if (arg === "--seconds" || arg === "-d") {
      seconds = args[++i];
    } else if (arg === "--size" || arg === "-s") {
      size = args[++i] as ViduSize;
    } else if (arg === "--input-reference" || arg === "-i") {
      inputReference = args[++i];
    } else if (!arg.startsWith("-")) {
      promptTokens.push(arg);
    }
  }

  const prompt = promptTokens.join(" ").trim();
  if (!prompt) {
    console.error("错误: 必须提供 prompt");
    process.exit(1);
  }
  if (!ALLOWED_MODELS.includes(model)) {
    console.error(`错误: model 不在可选值中: ${model}`);
    console.error(`可选 model: ${ALLOWED_MODELS.join(" | ")}`);
    process.exit(1);
  }
  if (size && !ALLOWED_SIZES.includes(size)) {
    console.error(`错误: size 不在可选值中: ${size}`);
    console.error(`可选 size: ${ALLOWED_SIZES.join(" | ")}`);
    process.exit(1);
  }
  if (seconds && Number(seconds) < 1) {
    console.error("错误: seconds 必须 >= 1");
    process.exit(1);
  }

  console.log("\n========== huobao Vidu 视频生成: 自定义测试 ==========");
  const normalizedInputReference = resolveInputReference(inputReference);
  const response = await createVideo({
    model,
    prompt,
    seconds,
    size,
    input_reference: normalizedInputReference,
  });
  await tryDownloadVideos(response, "huobao_vidu_custom");
}

const testMap: Record<string, () => Promise<void>> = {
  basic: testBasic,
  custom: testCustom,
};

const mode = process.argv[2] ?? "basic";
const fn = testMap[mode];

if (!fn) {
  console.error(`未知模式: ${mode}`);
  console.error(`可用模式: ${Object.keys(testMap).join(", ")}`);
  process.exit(1);
}

fn().catch((err) => {
  console.error("执行出错:", err);
  process.exit(1);
});
