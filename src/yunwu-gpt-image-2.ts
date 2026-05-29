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
    // .env 文件不存在时忽略，方便直接使用 shell 环境变量运行。
  }
}
loadEnv();

type ImageQuality = "low" | "medium" | "high" | "auto";
type ImageFormat = "png" | "jpeg" | "webp";
type PresetSize =
  | "1024x1024"
  | "1536x1024"
  | "1024x1536"
  | "2048x2048"
  | "2048x1152"
  | "3840x2160"
  | "2160x3840"
  | "auto";

interface ImageGenerationRequest {
  model: string;
  prompt: string;
  n: number;
  size?: string;
  quality?: ImageQuality;
  format?: ImageFormat;
}

interface ImageGenerationResponse {
  data?: Array<{
    url?: string;
    b64_json?: string;
    revised_prompt?: string;
  }>;
  id?: string;
  object?: string;
  created?: number;
  choices?: Array<{
    index?: number;
    message?: {
      role?: string;
      content?: string;
    };
    finish_reason?: string;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
  [key: string]: unknown;
}

interface ExtractedImage {
  url?: string;
  b64_json?: string;
}

const API_URL = "https://yunwu.ai/v1/images/generations";
const API_KEY = process.env.YUNWU_API_KEY ?? process.env.KLING_API_KEY;
const OUTPUT_DIR = resolve(import.meta.dirname ?? ".", "../output");
const REQUEST_TIMEOUT_MS = Number(process.env.YUNWU_TIMEOUT_MS ?? "120000");
const PRESET_SIZES: PresetSize[] = [
  "1024x1024",
  "1536x1024",
  "1024x1536",
  "2048x2048",
  "2048x1152",
  "3840x2160",
  "2160x3840",
  "auto",
];
const ALLOWED_QUALITIES: ImageQuality[] = ["low", "medium", "high", "auto"];
const ALLOWED_FORMATS: ImageFormat[] = ["png", "jpeg", "webp"];

if (!API_KEY || API_KEY === "your_api_key_here") {
  console.error("请在 .env 文件中设置 YUNWU_API_KEY 或 KLING_API_KEY");
  process.exit(1);
}

function validatePrompt(prompt: string): void {
  if (!prompt.trim()) {
    throw new Error("prompt 不能为空");
  }
  if ([...prompt].length > 1000) {
    throw new Error("prompt 最大长度为 1000 个字符");
  }
}

function validateN(n: number): void {
  if (!Number.isInteger(n) || n < 1 || n > 10) {
    throw new Error("n 必须是 1 到 10 之间的整数");
  }
}

function validateSize(size: string): void {
  if ((PRESET_SIZES as string[]).includes(size)) return;

  const match = /^(\d+)x(\d+)$/.exec(size);
  if (!match) {
    throw new Error(`size 格式无效: ${size}`);
  }

  const width = Number(match[1]);
  const height = Number(match[2]);
  const longSide = Math.max(width, height);
  const shortSide = Math.min(width, height);
  const totalPixels = width * height;

  if (longSide > 3840) {
    throw new Error("size 最大边长必须小于等于 3840px");
  }
  if (width % 16 !== 0 || height % 16 !== 0) {
    throw new Error("size 宽高都必须是 16px 的倍数");
  }
  if (longSide / shortSide > 3) {
    throw new Error("size 长边 / 短边 比值必须小于等于 3:1");
  }
  if (totalPixels < 655360 || totalPixels > 8294400) {
    throw new Error("size 总像素必须在 655360 到 8294400 之间");
  }
}

function validateRequest(params: ImageGenerationRequest): void {
  validatePrompt(params.prompt);
  validateN(params.n);
  if (params.size) validateSize(params.size);
  if (params.quality && !ALLOWED_QUALITIES.includes(params.quality)) {
    throw new Error(`quality 只能是: ${ALLOWED_QUALITIES.join(", ")}`);
  }
  if (params.format && !ALLOWED_FORMATS.includes(params.format)) {
    throw new Error(`format 只能是: ${ALLOWED_FORMATS.join(", ")}`);
  }
}

function maskAuthHeaders(headers: Record<string, string>): Record<string, string> {
  return {
    ...headers,
    Authorization: "Bearer ***",
  };
}

async function generateImage(params: ImageGenerationRequest): Promise<ImageGenerationResponse> {
  validateRequest(params);

  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    Authorization: `Bearer ${API_KEY}`,
  };

