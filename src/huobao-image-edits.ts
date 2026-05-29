import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { resolve, join, basename } from "node:path";
import { uploadFile } from "./cos-upload.ts";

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

const API_BASE = "https://api.chatfire.site/v1";
const API_KEY = process.env.CHATFIRE_API_KEY;
const OUTPUT_DIR = resolve(import.meta.dirname ?? ".", "../output");

if (!API_KEY || API_KEY === "your_api_key_here") {
  console.error("请在 .env 文件中设置 CHATFIRE_API_KEY");
  process.exit(1);
}

type ResponseFormat = "url" | "b64_json";
type ImageSize = "256x256" | "512x512" | "1024x1024";
type Transport = "json" | "multipart" | "auto";

interface ImageEditRequest {
  model: string;
  prompt: string;
  image?: string;
  mask?: string;
  n?: number;
  response_format?: ResponseFormat;
  size?: ImageSize;
}

interface ImageEditResponse {
  data?: Array<{
    url?: string;
    b64_json?: string;
  }>;
  [key: string]: unknown;
}

interface AssetFile {
  file: Blob;
  fileName: string;
}

interface ExtractedImage {
  url?: string;
  b64_json?: string;
}

function normalizeFileName(name: string, fallback: string): string {
  const clean = name.trim();
  return clean ? clean : fallback;
}

function getMimeByFileName(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  return "application/octet-stream";
}

async function buildAssetFile(input: string, fallbackName: string): Promise<AssetFile> {
  if (input.startsWith("http://") || input.startsWith("https://")) {
    const res = await fetch(input);
    if (!res.ok) {
      throw new Error(`下载远程资源失败: ${input}, HTTP ${res.status}`);
    }
    const arrayBuffer = await res.arrayBuffer();
    const fileName = normalizeFileName(basename(new URL(input).pathname), fallbackName);
    const mimeType = res.headers.get("content-type") ?? getMimeByFileName(fileName);
    return { file: new Blob([arrayBuffer], { type: mimeType }), fileName };
  }

  const absPath = resolve(input);
  if (!existsSync(absPath)) {
    throw new Error(`文件不存在: ${absPath}`);
  }
  const fileName = basename(absPath);
  return { file: new Blob([readFileSync(absPath)], { type: getMimeByFileName(fileName) }), fileName };
}

async function editImageByTransport(
  params: ImageEditRequest,
  transport: Transport,
): Promise<ImageEditResponse> {
  if (transport === "json") {
    return editImageJson(params);
  }
  if (transport === "multipart") {
    return editImageMultipart(params);
  }

  if (params.image || params.mask) {
    console.log("[传输] 检测到 image/mask，auto 模式直接使用 multipart/form-data");
    return editImageMultipart(params);
  }

  const jsonResult = await editImageJson(params);
  if ((jsonResult as { __httpStatus?: number }).__httpStatus === 200) {
    return jsonResult;
  }

  const multipartResult = await editImageMultipart(params);
  return multipartResult;
}

async function editImageJson(params: ImageEditRequest): Promise<ImageEditResponse> {
  const url = `${API_BASE}/images/edits`;
  console.log(`\n[请求] POST ${url} (application/json)`);
  console.log("[参数]", JSON.stringify(params, null, 2));

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${API_KEY}`,
    },
    body: JSON.stringify(params),
  });

  const json = (await res.json()) as ImageEditResponse & { __httpStatus?: number };
  console.log(`[响应] HTTP ${res.status}`);
  console.log(JSON.stringify(json, null, 2));
  json.__httpStatus = res.status;
  return json;
}

async function editImageMultipart(params: ImageEditRequest): Promise<ImageEditResponse> {
  const url = `${API_BASE}/images/edits`;
  console.log(`\n[请求] POST ${url} (multipart/form-data)`);
  console.log("[参数]", JSON.stringify(params, null, 2));

  const form = new FormData();
  form.append("model", params.model);
  form.append("prompt", params.prompt);
  if (params.n !== undefined) form.append("n", String(params.n));
  if (params.size) form.append("size", params.size);
  if (params.response_format) form.append("response_format", params.response_format);

  if (params.image) {
    const asset = await buildAssetFile(params.image, "image.png");
    form.append("image", asset.file, asset.fileName);
  }
  if (params.mask) {
    const asset = await buildAssetFile(params.mask, "mask.png");
    form.append("mask", asset.file, asset.fileName);
  }

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${API_KEY}`,
    },
    body: form,
  });

  const json = (await res.json()) as ImageEditResponse & { __httpStatus?: number };
  console.log(`[响应] HTTP ${res.status}`);
  console.log(JSON.stringify(json, null, 2));
  json.__httpStatus = res.status;
  return json;
}

