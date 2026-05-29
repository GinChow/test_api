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

type ImageSize =
  | "1024x1024"
  | "1536x1024"
  | "1024x1536"
  | "2048x2048"
  | "2048x1152"
  | "3840x2160"
  | "2160x3840"
  | "auto";
type ImageQuality = "low" | "medium" | "high" | "auto";
type ResponseFormat = "url" | "b64_json";

interface ImageEditRequest {
  model: "gpt-image-2";
  prompt: string;
  image: string[];
  mask?: string;
  n?: number;
  quality?: ImageQuality;
  response_format?: ResponseFormat;
  size?: ImageSize;
}

interface ImageEditResponse {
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
  data?: Array<{
    url?: string;
    b64_json?: string;
    revised_prompt?: string;
  }>;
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

const API_URL = "https://yunwu.ai/v1/images/edits";
const API_KEY = process.env.YUNWU_API_KEY ?? process.env.KLING_API_KEY;
const OUTPUT_DIR = resolve(import.meta.dirname ?? ".", "../output");
const REQUEST_TIMEOUT_MS = Number(process.env.YUNWU_TIMEOUT_MS ?? "300000");
const IMAGE_MAX_BYTES = 25 * 1024 * 1024;
const MASK_MAX_BYTES = 4 * 1024 * 1024;
const ALLOWED_IMAGE_EXTS = [".png", ".webp", ".jpg", ".jpeg"];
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
const ALLOWED_QUALITIES: ImageQuality[] = ["low", "medium", "high", "auto"];
const ALLOWED_RESPONSE_FORMATS: ResponseFormat[] = ["url", "b64_json"];

if (!API_KEY || API_KEY === "your_api_key_here") {
  console.error("请在 .env 文件中设置 YUNWU_API_KEY 或 KLING_API_KEY");
  process.exit(1);
}

function validateRequest(params: ImageEditRequest): void {
  if (!params.prompt.trim()) {
    throw new Error("prompt 不能为空");
  }
  if ([...params.prompt].length > 32000) {
    throw new Error("prompt 最大长度为 32000 个字符");
  }
  if (params.image.length === 0) {
    throw new Error("至少需要提供一张 image");
  }
  if (params.n !== undefined && (!Number.isInteger(params.n) || params.n < 1 || params.n > 10)) {
    throw new Error("n 必须是 1 到 10 之间的整数");
  }
  if (params.size) {
    validateSize(params.size);
  }
  if (params.quality && !ALLOWED_QUALITIES.includes(params.quality)) {
    throw new Error(`quality 只能是: ${ALLOWED_QUALITIES.join(", ")}`);
  }
  if (params.response_format && !ALLOWED_RESPONSE_FORMATS.includes(params.response_format)) {
    throw new Error(`response_format 只能是: ${ALLOWED_RESPONSE_FORMATS.join(", ")}`);
  }
}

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
    throw new Error(`image 文件必须小于 25MB: ${fileName}`);
  }
}