  console.log(`\n[请求] POST ${API_URL}`);
  console.log("[请求头]", JSON.stringify(maskAuthHeaders(headers), null, 2));
  console.log("[参数]", JSON.stringify(params, null, 2));
  console.log(`[状态] 等待接口响应中（超时 ${Math.floor(REQUEST_TIMEOUT_MS / 1000)}s）...`);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let res: Response;
  try {
    res = await fetch(API_URL, {
      method: "POST",
      headers,
      body: JSON.stringify(params),
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(`请求超时: 超过 ${Math.floor(REQUEST_TIMEOUT_MS / 1000)}s 未收到响应`);
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }

  const json = (await res.json()) as ImageGenerationResponse;
  console.log(`[响应] HTTP ${res.status}`);
  console.log(JSON.stringify(json, null, 2));

  if (!res.ok) {
    const errorObj = json as { error?: { message?: string }; message?: string };
    const message = errorObj.error?.message ?? errorObj.message ?? "未知错误";
    throw new Error(`请求失败: HTTP ${res.status} - ${message}`);
  }

  return json;
}

function extFromUrl(url: string, fallback: ImageFormat): string {
  const pathname = new URL(url).pathname.toLowerCase();
  if (pathname.endsWith(".png")) return "png";
  if (pathname.endsWith(".jpg") || pathname.endsWith(".jpeg")) return "jpg";
  if (pathname.endsWith(".webp")) return "webp";
  return fallback === "jpeg" ? "jpg" : fallback;
}

async function downloadImage(url: string, filePath: string): Promise<void> {
  console.log(`[下载] ${url}`);
  console.log(`  -> ${filePath}`);
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`下载失败: HTTP ${res.status}`);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  writeFileSync(filePath, buffer);
  console.log(`  完成，文件大小: ${(buffer.length / 1024).toFixed(2)} KB`);
}

function parseJsonContent(content: string): ExtractedImage[] {
  try {
    const parsed = JSON.parse(content) as unknown;
    return collectImagesFromUnknown(parsed);
  } catch {
    return [];
  }
}

function collectImagesFromUnknown(payload: unknown): ExtractedImage[] {
  const images: ExtractedImage[] = [];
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
    const url = obj.url ?? obj.image_url ?? obj.imageUrl;
    const b64 = obj.b64_json ?? obj.b64Json ?? obj.base64 ?? obj.image_base64 ?? obj.imageBase64;
    if (typeof url === "string" && /^https?:\/\//.test(url)) {
      images.push({ url });
    }
    if (typeof b64 === "string" && b64.trim()) {
      images.push({ b64_json: stripDataUrlPrefix(b64.trim()) });
    }

    for (const value of Object.values(obj)) {
      if (value && typeof value === "object") queue.push(value);
    }
  }

  return images;
}

function stripDataUrlPrefix(value: string): string {
  const marker = ";base64,";
  const markerIndex = value.indexOf(marker);
  if (value.startsWith("data:") && markerIndex !== -1) {
    return value.slice(markerIndex + marker.length);
  }
  return value;
}

