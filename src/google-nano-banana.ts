import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { resolve, extname, join, basename } from "node:path";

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

type AspectRatio = "1:1" | "3:4" | "4:3" | "16:9" | "9:16" | "1:4" | "4:1" | "1:8" | "8:1";
type ImageSize = "0.5K" | "1K" | "2K" | "4K";
type NanoBananaModel =
  | "gemini-2.5-flash-image"
  | "gemini-3.1-flash-image-preview"
  | "gemini-3-pro-image-preview";

interface InlineData {
  mimeType: string;
  data: string;
}

interface Part {
  text?: string;
  inlineData?: InlineData;
}

interface GenerateBody {
  contents: Array<{
    role: "user";
    parts: Part[];
  }>;
  generationConfig?: {
    responseModalities: Array<"TEXT" | "IMAGE">;
    imageConfig?: {
      aspectRatio?: AspectRatio;
      imageSize?: ImageSize;
    };
  };
}

interface ApiResponse {
  [key: string]: unknown;
}

const DEFAULT_MODEL: NanoBananaModel = "gemini-2.5-flash-image";
const API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const API_KEY = process.env.GOOGLE_API_KEY ?? process.env.GEMINI_API_KEY;
const OUTPUT_DIR = resolve(import.meta.dirname ?? ".", "../output");
const REQUEST_TIMEOUT_MS = Number(process.env.GOOGLE_TIMEOUT_MS ?? process.env.GEMINI_TIMEOUT_MS ?? "300000");
const ALLOWED_MODELS: NanoBananaModel[] = [
  "gemini-2.5-flash-image",
  "gemini-3.1-flash-image-preview",
  "gemini-3-pro-image-preview",
];
const ALLOWED_ASPECT_RATIOS: AspectRatio[] = ["1:1", "3:4", "4:3", "16:9", "9:16", "1:4", "4:1", "1:8", "8:1"];
const ALLOWED_IMAGE_SIZES: ImageSize[] = ["0.5K", "1K", "2K", "4K"];

if (!API_KEY || API_KEY === "your_api_key_here") {
  console.error("请在 .env 文件中设置 GOOGLE_API_KEY 或 GEMINI_API_KEY");
  process.exit(1);
}
const AUTH_API_KEY = API_KEY;

function getMimeByExt(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  throw new Error(`图片格式不支持，仅支持 png、jpg、jpeg、webp: ${filePath}`);
}

function localImageToInlineData(imagePath: string): InlineData {
  const absPath = resolve(imagePath);
  if (!existsSync(absPath)) {
    throw new Error(`图片不存在: ${absPath}`);
  }
  return {
    mimeType: getMimeByExt(absPath),
    data: readFileSync(absPath).toString("base64"),
  };
}

async function remoteImageToInlineData(imageUrl: string): Promise<InlineData> {
  const res = await fetch(imageUrl);
  if (!res.ok) {
    throw new Error(`下载远程图片失败: ${imageUrl}, HTTP ${res.status}`);
  }
  const arrayBuffer = await res.arrayBuffer();
  const fileName = basename(new URL(imageUrl).pathname) || "image.png";
  return {
    mimeType: getMimeByExt(fileName),
    data: Buffer.from(arrayBuffer).toString("base64"),
  };
}

