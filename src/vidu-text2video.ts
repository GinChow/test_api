import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";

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
  | "vidu-q3-pro"
  | "vidu-q3-turbo"
  | "vidu-q2-pro"
  | "vidu-q2-pro-fast"
  | "vidu-q2-turbo"
  | "veo-3.1-generate-preview"
  | "veo-3.1-fast-generate-preview"
  | "veo-3.0-generate-001"
  | "veo-3.0-fast-generate-001"
  | "veo-2.0-generate-001"
  | "viduq2-pro_720p"
  | "viduq2-pro_1080p"
  | "viduq2-turbo_720p"
  | "sora-2"
  | "viduq2-turbo_1080p";

type ViduSize = "1280x720" | "720x1280";

interface ViduText2VideoRequest {
  model: ViduModel;
  prompt: string;
  seconds?: string;
  size?: ViduSize;
  input_reference?: string;
}

interface ViduResponse {
  [key: string]: unknown;
}

const API_BASE = "https://api.chatfire.site/v1";
const API_KEY = process.env.CHATFIRE_API_KEY;
const OUTPUT_DIR = resolve(import.meta.dirname ?? ".", "../output");
const ALLOWED_MODELS: ViduModel[] = [
  "vidu-q3-pro",
  "vidu-q3-turbo",
  "vidu-q2-pro",
  "vidu-q2-pro-fast",
  "vidu-q2-turbo",
  "veo-3.1-generate-preview",
  "veo-3.1-fast-generate-preview",
  "veo-3.0-generate-001",
  "veo-3.0-fast-generate-001",
  "veo-2.0-generate-001",
  "viduq2-pro_720p",
  "viduq2-pro_1080p",
  "viduq2-turbo_720p",
  "sora-2",
  "viduq2-turbo_1080p",
];
const ALLOWED_SIZES: ViduSize[] = ["1280x720", "720x1280"];

if (!API_KEY) {
  console.error("请在 .env 文件中设置 CHATFIRE_API_KEY");
  process.exit(1);
}

function normalizeModel(model: string): ViduModel {
  const aliasMap: Record<string, ViduModel> = {
    "viduq2-pro_720p": "vidu-q2-pro",
    "viduq2-pro_1080p": "vidu-q2-pro",
    "viduq2-turbo_720p": "vidu-q2-turbo",
    "viduq2-turbo_1080p": "vidu-q2-turbo",
  };

  const normalized = aliasMap[model] ?? model;
  return normalized as ViduModel;
}

async function createVideo(params: ViduText2VideoRequest): Promise<ViduResponse> {
  const url = `${API_BASE}/video/generations`;
  console.log(`\n[请求] POST ${url}`);
  console.log("[参数]", JSON.stringify(params, null, 2));

  let lastStatus = 0;
  let lastResponse: ViduResponse | undefined;

  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${API_KEY}`,
      },
      body: JSON.stringify(params),
    });

    lastStatus = res.status;
    lastResponse = (await res.json()) as ViduResponse;
    console.log(`[响应] HTTP ${res.status}${attempt > 1 ? ` (第 ${attempt} 次)` : ""}`);
    console.log(JSON.stringify(lastResponse, null, 2));

    if (res.ok) {
      return lastResponse;
    }

    if (res.status >= 500 && attempt < 3) {
      const delayMs = attempt * 2000;
      console.log(`[重试] 服务端错误，${delayMs / 1000}s 后重试...`);
      await new Promise((resolveRetry) => setTimeout(resolveRetry, delayMs));
      continue;
    }
    break;
  }

  const errorMessage =
    ((lastResponse as { error?: { message?: string } })?.error?.message ?? "未知错误");
  throw new Error(`请求失败: HTTP ${lastStatus} - ${errorMessage}`);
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
  const videoUrls = collectVideoUrls(response);
  if (videoUrls.length === 0) {
    console.log("[下载] 未在响应中提取到视频 URL，跳过下载");
    return;
  }

  if (!existsSync(OUTPUT_DIR)) {
    mkdirSync(OUTPUT_DIR, { recursive: true });
  }

  for (let i = 0; i < videoUrls.length; i++) {
    const fileName = `${prefix}_${Date.now()}_${i}.mp4`;
    await downloadFile(videoUrls[i], join(OUTPUT_DIR, fileName));
  }
}

async function testBasic() {
  console.log("\n========== Vidu 文生视频: 基础测试 ==========");
  const response = await createVideo({
    model: "vidu-q3-turbo",
    prompt: "展示一天的阳光以及黑夜",
    seconds: "6",
    size: "1280x720",
  });
  await tryDownloadVideos(response, "vidu_t2v_basic");
}

async function testCustom() {
  const args = process.argv.slice(3);
  if (args.length === 0) {
    console.error("用法: ... custom <prompt> [--model <name>] [--seconds <1-16>] [--size <1280x720|720x1280>] [--input-reference <url>]");
    process.exit(1);
  }

  let model: ViduModel = "vidu-q3-turbo";
  let seconds: string | undefined;
  let size: ViduSize | undefined;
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

  if (seconds && Number(seconds) < 1) {
    console.error("错误: seconds 必须 >= 1");
    process.exit(1);
  }

  model = normalizeModel(model);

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

  const params: ViduText2VideoRequest = { model, prompt, seconds, size };
  if (inputReference) {
    params.input_reference = inputReference;
  }

  console.log("\n========== Vidu 文生视频: 自定义参数 ==========");
  try {
    const response = await createVideo(params);
    await tryDownloadVideos(response, "vidu_t2v_custom");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const hasOptional =
      params.seconds !== undefined ||
      params.size !== undefined ||
      params.input_reference !== undefined;

    if (msg.includes("HTTP 500") && hasOptional) {
      console.log("\n[降级重试] 检测到 500，尝试仅使用必填参数(model + prompt)...");
      const fallbackParams: ViduText2VideoRequest = {
        model,
        prompt,
      };
      const fallbackResponse = await createVideo(fallbackParams);
      await tryDownloadVideos(fallbackResponse, "vidu_t2v_custom_fallback");
      return;
    }
    throw err;
  }
}

const testMap: Record<string, () => Promise<void>> = {
  basic: testBasic,
  custom: testCustom,
};

const testName = process.argv[2] ?? "basic";
const runner = testMap[testName];

if (!runner) {
  console.error(`未知测试: ${testName}`);
  console.log("可用: basic | custom");
  process.exit(1);
}

runner().catch((err) => {
  console.error("执行出错:", err);
  process.exit(1);
});