function extractImagesFromText(content: string): ExtractedImage[] {
  const images = parseJsonContent(content);
  const urlMatches = content.match(/https?:\/\/[^\s"'<>)]*/g) ?? [];
  for (const url of urlMatches) {
    images.push({ url });
  }

  const dataUrlMatches = content.match(/data:image\/(?:png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+/g) ?? [];
  for (const dataUrl of dataUrlMatches) {
    images.push({ b64_json: stripDataUrlPrefix(dataUrl) });
  }

  const trimmed = content.trim();
  if (/^[A-Za-z0-9+/=\s]+$/.test(trimmed) && trimmed.length > 1000) {
    images.push({ b64_json: trimmed.replace(/\s/g, "") });
  }

  return images;
}

function extractImages(response: ImageGenerationResponse): ExtractedImage[] {
  const images: ExtractedImage[] = [];

  if (Array.isArray(response.data)) {
    for (const item of response.data) {
      if (item.url) images.push({ url: item.url });
      if (item.b64_json) images.push({ b64_json: stripDataUrlPrefix(item.b64_json) });
    }
  }

  if (Array.isArray(response.choices)) {
    for (const choice of response.choices) {
      const content = choice.message?.content;
      if (typeof content === "string" && content.trim()) {
        images.push(...extractImagesFromText(content));
      }
    }
  }

  const unique = new Map<string, ExtractedImage>();
  for (const image of images) {
    const key = image.url ? `url:${image.url}` : `b64:${image.b64_json?.slice(0, 80)}`;
    unique.set(key, image);
  }
  return [...unique.values()];
}

async function saveResults(
  response: ImageGenerationResponse,
  prefix: string,
  format: ImageFormat,
): Promise<void> {
  const images = extractImages(response);
  if (images.length === 0) {
    console.log("[保存] 响应中没有找到图片 URL 或 base64 数据，跳过保存");
    return;
  }

  if (!existsSync(OUTPUT_DIR)) {
    mkdirSync(OUTPUT_DIR, { recursive: true });
  }

  for (let i = 0; i < images.length; i++) {
    const item = images[i];
    if (item.url) {
      const ext = extFromUrl(item.url, format);
      const fileName = `${prefix}_${Date.now()}_${i}.${ext}`;
      await downloadImage(item.url, join(OUTPUT_DIR, fileName));
    } else if (item.b64_json) {
      const ext = format === "jpeg" ? "jpg" : format;
      const fileName = `${prefix}_${Date.now()}_${i}.${ext}`;
      const filePath = join(OUTPUT_DIR, fileName);
      writeFileSync(filePath, Buffer.from(item.b64_json, "base64"));
      console.log(`[保存] base64 图片 -> ${filePath}`);
    } else {
      console.log(`[保存] data[${i}] 未包含 url 或 b64_json，跳过`);
    }
  }
}

async function testBasic() {
  console.log("\n========== Yunwu gpt-image-2 图片生成: 基础测试 ==========");
  const params: ImageGenerationRequest = {
    model: "gpt-image-2",
    prompt: "A childrens book drawing of a veterinarian using a stethoscope to listen to the heartbeat of a baby otter.",
    n: 1,
    size: "1024x1024",
    quality: "low",
    format: "jpeg",
  };

  const response = await generateImage(params);
  await saveResults(response, "yunwu_gpt_image_2_basic", params.format ?? "png");
}

async function testCustom() {
  const args = process.argv.slice(3);
  if (args.length === 0) {
    console.error("用法: ... custom <prompt> [--model gpt-image-2] [--n 1-10] [--size 1024x1024|1536x1024|1024x1536|2048x2048|2048x1152|3840x2160|2160x3840|auto|<WxH>] [--quality low|medium|high|auto] [--format png|jpeg|webp]");
    process.exit(1);
  }

  let model = "gpt-image-2";
  let n = 1;
  let size = "1024x1024";
  let quality: ImageQuality = "low";
  let format: ImageFormat = "jpeg";
  const promptTokens: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--model" || arg === "-m") model = args[++i];
    else if (arg === "--n") n = Number(args[++i]);
    else if (arg === "--size" || arg === "-s") size = args[++i];
    else if (arg === "--quality" || arg === "-q") quality = args[++i] as ImageQuality;
    else if (arg === "--format" || arg === "-f") format = args[++i] as ImageFormat;
    else if (!arg.startsWith("-")) promptTokens.push(arg);
  }

  const prompt = promptTokens.join(" ").trim();
  const params: ImageGenerationRequest = { model, prompt, n, size, quality, format };

  console.log("\n========== Yunwu gpt-image-2 图片生成: 自定义参数 ==========");
  const response = await generateImage(params);
  await saveResults(response, "yunwu_gpt_image_2_custom", format);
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
