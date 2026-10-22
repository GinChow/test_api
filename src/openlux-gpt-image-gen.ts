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

// OpenLux 中转站 gpt-image-2.5 文生图接口（JSON body）
// 文档：https://doc.openlux.ai/reference/v1?op=post-v1-images-generations
// 与 OpenAI /v1/images/generations 基本一致，差异：
//   - model 为 gpt-image-2.5-flare（快）/ gpt-image-2.5-sunburst（精），另有 -c 后缀变体；也可传上一代 gpt-image-2(-c)
//   - 官方 output_format 在本网关叫 format
//   - quality 新增 xhigh / max；多了 moderation 字段
//   - 响应为标准 { created, data: [{ url | b64_json }] }
type ImageModel =
  | "gpt-image-2.5-flare"
  | "gpt-image-2.5-sunburst"
  | "gpt-image-2.5-flare-c"
  | "gpt-image-2.5-sunburst-c"
  | "gpt-image-2"
  | "gpt-image-2-c";
type ImageSize =
  | "1024x1024"
  | "1536x1024"
  | "1024x1536"
  | "2048x2048"
  | "2048x1152"
  | "3840x2160"
  | "2160x3840"
  | "auto";
type ImageQuality = "low" | "medium" | "high" | "xhigh" | "max" | "auto";
type ImageFormat = "png" | "jpeg" | "webp";
type ImageBackground = "auto" | "opaque" | "transparent";
type Moderation = "auto" | "low";
type ResponseFormat = "url" | "b64_json";

interface ImageGenerationRequest {
  model: ImageModel;
  prompt: string;
  n: number;
  size?: ImageSize;
  format?: ImageFormat;
  quality?: ImageQuality;
  background?: ImageBackground;
  moderation?: Moderation;
  response_format?: ResponseFormat;
}

interface ImageGenerationResponse {
  created?: number;
  data?: Array<{
    url?: string;
    b64_json?: string;
    revised_prompt?: string;
  }>;
  usage?: Record<string, unknown>;
  [key: string]: unknown;
}

interface ExtractedImage {
  url?: string;
  b64_json?: string;
}

const API_URL = process.env.OPENLUX_API_URL ?? "https://api.openlux.ai/v1/images/generations";
const API_KEY = process.env.OPENLUX_API_KEY;
const OUTPUT_DIR = resolve(import.meta.dirname ?? ".", "../output");
const REQUEST_TIMEOUT_MS = Number(process.env.OPENLUX_TIMEOUT_MS ?? "300000");
const DEFAULT_MODEL: ImageModel = "gpt-image-2.5-flare";
const PROMPT_MAX_CHARS = 1000;
const ALLOWED_MODELS: ImageModel[] = [
  "gpt-image-2.5-flare",
  "gpt-image-2.5-sunburst",
  "gpt-image-2.5-flare-c",
  "gpt-image-2.5-sunburst-c",
  "gpt-image-2",
  "gpt-image-2-c",
];
const ALLOWED_SIZES: ImageSize[] = [
  "1024x1024",
  "1536x1024",
  "1024x1536",
  "2048x2048",
  "2048x1152",
  "3840x2160",
  "2160x3840",
  "auto",
];
const ALLOWED_QUALITIES: ImageQuality[] = ["low", "medium", "high", "xhigh", "max", "auto"];
const ALLOWED_FORMATS: ImageFormat[] = ["png", "jpeg", "webp"];
const ALLOWED_BACKGROUNDS: ImageBackground[] = ["auto", "opaque", "transparent"];
const ALLOWED_MODERATIONS: Moderation[] = ["auto", "low"];
const ALLOWED_RESPONSE_FORMATS: ResponseFormat[] = ["url", "b64_json"];

if (!API_KEY || API_KEY === "your_api_key_here") {
  console.error("请在 .env 文件中设置 OPENLUX_API_KEY");
  process.exit(1);
}

function assertEnum<T extends string>(name: string, value: T | undefined, allowed: T[]): void {
  if (value !== undefined && !allowed.includes(value)) {
    throw new Error(`${name} 只能是: ${allowed.join(", ")}（当前: ${value}）`);
  }
}

