import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from "node:fs";
import { resolve, join, basename, extname } from "node:path";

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

// OpenLux 中转站 gpt-image-2.5 图片编辑接口
// 文档：https://doc.openlux.ai/reference/v1?op=post-v1-images-edits
// 与 OpenAI /v1/images/edits 基本一致，差异：
//   - model 为 gpt-image-2.5-flare（快）/ gpt-image-2.5-sunburst（精），另有 -c 后缀变体；也可传上一代 gpt-image-2(-c)
//   - 官方 output_format 在本网关叫 format
//   - quality 新增 xhigh / max
//   - 多了 background / moderation 字段；image 最多 16 张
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

interface ImageEditRequest {
  model: ImageModel;
  prompt: string;
  image: string[];
  mask?: string;
  n: number;
  size?: ImageSize;
  format?: ImageFormat;
  quality?: ImageQuality;
  background?: ImageBackground;
  moderation?: Moderation;
  response_format?: ResponseFormat;
}

interface ImageEditResponse {
  id?: string;
  object?: string;
  created?: number;
  // 文档 schema 里同时列了 choices 与 data，两种都兼容
  choices?: Array<{
    index?: number;
    message?: { role?: string; content?: string };
    finish_reason?: string;
  }>;
  data?: Array<{
    url?: string;
    b64_json?: string;
    revised_prompt?: string;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    input_tokens?: number;
    output_tokens?: number;
  };
  [key: string]: unknown;
}

interface AssetFile {
  file: Blob;
  fileName: string;
  size: number;
  mimeType: string;
}

interface ExtractedImage {
  url?: string;
  b64_json?: string;
}

const API_URL = process.env.OPENLUX_API_URL ?? "https://api.openlux.ai/v1/images/edits";
const API_KEY = process.env.OPENLUX_API_KEY;
const OUTPUT_DIR = resolve(import.meta.dirname ?? ".", "../output");
const REQUEST_TIMEOUT_MS = Number(process.env.OPENLUX_TIMEOUT_MS ?? "300000");
const DEFAULT_MODEL: ImageModel = "gpt-image-2.5-flare";
const PROMPT_MAX_CHARS = 1000;
const IMAGE_MAX_COUNT = 16;
const IMAGE_MAX_BYTES = 50 * 1024 * 1024;
const ALLOWED_IMAGE_EXTS = [".png", ".webp", ".jpg", ".jpeg"];
// mask 需要透明通道标记待修改区域，只接受支持 alpha 的格式
const ALLOWED_MASK_EXTS = [".png", ".webp"];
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