function validateMaskFile(fileName: string, size: number): void {
  const ext = extname(fileName).toLowerCase();
  if (ext !== ".png") {
    throw new Error(`mask 必须是 PNG 文件: ${fileName}`);
  }
  if (size > MASK_MAX_BYTES) {
    throw new Error(`mask 文件必须小于 4MB: ${fileName}`);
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

function logParams(params: ImageEditRequest): void {
  console.log("[参数]", JSON.stringify(params, null, 2));
}

async function editImage(params: ImageEditRequest): Promise<ImageEditResponse> {
  validateRequest(params);

  const form = new FormData();
  form.append("model", params.model);
  form.append("prompt", params.prompt);
  if (params.n !== undefined) form.append("n", String(params.n));
  if (params.quality) form.append("quality", params.quality);
  if (params.response_format) form.append("response_format", params.response_format);
  if (params.size) form.append("size", params.size);

  for (const imageInput of params.image) {
    const image = await buildAssetFile(imageInput, "image.png");
    validateImageFile(image.fileName, image.size);
    form.append("image", image.file, image.fileName);
  }

  if (params.mask) {
    const mask = await buildAssetFile(params.mask, "mask.png");
    validateMaskFile(mask.fileName, mask.size);
    form.append("mask", mask.file, mask.fileName);
  }

  const headers = {
    Accept: "application/json",
    Authorization: `Bearer ${API_KEY}`,
  };

  console.log(`\n[请求] POST ${API_URL}`);
  console.log("[请求头]", JSON.stringify(maskAuthHeaders(headers), null, 2));
  logParams(params);
  console.log(`[状态] 等待接口响应中（超时 ${Math.floor(REQUEST_TIMEOUT_MS / 1000)}s）...`);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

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

  const json = (await res.json()) as ImageEditResponse;
  console.log(`[响应] HTTP ${res.status}`);
  console.log(JSON.stringify(json, null, 2));

  if (!res.ok) {
    const errorObj = json as { error?: { message?: string }; message?: string };
    const message = errorObj.error?.message ?? errorObj.message ?? "未知错误";
    throw new Error(`请求失败: HTTP ${res.status} - ${message}`);
  }

  return json;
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

function extFromUrl(url: string): string {
  const pathname = new URL(url).pathname.toLowerCase();
  if (pathname.endsWith(".png")) return "png";
  if (pathname.endsWith(".jpg") || pathname.endsWith(".jpeg")) return "jpg";
  if (pathname.endsWith(".webp")) return "webp";
  return "png";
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

async function saveResults(response: ImageEditResponse, prefix: string): Promise<void> {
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
      const fileName = `${prefix}_${Date.now()}_${i}.${extFromUrl(item.url)}`;
      await downloadImage(item.url, join(OUTPUT_DIR, fileName));
    } else if (item.b64_json) {
      const fileName = `${prefix}_${Date.now()}_${i}.png`;
      const filePath = join(OUTPUT_DIR, fileName);
      writeFileSync(filePath, Buffer.from(item.b64_json, "base64"));
      console.log(`[保存] base64 图片 -> ${filePath}`);
    }
  }
}

async function testBasic() {
  console.log("\n========== Yunwu gpt-image-2 图片编辑: 基础测试 ==========");
  const response = await editImage({
    model: "gpt-image-2",
    prompt: "将图片改成儿童绘本插画风格，保留主体构图。",
    image: [resolve(import.meta.dirname ?? ".", "../test.webp")],
    n: 1,
    quality: "auto",
    size: "1024x1024",
  });
  await saveResults(response, "yunwu_gpt_image_2_edit_basic");
}

async function testCustom() {
  const args = process.argv.slice(3);
  if (args.length === 0) {
    console.error("用法: ... custom <prompt> --image <path|url> [--image <path|url> ...] [--mask <path|url>]");
    console.error("      或: ... custom --prompt-file <path> --image <path|url> [--image <path|url> ...]");
    console.error("      [--n 1-10] [--quality low|medium|high|auto] [--response-format url|b64_json] [--size 1024x1024|1536x1024|1024x1536|2048x2048|2048x1152|3840x2160|2160x3840|auto|<WxH>]");
    process.exit(1);
  }

  let mask: string | undefined;
  let promptFile: string | undefined;
  let n = 1;
  let quality: ImageQuality | undefined = "auto";
  let responseFormat: ResponseFormat | undefined;
  let size: ImageSize = "1024x1024";
  const images: string[] = [];
  const promptTokens: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--image" || arg === "-i") images.push(args[++i]);
    else if (arg === "--mask") mask = args[++i];
    else if (arg === "--prompt-file" || arg === "-p") promptFile = args[++i];
    else if (arg === "--n") n = Number(args[++i]);
    else if (arg === "--quality" || arg === "-q") quality = args[++i] as ImageQuality;
    else if (arg === "--response-format" || arg === "--format" || arg === "-f") {
      responseFormat = args[++i] as ResponseFormat;
    } else if (arg === "--size" || arg === "-s") size = args[++i] as ImageSize;
    else if (!arg.startsWith("-")) promptTokens.push(arg);
  }

  const prompt = promptFile ? readPromptFile(promptFile) : promptTokens.join(" ").trim();
  const response = await editImage({
    model: "gpt-image-2",
    prompt,
    image: images,
    mask,
    n,
    quality,
    response_format: responseFormat,
    size,
  });
  await saveResults(response, "yunwu_gpt_image_2_edit_custom");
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