function validateRequest(params: ImageGenerationRequest): void {
  assertEnum("model", params.model, ALLOWED_MODELS);
  if (!params.prompt.trim()) {
    throw new Error("prompt 不能为空");
  }
  if ([...params.prompt].length > PROMPT_MAX_CHARS) {
    throw new Error(`prompt 最大长度为 ${PROMPT_MAX_CHARS} 个字符`);
  }
  if (!Number.isInteger(params.n) || params.n < 1 || params.n > 10) {
    throw new Error("n 必须是 1 到 10 之间的整数");
  }
  if (params.size) {
    validateSize(params.size);
  }
  assertEnum("quality", params.quality, ALLOWED_QUALITIES);
  // 文档：xhigh / max 是 2.5 相对 gpt-image-2 新增的，旧模型传了不一定被网关接受
  if (params.model.startsWith("gpt-image-2-") || params.model === "gpt-image-2") {
    if (params.quality === "xhigh" || params.quality === "max") {
      console.warn(`[提示] quality=${params.quality} 是 gpt-image-2.5 新增档位，${params.model} 可能不支持`);
    }
  }
  assertEnum("format", params.format, ALLOWED_FORMATS);
  assertEnum("background", params.background, ALLOWED_BACKGROUNDS);
  assertEnum("moderation", params.moderation, ALLOWED_MODERATIONS);
  assertEnum("response_format", params.response_format, ALLOWED_RESPONSE_FORMATS);
  if (params.background === "transparent" && params.format === "jpeg") {
    throw new Error("background=transparent 时 format 必须为 png 或 webp");
  }
}

// 尺寸严格限制：最长边 ≤ 3840、宽高为 16 的倍数、长短边比 ≤ 3:1、总像素 655360 ~ 8294400
// 超过 2560x1440 属实验性能力
function validateSize(size: string): void {
  if ((ALLOWED_SIZES as string[]).includes(size)) return;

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
  if (width > 2560 || height > 2560) {
    console.warn(`[提示] ${size} 超过 2560x1440，属实验性能力，可能较慢或失败`);
  }
}

function maskAuthHeaders(headers: Record<string, string>): Record<string, string> {
  return {
    ...headers,
    Authorization: "Bearer ***",
  };
}

// 去掉 undefined 字段，避免网关对显式 null/undefined 报参数错误
function compact<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}