function validateRequest(params: ImageEditRequest): void {
  assertEnum("model", params.model, ALLOWED_MODELS);
  if (!params.prompt.trim()) {
    throw new Error("prompt 不能为空");
  }
  if ([...params.prompt].length > PROMPT_MAX_CHARS) {
    throw new Error(`prompt 最大长度为 ${PROMPT_MAX_CHARS} 个字符`);
  }
  if (params.image.length === 0) {
    throw new Error("至少需要提供一张 image（--image <path|url>）");
  }
  if (params.image.length > IMAGE_MAX_COUNT) {
    throw new Error(`image 最多 ${IMAGE_MAX_COUNT} 张`);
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

// 尺寸规则与 generations 相同：最长边 ≤ 3840、宽高为 16 的倍数、长短边比 ≤ 3:1、总像素 655360 ~ 8294400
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
}

function mimeByExt(fileName: string): string {
  const ext = extname(fileName).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  return "application/octet-stream";
}

function normalizeFileName(name: string, fallback: string): string {
  const clean = name.trim();
  return clean ? clean : fallback;
}

function validateImageFile(fileName: string, size: number): void {
  const ext = extname(fileName).toLowerCase();
  if (!ALLOWED_IMAGE_EXTS.includes(ext)) {
    throw new Error(`image 只支持 png、webp、jpg、jpeg: ${fileName}`);
  }
  if (size > IMAGE_MAX_BYTES) {
    throw new Error(`image 文件必须小于 ${IMAGE_MAX_BYTES / 1024 / 1024}MB: ${fileName}`);
  }
}

function validateMaskFile(fileName: string): void {
  const ext = extname(fileName).toLowerCase();
  if (!ALLOWED_MASK_EXTS.includes(ext)) {
    throw new Error(`mask 必须是带透明通道的 png / webp: ${fileName}`);
  }
}

async function buildAssetFile(input: string, fallbackName: string): Promise<AssetFile> {
  if (input.startsWith("http://") || input.startsWith("https://")) {
    const res = await fetch(input);
    if (!res.ok) {
      throw new Error(`下载远程资源失败: ${input}, HTTP ${res.status}`);
    }
    const arrayBuffer = await res.arrayBuffer();
    const fileName = normalizeFileName(basename(new URL(input).pathname), fallbackName);
    return {
      file: new Blob([arrayBuffer], { type: mimeByExt(fileName) }),
      fileName,
      size: arrayBuffer.byteLength,
      mimeType: mimeByExt(fileName),
    };
  }

  const absPath = resolve(input);
  if (!existsSync(absPath)) {
    throw new Error(`文件不存在: ${absPath}`);
  }
  const fileName = basename(absPath);
  const buffer = readFileSync(absPath);
  return {
    file: new Blob([buffer], { type: mimeByExt(fileName) }),
    fileName,
    size: statSync(absPath).size,
    mimeType: mimeByExt(fileName),
  };
}

function maskAuthHeaders(headers: Record<string, string>): Record<string, string> {
  return {
    ...headers,
    Authorization: "Bearer ***",
  };
}

async function editImage(params: ImageEditRequest): Promise<ImageEditResponse> {
  validateRequest(params);

  const form = new FormData();
  form.append("model", params.model);
  form.append("prompt", params.prompt);
  form.append("n", String(params.n));
  if (params.size) form.append("size", params.size);
  if (params.format) form.append("format", params.format);
  if (params.quality) form.append("quality", params.quality);
  if (params.background) form.append("background", params.background);
  if (params.moderation) form.append("moderation", params.moderation);
  if (params.response_format) form.append("response_format", params.response_format);

  for (const imageInput of params.image) {
    const image = await buildAssetFile(imageInput, "image.png");
    validateImageFile(image.fileName, image.size);
    form.append("image", image.file, image.fileName);
  }

  if (params.mask) {
    const mask = await buildAssetFile(params.mask, "mask.png");
    validateMaskFile(mask.fileName);
    form.append("mask", mask.file, mask.fileName);
  }

  const headers = {
    Accept: "application/json",
    Authorization: `Bearer ${API_KEY}`,
  };

  console.log(`\n[请求] POST ${API_URL}`);
  console.log("[请求头]", JSON.stringify(maskAuthHeaders(headers), null, 2));
  console.log("[参数]", JSON.stringify(params, null, 2));
  console.log(`[状态] 等待接口响应中（超时 ${Math.floor(REQUEST_TIMEOUT_MS / 1000)}s）...`);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const startedAt = Date.now();

  let res: Response;
  try {
    res = await fetch(API_URL, {
      method: "POST",
      headers,
      body: form,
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
  let json: ImageEditResponse;
  try {
    json = JSON.parse(rawText) as ImageEditResponse;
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

// 兼容 data[] 标准返回，以及部分网关塞进 choices[].message.content 的 URL / data URL
function extractImages(response: ImageEditResponse): ExtractedImage[] {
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
      if (typeof content !== "string" || !content.trim()) continue;
      for (const url of content.match(/https?:\/\/[^\s"'<>)]*/g) ?? []) {
        images.push({ url });
      }
      for (const dataUrl of content.match(/data:image\/(?:png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+/g) ?? []) {
        images.push({ b64_json: stripDataUrlPrefix(dataUrl) });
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

async function saveResults(response: ImageEditResponse, prefix: string, format: ImageFormat = "png"): Promise<void> {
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

// basic 测试默认用 output/ 里已有的一张图，也可用 --image 覆盖
function defaultTestImage(): string {
  const candidates = ["output/img_A2-girl.jpg", "test.webp", "test.png", "test.jpg"];
  for (const rel of candidates) {
    const abs = resolve(import.meta.dirname ?? ".", "..", rel);
    if (existsSync(abs)) return abs;
  }
  throw new Error("找不到默认测试图片，请用 custom 模式并通过 --image 指定");
}

async function testBasic() {
  console.log("\n========== OpenLux gpt-image-2.5 图片编辑: 基础测试 ==========");
  const image = process.argv.includes("--image")
    ? process.argv[process.argv.indexOf("--image") + 1]
    : defaultTestImage();
  const response = await editImage({
    model: DEFAULT_MODEL,
    prompt: "将图片改成儿童绘本插画风格，保留主体构图与人物特征。",
    image: [image],
    n: 1,
    size: "1024x1024",
    quality: "auto",
    response_format: "url",
  });
  await saveResults(response, "openlux_gpt_image_edit_basic");
}

async function testCustom() {
  const args = process.argv.slice(3);
  if (args.length === 0) {
    console.error("用法: ... custom <prompt> --image <path|url> [--image <path|url> ...] [--mask <path|url>]");
    console.error("      或: ... custom --prompt-file <path> --image <path|url> [--image <path|url> ...]");
    console.error("可选参数:");
    console.error("      --model gpt-image-2.5-flare|gpt-image-2.5-sunburst|gpt-image-2.5-flare-c|gpt-image-2.5-sunburst-c|gpt-image-2|gpt-image-2-c（默认 flare）");
    console.error("      --n 1-10                                              （默认 1）");
    console.error("      --size 1024x1024|1536x1024|1024x1536|2048x2048|2048x1152|3840x2160|2160x3840|auto|<WxH>");
    console.error("      --format png|jpeg|webp");
    console.error("      --quality low|medium|high|xhigh|max|auto");
    console.error("      --background auto|opaque|transparent");
    console.error("      --moderation auto|low");
    console.error("      --response-format url|b64_json");
    process.exit(1);
  }

  let model: ImageModel = DEFAULT_MODEL;
  let mask: string | undefined;
  let promptFile: string | undefined;
  let n = 1;
  let size: ImageSize = "1024x1024";
  let format: ImageFormat | undefined;
  let quality: ImageQuality | undefined = "auto";
  let background: ImageBackground | undefined;
  let moderation: Moderation | undefined;
  let responseFormat: ResponseFormat | undefined;
  const images: string[] = [];
  const promptTokens: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--image" || arg === "-i") images.push(args[++i]);
    else if (arg === "--mask") mask = args[++i];
    else if (arg === "--prompt-file" || arg === "-p") promptFile = args[++i];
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
  const response = await editImage({
    model,
    prompt,
    image: images,
    mask,
    n,
    size,
    format,
    quality,
    background,
    moderation,
    response_format: responseFormat,
  });
  await saveResults(response, "openlux_gpt_image_edit_custom", format);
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