function stripDataUrlPrefix(value: string): string {
  const marker = ";base64,";
  const markerIndex = value.indexOf(marker);
  if (value.startsWith("data:") && markerIndex !== -1) {
    return value.slice(markerIndex + marker.length);
  }
  return value;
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
      images.push({ b64_json: stripDataUrlPrefix(b64.trim()).replace(/\s/g, "") });
    }

    for (const value of Object.values(obj)) {
      if (value && typeof value === "object") queue.push(value);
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
  const images = collectImagesFromUnknown(response);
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
      continue;
    }

    if (item.b64_json) {
      const fileName = `${prefix}_${Date.now()}_${i}.png`;
      const filePath = join(OUTPUT_DIR, fileName);
      writeFileSync(filePath, Buffer.from(item.b64_json, "base64"));
      console.log(`[保存] base64 图片 -> ${filePath}`);
    }
  }
}

async function resolveAsset(input?: string): Promise<string | undefined> {
  if (!input) return undefined;
  if (input.startsWith("http://") || input.startsWith("https://")) {
    return input;
  }

  const absPath = resolve(input);
  if (!existsSync(absPath)) {
    throw new Error(`文件不存在: ${absPath}`);
  }
  console.log(`\n[本地文件] 检测到本地文件，上传到 COS: ${absPath}`);
  return uploadFile(absPath);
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

async function testDefault(): Promise<void> {
  console.log("\n========== 测试: huobao provider 图像编辑 ==========");
  const response = await editImageByTransport(
    {
      model: "nano-banana-2",
      prompt: "把小鸭子放在女人的T恤上面",
      image: "https://v3.fal.media/files/penguin/XoW0qavfF-ahg-jX4BMyL_image.webp",
      n: 1,
      size: "1024x1024",
      response_format: "url",
    },
    "auto",
  );
  await saveResults(response, "huobao_edit");
}

async function testCustom(): Promise<void> {
  const args = process.argv.slice(3);
  if (args.length === 0) {
    console.error("用法: ... custom <prompt> [--model <name>] [--prompt-file <path>] [--image <url|path>] [--mask <url|path>]");
    console.error("      或: ... custom --prompt-file <path> [--model <name>] [--image <url|path>] [--mask <url|path>]");
    console.error("      [--n <1-10>] [--size <256x256|512x512|1024x1024>] [--format <url|b64_json>]");
    console.error("      [--transport <auto|json|multipart>]");
    process.exit(1);
  }

  let model = "nano-banana-2";
  let promptFile: string | undefined;
  let imageInput: string | undefined;
  let maskInput: string | undefined;
  let n = 1;
  let size: ImageSize = "1024x1024";
  let responseFormat: ResponseFormat = "url";
  let transport: Transport = "auto";
  const promptTokens: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--model" || arg === "-m") {
      model = args[++i];
    } else if (arg === "--prompt-file" || arg === "-p") {
      promptFile = args[++i];
    } else if (arg === "--image" || arg === "-i") {
      imageInput = args[++i];
    } else if (arg === "--mask") {
      maskInput = args[++i];
    } else if (arg === "--n") {
      n = Number(args[++i]);
    } else if (arg === "--size" || arg === "-s") {
      size = args[++i] as ImageSize;
    } else if (arg === "--format" || arg === "-f") {
      responseFormat = args[++i] as ResponseFormat;
    } else if (arg === "--transport" || arg === "-t") {
      transport = args[++i] as Transport;
    } else if (!arg.startsWith("-")) {
      promptTokens.push(arg);
    }
  }

  const prompt = promptFile ? readPromptFile(promptFile) : promptTokens.join(" ").trim();
  if (!prompt) {
    throw new Error("必须提供 prompt");
  }
  if (!Number.isInteger(n) || n < 1 || n > 10) {
    throw new Error("参数 n 必须是 1 到 10 的整数");
  }
  if (!["256x256", "512x512", "1024x1024"].includes(size)) {
    throw new Error("参数 size 只能是 256x256、512x512、1024x1024");
  }
  if (!["url", "b64_json"].includes(responseFormat)) {
    throw new Error("参数 format 只能是 url 或 b64_json");
  }
  if (!["auto", "json", "multipart"].includes(transport)) {
    throw new Error("参数 transport 只能是 auto、json 或 multipart");
  }

  const shouldSendMultipart =
    transport === "multipart" || (transport === "auto" && (imageInput !== undefined || maskInput !== undefined));
  const image = shouldSendMultipart ? imageInput : await resolveAsset(imageInput);
  const mask = shouldSendMultipart ? maskInput : await resolveAsset(maskInput);

  console.log("\n========== 测试: 自定义图像编辑 ==========");
  const response = await editImageByTransport(
    {
      model,
      prompt,
      image,
      mask,
      n,
      size,
      response_format: responseFormat,
    },
    transport,
  );
  await saveResults(response, "huobao_edit_custom");
}

const testMap: Record<string, () => Promise<void>> = {
  default: testDefault,
  custom: testCustom,
};

const mode = process.argv[2] ?? "default";
const fn = testMap[mode];
if (!fn) {
  console.error(`未知模式: ${mode}`);
  console.error(`可用模式: ${Object.keys(testMap).join(", ")}`);
  process.exit(1);
}

fn().catch((err) => {
  console.error("执行失败:", err);
  process.exit(1);
});