async function generateImage(params: ImageGenerationRequest): Promise<ImageGenerationResponse> {
  validateRequest(params);

  const body = compact(params);
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    Authorization: `Bearer ${API_KEY}`,
  };

  console.log(`\n[请求] POST ${API_URL}`);
  console.log("[请求头]", JSON.stringify(maskAuthHeaders(headers), null, 2));
  console.log("[请求体]", JSON.stringify(body, null, 2));
  console.log(`[状态] 等待接口响应中（超时 ${Math.floor(REQUEST_TIMEOUT_MS / 1000)}s）...`);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const startedAt = Date.now();

  let res: Response;
  try {
    res = await fetch(API_URL, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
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

  const rawText = await res.text();
  let json: ImageGenerationResponse;
  try {
    json = JSON.parse(rawText) as ImageGenerationResponse;
  } catch {
    throw new Error(`响应不是合法 JSON: HTTP ${res.status} - ${rawText.slice(0, 500)}`);
  }

  console.log(`[响应] HTTP ${res.status}，耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
  console.log(JSON.stringify(truncateBase64(json), null, 2));

  if (!res.ok) {
    const errorObj = json as { error?: { message?: string; type?: string; code?: string }; message?: string };
    const message = errorObj.error?.message ?? errorObj.message ?? "未知错误";
    throw new Error(`请求失败: HTTP ${res.status} - ${message}`);
  }

  return json;
}

// 打印响应时截断 base64，避免刷屏
function truncateBase64(payload: unknown): unknown {
  if (Array.isArray(payload)) return payload.map(truncateBase64);
  if (payload && typeof payload === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
      if (typeof value === "string" && value.length > 200 && /^[A-Za-z0-9+/=]+$/.test(value.slice(0, 200))) {
        out[key] = `${value.slice(0, 60)}...（base64 共 ${value.length} 字符）`;
      } else {
        out[key] = truncateBase64(value);
      }
    }
    return out;
  }
  return payload;
}

function stripDataUrlPrefix(value: string): string {
  const marker = ";base64,";
  const markerIndex = value.indexOf(marker);
  if (value.startsWith("data:") && markerIndex !== -1) {
    return value.slice(markerIndex + marker.length);
  }
  return value;
}

function extractImages(response: ImageGenerationResponse): ExtractedImage[] {
  const images: ExtractedImage[] = [];
  if (Array.isArray(response.data)) {
    for (const item of response.data) {
      if (item.url) images.push({ url: item.url });
      if (item.b64_json) images.push({ b64_json: stripDataUrlPrefix(item.b64_json) });
    }
  }
  return images;
}

function extFromUrl(url: string, fallback: string): string {
  const pathname = new URL(url).pathname.toLowerCase();
  if (pathname.endsWith(".png")) return "png";
  if (pathname.endsWith(".jpg") || pathname.endsWith(".jpeg")) return "jpg";
  if (pathname.endsWith(".webp")) return "webp";
  return fallback;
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

async function saveResults(
  response: ImageGenerationResponse,
  prefix: string,
  format: ImageFormat = "png",
): Promise<void> {
  const images = extractImages(response);
  if (images.length === 0) {
    console.log("[保存] 响应中没有找到图片 URL 或 base64 数据，跳过保存");
    return;
  }

  if (!existsSync(OUTPUT_DIR)) {
    mkdirSync(OUTPUT_DIR, { recursive: true });
  }

  const ext = format === "jpeg" ? "jpg" : format;
  const stamp = Date.now();
  for (let i = 0; i < images.length; i++) {
    const item = images[i];
    if (item.url) {
      const fileName = `${prefix}_${stamp}_${i}.${extFromUrl(item.url, ext)}`;
      await downloadImage(item.url, join(OUTPUT_DIR, fileName));
    } else if (item.b64_json) {
      const fileName = `${prefix}_${stamp}_${i}.${ext}`;
      const filePath = join(OUTPUT_DIR, fileName);
      writeFileSync(filePath, Buffer.from(item.b64_json, "base64"));
      console.log(`[保存] base64 图片 -> ${filePath}`);
    }
  }
}

function readPromptFile(filePath: string): string {
  const absPath = resolve(filePath);
  if (!existsSync(absPath)) {
    throw new Error(`prompt 文件不存在: ${absPath}`);
  }
  const content = readFileSync(absPath, "utf-8").trim();
  if (!content) {
    throw new Error(`prompt 文件为空: ${absPath}`);
  }
  return content;
}

async function testBasic() {
  console.log("\n========== OpenLux gpt-image-2.5 文生图: 基础测试 ==========");
  const params: ImageGenerationRequest = {
    model: DEFAULT_MODEL,
    prompt: "产品静物：哑光黑机械键盘，影棚灯光，无文字",
    n: 1,
    size: "1536x1024",
    quality: "medium",
    format: "webp",
    response_format: "url",
  };
  const response = await generateImage(params);
  await saveResults(response, "openlux_gpt_image_gen_basic", params.format);
}

async function testCustom() {
  const args = process.argv.slice(3);
  if (args.length === 0) {
    console.error("用法: ... custom <prompt>  或  ... custom --prompt-file <path>");
    console.error("可选参数:");
    console.error("      --model gpt-image-2.5-flare|gpt-image-2.5-sunburst|gpt-image-2.5-flare-c|gpt-image-2.5-sunburst-c|gpt-image-2|gpt-image-2-c（默认 flare）");
    console.error("      --n 1-10                                              （默认 1）");
    console.error("      --size 1024x1024|1536x1024|1024x1536|2048x2048|2048x1152|3840x2160|2160x3840|auto|<WxH>");
    console.error("      --format png|jpeg|webp                                （默认 webp）");
    console.error("      --quality low|medium|high|xhigh|max|auto              （默认 auto）");
    console.error("      --background auto|opaque|transparent");
    console.error("      --moderation auto|low");
    console.error("      --response-format url|b64_json                        （默认 url）");
    process.exit(1);
  }

  let model: ImageModel = DEFAULT_MODEL;
  let promptFile: string | undefined;
  let n = 1;
  let size: ImageSize = "1024x1024";
  let format: ImageFormat = "webp";
  let quality: ImageQuality | undefined = "auto";
  let background: ImageBackground | undefined;
  let moderation: Moderation | undefined;
  let responseFormat: ResponseFormat = "url";
  const promptTokens: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--prompt-file" || arg === "-p") promptFile = args[++i];
    else if (arg === "--model" || arg === "-m") model = args[++i] as ImageModel;
    else if (arg === "--n") n = Number(args[++i]);
    else if (arg === "--size" || arg === "-s") size = args[++i] as ImageSize;
    else if (arg === "--format" || arg === "-f") format = args[++i] as ImageFormat;
    else if (arg === "--quality" || arg === "-q") quality = args[++i] as ImageQuality;
    else if (arg === "--background" || arg === "-b") background = args[++i] as ImageBackground;
    else if (arg === "--moderation") moderation = args[++i] as Moderation;
    else if (arg === "--response-format") responseFormat = args[++i] as ResponseFormat;
    else if (!arg.startsWith("-")) promptTokens.push(arg);
  }

  const prompt = promptFile ? readPromptFile(promptFile) : promptTokens.join(" ").trim();
  const response = await generateImage({
    model,
    prompt,
    n,
    size,
    format,
    quality,
    background,
    moderation,
    response_format: responseFormat,
  });
  await saveResults(response, "openlux_gpt_image_gen_custom", format);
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
  console.error("执行出错:", err instanceof Error ? err.message : err);
  process.exit(1);
});