async function imageToInlineData(imageInput: string): Promise<InlineData> {
  if (imageInput.startsWith("http://") || imageInput.startsWith("https://")) {
    return remoteImageToInlineData(imageInput);
  }
  return localImageToInlineData(imageInput);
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

function normalizeImageSize(value: string): ImageSize {
  const upper = value.toUpperCase();
  if (upper === "0.5K" || upper === ".5K") return "0.5K";
  if (!ALLOWED_IMAGE_SIZES.includes(upper as ImageSize)) {
    throw new Error(`image-size 只能是: ${ALLOWED_IMAGE_SIZES.join(", ")}`);
  }
  return upper as ImageSize;
}

function validateOptions(
  model: NanoBananaModel,
  prompt: string,
  aspectRatio?: AspectRatio,
  imageSize?: ImageSize,
): void {
  if (!ALLOWED_MODELS.includes(model)) {
    throw new Error(`model 只能是: ${ALLOWED_MODELS.join(", ")}`);
  }
  if (!prompt.trim()) {
    throw new Error("prompt 不能为空");
  }
  if (aspectRatio && !ALLOWED_ASPECT_RATIOS.includes(aspectRatio)) {
    throw new Error(`aspect-ratio 只能是: ${ALLOWED_ASPECT_RATIOS.join(", ")}`);
  }
  if (imageSize && !ALLOWED_IMAGE_SIZES.includes(imageSize)) {
    throw new Error(`image-size 只能是: ${ALLOWED_IMAGE_SIZES.join(", ")}`);
  }
}

async function buildBody(
  model: NanoBananaModel,
  prompt: string,
  imageInputs: string[],
  aspectRatio?: AspectRatio,
  imageSize?: ImageSize,
): Promise<GenerateBody> {
  validateOptions(model, prompt, aspectRatio, imageSize);

  const parts: Part[] = [{ text: prompt }];
  for (const imageInput of imageInputs) {
    parts.push({ inlineData: await imageToInlineData(imageInput) });
  }

  const body: GenerateBody = {
    contents: [{ role: "user", parts }],
    generationConfig: {
      responseModalities: ["TEXT", "IMAGE"],
    },
  };

  if (aspectRatio || imageSize) {
    body.generationConfig!.imageConfig = {};
    if (aspectRatio) body.generationConfig!.imageConfig.aspectRatio = aspectRatio;
    if (imageSize) body.generationConfig!.imageConfig.imageSize = imageSize;
  }

  return body;
}

function logBody(body: GenerateBody): GenerateBody {
  return {
    ...body,
    contents: body.contents.map((content) => ({
      ...content,
      parts: content.parts.map((part) => {
        if (!part.inlineData) return part;
        return {
          inlineData: {
            mimeType: part.inlineData.mimeType,
            data: `[base64 omitted, length=${part.inlineData.data.length}]`,
          },
        };
      }),
    })),
  };
}

async function generate(model: NanoBananaModel, body: GenerateBody): Promise<ApiResponse> {
  const url = `${API_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(AUTH_API_KEY)}`;
  const logUrl = `${API_BASE}/${encodeURIComponent(model)}:generateContent?key=***`;

  console.log(`\n[请求] POST ${logUrl}`);
  console.log("[参数]", JSON.stringify(logBody(body), null, 2));
  console.log(`[状态] 等待接口响应中（超时 ${Math.floor(REQUEST_TIMEOUT_MS / 1000)}s）...`);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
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

  const json = (await res.json()) as ApiResponse;
  console.log(`[响应] HTTP ${res.status}`);
  console.log(JSON.stringify(json, null, 2));

  if (!res.ok) {
    const obj = json as { error?: { message?: string }; message?: string };
    const msg = obj.error?.message ?? obj.message ?? "未知错误";
    throw new Error(`请求失败: HTTP ${res.status} - ${msg}`);
  }
  return json;
}

function collectInlineImages(payload: unknown): InlineData[] {
  const result: InlineData[] = [];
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
    const inlineData = obj.inlineData as Record<string, unknown> | undefined;
    const inlineDataAlt = obj.inline_data as Record<string, unknown> | undefined;
    const candidate = inlineData ?? inlineDataAlt;

    if (candidate && typeof candidate === "object") {
      const mime = candidate.mimeType ?? candidate.mime_type;
      const data = candidate.data;
      if (typeof mime === "string" && typeof data === "string") {
        result.push({ mimeType: mime, data });
      }
    }

    for (const value of Object.values(obj)) {
      if (value && typeof value === "object") queue.push(value);
    }
  }

  return result;
}

function extByMime(mime: string): string {
  if (mime.includes("png")) return "png";
  if (mime.includes("jpeg") || mime.includes("jpg")) return "jpg";
  if (mime.includes("webp")) return "webp";
  return "bin";
}

function saveImages(response: ApiResponse, prefix: string): void {
  const images = collectInlineImages(response);
  if (images.length === 0) {
    console.log("[保存] 响应中未找到 inlineData 图片数据");
    return;
  }
  if (!existsSync(OUTPUT_DIR)) {
    mkdirSync(OUTPUT_DIR, { recursive: true });
  }

  for (let i = 0; i < images.length; i++) {
    const ext = extByMime(images[i].mimeType);
    const fileName = `${prefix}_${Date.now()}_${i}.${ext}`;
    const filePath = join(OUTPUT_DIR, fileName);
    writeFileSync(filePath, Buffer.from(images[i].data, "base64"));
    console.log(`[保存] 图片已写入: ${filePath}`);
  }
}

async function testBasic() {
  console.log("\n========== Google Nano Banana 图片生成: 基础测试 ==========");
  const body = await buildBody(
    DEFAULT_MODEL,
    "Create a picture of a nano banana dish in a fancy restaurant with a Gemini theme",
    [],
  );
  const response = await generate(DEFAULT_MODEL, body);
  saveImages(response, "google_nano_banana_basic");
}

async function testCustom() {
  const args = process.argv.slice(3);
  if (args.length === 0) {
    console.error("用法: ... custom <prompt> [--model <name>] [--prompt-file <path>] [--image <path|url> ...]");
    console.error("      [--aspect-ratio 1:1|3:4|4:3|16:9|9:16|1:4|4:1|1:8|8:1] [--image-size 0.5K|1K|2K|4K]");
    console.error(`模型: ${ALLOWED_MODELS.join(", ")}`);
    process.exit(1);
  }

  let model: NanoBananaModel = DEFAULT_MODEL;
  let promptFile: string | undefined;
  let aspectRatio: AspectRatio | undefined;
  let imageSize: ImageSize | undefined;
  const imageInputs: string[] = [];
  const promptTokens: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--model" || arg === "-m") model = args[++i] as NanoBananaModel;
    else if (arg === "--prompt-file" || arg === "-p") promptFile = args[++i];
    else if (arg === "--image" || arg === "-i") imageInputs.push(args[++i]);
    else if (arg === "--aspect-ratio" || arg === "-a") aspectRatio = args[++i] as AspectRatio;
    else if (arg === "--image-size" || arg === "-s") imageSize = normalizeImageSize(args[++i]);
    else if (!arg.startsWith("-")) promptTokens.push(arg);
  }

  const prompt = promptFile ? readPromptFile(promptFile) : promptTokens.join(" ").trim();
  console.log("\n========== Google Nano Banana 图片生成: 自定义参数 ==========");
  const body = await buildBody(model, prompt, imageInputs, aspectRatio, imageSize);
  const response = await generate(model, body);
  saveImages(response, "google_nano_banana_custom");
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
