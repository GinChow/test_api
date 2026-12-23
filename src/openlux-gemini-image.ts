import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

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

// OpenLux 中转站 Gemini 图片生成接口（Nano Banana 系列，v1beta 原生协议）
// 2026-11-21 Claude
// 文档：OpenLux「图片生成」POST /v1beta/models/{modeName}:generateContent
// 官方：https://ai.google.dev/gemini-api/docs/image-generation?hl=zh-cn
// 请求体与 Google 官方 generateContent 保持一致：
//   - contents[].parts[]：text / inlineData { mimeType, data }（图生图、多图参考）
//   - generationConfig.responseModalities：["IMAGE"] 或 ["TEXT", "IMAGE"]
//   - generationConfig.imageConfig：{ aspectRatio, imageSize }（imageSize 仅 gemini-3 系列支持）
//   - tools：[{ google_search: {} }]（gemini-3 系列支持搜索接地）
// OpenLux 额外字段：顶层 response_format="url" 时返回图片 URL，不填默认 base64（inlineData）。
// 鉴权：Authorization: Bearer <key>，或 query ?key=<key>。
// 文档里的响应示例（resp_example）是占位符。实测 response_format=url 时图片在 parts[].fileData { mimeType, fileUri }，URL 为 7 天有效的签名链接。

export type ImageModel =
  | "gemini-2.5-flash-image"
  | "gemini-2.5-flash-image-preview"
  | "gemini-3-pro-image-preview"
  | "gemini-3.1-flash-image"
  | "gemini-3-pro-image"
  | "gemini-3.1-flash-image-preview";
export type Modality = "TEXT" | "IMAGE";
export type AuthMode = "bearer" | "key";
export type Mode = "basic" | "base64" | "pro" | "edit" | "custom";

export interface Part {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: { mimeType: string; data: string };
  fileData?: { mimeType?: string; fileUri: string };
}

export interface Content {
  role?: "user" | "model";
  parts: Part[];
}

export interface ImageConfig {
  aspectRatio?: string;
  imageSize?: string;
}

export interface GenerateImageRequest {
  contents: Content[];
  generationConfig?: {
    responseModalities?: Modality[];
    imageConfig?: ImageConfig;
    temperature?: number;
    thinkingConfig?: { includeThoughts?: boolean };
  };
  tools?: Array<Record<string, unknown>>;
  response_format?: "url";
}

export interface GenerateImageResponse {
  candidates?: Array<{ content?: Content; finishReason?: string; [key: string]: unknown }>;
  usageMetadata?: Record<string, unknown>;
  modelVersion?: string;
  responseId?: string;
  promptFeedback?: { blockReason?: string; [key: string]: unknown };
  error?: { code?: number; message?: string; status?: string };
  message?: string;
  [key: string]: unknown;
}

export interface BuildOptions {
  prompt: string;
  model?: ImageModel;
  // 本地路径或 http(s) URL，会被转为 inlineData
  images?: string[];
  modalities?: Modality[];
  aspectRatio?: string;
  imageSize?: string;
  responseFormat?: "url" | "base64";
  search?: boolean;
  includeThoughts?: boolean;
  temperature?: number;
}

export interface Config {
  apiBase: string;
  apiKey: string;
  timeout: number;
  auth: AuthMode;
}

// 从响应中提取出的图片：base64 或 URL 二选一
export interface ExtractedImage {
  mimeType?: string;
  base64?: string;
  url?: string;
  thought: boolean;
}

export const MODELS: ImageModel[] = [
  "gemini-2.5-flash-image",
  "gemini-2.5-flash-image-preview",
  "gemini-3-pro-image-preview",
  "gemini-3-pro-image",
  "gemini-3.1-flash-image-preview",
  "gemini-3.1-flash-image",
];
// 实测：gemini-2.5-flash-image-preview 在当前 key 上返回 404 No available channel，默认改用正式版
export const DEFAULT_MODEL: ImageModel = "gemini-2.5-flash-image";
// 官方通用宽高比；gemini-3.1-flash-image 额外支持超宽/超长比例
const COMMON_RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"];
const EXTRA_RATIOS_31 = ["1:4", "4:1", "1:8", "8:1"];
// 官方要求大写 K（如 "2K"），小写会被拒绝
const IMAGE_SIZES = ["512", "1K", "2K", "4K"];
const DOC_PROMPT =
  "Hi, can you create a 3d rendered image of a pig with wings and a top hat flying over a happy futuristic scifi city with lots of greenery?";
const OUTPUT_DIR = resolve(import.meta.dirname ?? ".", "../output");
const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".heic": "image/heic",
  ".heif": "image/heif",
};
const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/heif": "heif",
};

// 校验参数，与官方约束保持一致；未知模型只提示不拦截，便于试探网关支持范围
export function validateOptions(options: BuildOptions): void {
  const model = options.model ?? DEFAULT_MODEL;
  if (!options.prompt.trim()) throw new Error("prompt 不能为空");
  if (!MODELS.includes(model)) console.warn(`[提示] ${model} 不在文档列出的模型中（${MODELS.join(", ")}）`);
  const isGemini3 = model.startsWith("gemini-3");
  if (options.aspectRatio) {
    const allowed = model.startsWith("gemini-3.1-flash-image") ? [...COMMON_RATIOS, ...EXTRA_RATIOS_31] : COMMON_RATIOS;
    if (!allowed.includes(options.aspectRatio)) {
      throw new Error(`aspectRatio 只能是: ${allowed.join(", ")}（当前: ${options.aspectRatio}）`);
    }
  }
  if (options.imageSize) {
    if (!IMAGE_SIZES.includes(options.imageSize)) {
      throw new Error(`imageSize 只能是: ${IMAGE_SIZES.join(", ")}，K 必须大写（当前: ${options.imageSize}）`);
    }
    if (!isGemini3) console.warn(`[提示] imageSize 仅 gemini-3 系列支持，${model} 固定输出约 1024px，可能忽略或报错`);
    if (options.imageSize === "512" && !model.startsWith("gemini-3.1-flash-image")) {
      console.warn("[提示] imageSize=512 仅 gemini-3.1-flash-image 支持");
    }
  }
  if (options.search && !isGemini3) console.warn(`[提示] google_search 接地仅 gemini-3 系列支持，${model} 可能报错`);
  if (options.modalities) {
    if (options.modalities.length === 0 || options.modalities.some((m) => m !== "TEXT" && m !== "IMAGE")) {
      throw new Error("responseModalities 只能由 TEXT / IMAGE 组成且不能为空");
    }
    if (!options.modalities.includes("IMAGE")) console.warn("[提示] responseModalities 不含 IMAGE，将不会返回图片");
  }
  if (options.temperature !== undefined && (options.temperature < 0 || options.temperature > 2)) {
    throw new Error("temperature 必须在 0 到 2 之间");
  }
  // 官方：gemini-2.5-flash-image 最多 3 张参考图，gemini-3 系列最多 14 张
  const maxImages = isGemini3 ? 14 : 3;
  if ((options.images?.length ?? 0) > maxImages) {
    console.warn(`[提示] ${model} 官方建议最多 ${maxImages} 张参考图（当前 ${options.images!.length}）`);
  }
}

export function mimeOf(filePath: string): string {
  const mime = MIME_BY_EXT[extname(filePath).toLowerCase()];
  if (!mime) throw new Error(`不支持的图片格式: ${filePath}（支持 ${Object.keys(MIME_BY_EXT).join(" ")}）`);
  return mime;
}

// 把本地图片或远程 URL 转为官方 inlineData
export async function toInlineData(input: string, timeout: number): Promise<Part> {
  if (/^https?:\/\//i.test(input)) {
    const res = await fetch(input, { signal: AbortSignal.timeout(timeout) });
    if (!res.ok) throw new Error(`下载参考图失败: HTTP ${res.status} ${input}`);
    const mimeType = res.headers.get("content-type")?.split(";")[0].trim() || "image/png";
    return { inlineData: { mimeType, data: Buffer.from(await res.arrayBuffer()).toString("base64") } };
  }
  const absPath = resolve(input);
  if (!existsSync(absPath)) throw new Error(`参考图不存在: ${absPath}`);
  return { inlineData: { mimeType: mimeOf(absPath), data: readFileSync(absPath).toString("base64") } };
}

// 按官方格式组装请求体；官方示例中图片放在文本之后
export async function buildRequest(options: BuildOptions, timeout = 60000): Promise<GenerateImageRequest> {
  validateOptions(options);
  const parts: Part[] = [{ text: options.prompt }];
  for (const image of options.images ?? []) parts.push(await toInlineData(image, timeout));

  const imageConfig: ImageConfig = {};
  if (options.aspectRatio) imageConfig.aspectRatio = options.aspectRatio;
  if (options.imageSize) imageConfig.imageSize = options.imageSize;

  const generationConfig: NonNullable<GenerateImageRequest["generationConfig"]> = {
    responseModalities: options.modalities ?? ["IMAGE"],
  };
  if (Object.keys(imageConfig).length > 0) generationConfig.imageConfig = imageConfig;
  if (options.temperature !== undefined) generationConfig.temperature = options.temperature;
  if (options.includeThoughts) generationConfig.thinkingConfig = { includeThoughts: true };

  const body: GenerateImageRequest = { contents: [{ role: "user", parts }], generationConfig };
  if (options.search) body.tools = [{ google_search: {} }];
  // OpenLux 扩展字段：仅显式要求 url 时才传，不传即默认 base64
  if (options.responseFormat === "url") body.response_format = "url";
  return body;
}

export function buildUrl(model: string, config: Config, masked = false): string {
  const url = new URL(`${config.apiBase.replace(/\/$/, "")}/${encodeURIComponent(model)}:generateContent`);
  if (config.auth === "key") url.searchParams.set("key", masked ? "***" : config.apiKey);
  return url.toString();
}

// 日志里把 base64 替换为长度，避免刷屏
export function redactBody<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (key, v) =>
      key === "data" && typeof v === "string" && v.length > 200 && !/^https?:\/\//.test(v) ? `[base64 已省略，长度 ${v.length}]` : v,
    ),
  ) as T;
}

export async function generateImage(model: string, body: GenerateImageRequest, config: Config): Promise<GenerateImageResponse> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (config.auth === "bearer") headers.Authorization = `Bearer ${config.apiKey}`;

  console.log(`\n[请求] POST ${buildUrl(model, config, true)}`);
  console.log("[请求体]", JSON.stringify(redactBody(body), null, 2));
  console.log(`[状态] 等待生成（超时 ${Math.floor(config.timeout / 1000)}s）...`);

  const startedAt = Date.now();
  let res: Response;
  let rawText: string;
  try {
    // 超时覆盖整个请求和响应体读取
    const signal = AbortSignal.timeout(config.timeout);
    res = await fetch(buildUrl(model, config), { method: "POST", headers, body: JSON.stringify(body), signal });
    rawText = await res.text();
  } catch (err) {
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw new Error(`请求超时: 超过 ${Math.floor(config.timeout / 1000)}s 未完成`);
    }
    throw err;
  }
  console.log(`[响应] HTTP ${res.status}，耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);

  let json: GenerateImageResponse | undefined;
  try {
    json = JSON.parse(rawText) as GenerateImageResponse;
  } catch {
    // 非 JSON 响应在下面统一报错
  }
  if (!res.ok) {
    const message = json?.error?.message ?? json?.message ?? rawText.slice(0, 500);
    throw new Error(`请求失败: HTTP ${res.status} - ${message}`);
  }
  if (!json) throw new Error(`响应不是合法 JSON: ${rawText.slice(0, 500)}`);
  return json;
}

// 从响应中提取图片：兼容 inlineData / inline_data（base64 或网关塞入的 URL）、fileData.fileUri、文本中的 markdown 图片链接
export function extractImages(response: GenerateImageResponse): ExtractedImage[] {
  const images: ExtractedImage[] = [];
  for (const candidate of response.candidates ?? []) {
    for (const rawPart of candidate.content?.parts ?? []) {
      const part = rawPart as Part & { inline_data?: { mime_type?: string; data?: string }; file_data?: { file_uri?: string } };
      const thought = part.thought === true;
      const inline = part.inlineData ?? (part.inline_data ? { mimeType: part.inline_data.mime_type ?? "", data: part.inline_data.data ?? "" } : undefined);
      if (inline?.data) {
        if (/^https?:\/\//i.test(inline.data)) images.push({ mimeType: inline.mimeType || undefined, url: inline.data, thought });
        else images.push({ mimeType: inline.mimeType || undefined, base64: inline.data, thought });
      }
      const fileUri = part.fileData?.fileUri ?? part.file_data?.file_uri;
      if (fileUri) images.push({ mimeType: part.fileData?.mimeType, url: fileUri, thought });
      if (typeof part.text === "string" && !thought) {
        for (const match of part.text.matchAll(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g)) images.push({ url: match[1], thought });
      }
    }
  }
  return images;
}

export function extractText(response: GenerateImageResponse): string {
  return (response.candidates ?? [])
    .flatMap((c) => c.content?.parts ?? [])
    .filter((p) => typeof p.text === "string" && !p.thought)
    .map((p) => p.text)
    .join("");
}

function extOf(mimeType: string | undefined, url?: string): string {
  if (mimeType && EXT_BY_MIME[mimeType]) return EXT_BY_MIME[mimeType];
  const fromUrl = url ? extname(new URL(url).pathname).slice(1).toLowerCase() : "";
  return fromUrl || "png";
}

// 保存图片：base64 直接落盘，URL 下载后落盘；思考阶段的中间图加 _thought 后缀
export async function saveImages(images: ExtractedImage[], prefix: string, outputDir: string, timeout: number): Promise<string[]> {
  mkdirSync(outputDir, { recursive: true });
  const saved: string[] = [];
  for (const [i, image] of images.entries()) {
    let buffer: Buffer;
    let mimeType = image.mimeType;
    if (image.base64) {
      buffer = Buffer.from(image.base64, "base64");
    } else {
      const res = await fetch(image.url!, { signal: AbortSignal.timeout(timeout) });
      if (!res.ok) throw new Error(`下载图片失败: HTTP ${res.status} ${image.url}`);
      buffer = Buffer.from(await res.arrayBuffer());
      mimeType ??= res.headers.get("content-type")?.split(";")[0].trim();
    }
    const filePath = join(outputDir, `${prefix}_${i + 1}${image.thought ? "_thought" : ""}.${extOf(mimeType, image.url)}`);
    writeFileSync(filePath, buffer);
    saved.push(filePath);
    console.log(`[保存] 图片 ${i + 1}${image.url ? `（URL: ${image.url}）` : ""} -> ${filePath}`);
  }
  return saved;
}

// 预设用例，对应文档示例和官方典型用法
export function presetOptions(mode: Exclude<Mode, "custom">): BuildOptions {
  switch (mode) {
    case "basic":
      // 与 OpenLux 文档请求体示例完全一致
      return { prompt: DOC_PROMPT, model: DEFAULT_MODEL, modalities: ["IMAGE"], responseFormat: "url" };
    case "base64":
      // 不传 response_format，验证默认 base64 返回
      return { prompt: DOC_PROMPT, model: "gemini-2.5-flash-image", modalities: ["TEXT", "IMAGE"], aspectRatio: "16:9" };
    case "pro":
      // gemini-3 Pro：imageConfig 指定比例与分辨率
      return {
        prompt: "A photorealistic close-up portrait of an elderly Japanese ceramicist inspecting a freshly glazed tea bowl, warm soft window light, 85mm lens.",
        model: "gemini-3-pro-image",
        modalities: ["TEXT", "IMAGE"],
        aspectRatio: "3:4",
        imageSize: "2K",
        responseFormat: "url",
      };
    case "edit":
      // 图生图：本地参考图转 inlineData
      return {
        prompt: "把这张图改成吉卜力风格的水彩插画，保持构图和主体不变。",
        model: "gemini-3.1-flash-image",
        images: [resolve(import.meta.dirname ?? ".", "../xiaohu1.jpeg")],
        modalities: ["IMAGE"],
        aspectRatio: "1:1",
        imageSize: "1K",
        responseFormat: "url",
      };
  }
}

const USAGE = `用法: node --experimental-strip-types src/openlux-gemini-image.ts <mode> [参数]
模式:
  basic    文档示例：${DEFAULT_MODEL}，仅 IMAGE，response_format=url
  base64   不传 response_format，验证默认 base64 返回（gemini-2.5-flash-image，16:9）
  pro      gemini-3-pro-image，3:4 / 2K
  edit     gemini-3.1-flash-image 图生图（默认参考图 xiaohu1.jpeg）
  custom   自定义：custom <prompt> [参数]
参数（各模式均可覆盖预设）:
  -m, --model <name>          ${MODELS.join(" / ")}
  -p, --prompt-file <path>    从文件读取 prompt
  -i, --image <path|url>      参考图，可重复传多张
  -a, --aspect-ratio <r>      ${[...COMMON_RATIOS, ...EXTRA_RATIOS_31].join(" ")}
  -s, --image-size <s>        ${IMAGE_SIZES.join(" / ")}（gemini-3 系列）
      --modalities <list>     IMAGE 或 TEXT,IMAGE
      --url / --base64        返回 URL 或默认 base64
      --search                tools 加 google_search（gemini-3 系列）
      --include-thoughts      thinkingConfig.includeThoughts=true（gemini-3 系列）
      --temperature <0-2>
      --auth bearer|key       鉴权方式（默认 bearer）
      --dry-run               只打印请求，不调用接口`;

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      model: { type: "string", short: "m" },
      "prompt-file": { type: "string", short: "p" },
      image: { type: "string", short: "i", multiple: true },
      "aspect-ratio": { type: "string", short: "a" },
      "image-size": { type: "string", short: "s" },
      modalities: { type: "string" },
      url: { type: "boolean" },
      base64: { type: "boolean" },
      search: { type: "boolean" },
      "include-thoughts": { type: "boolean" },
      temperature: { type: "string" },
      auth: { type: "string" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [mode = "basic", ...promptTokens] = positionals as [Mode?, ...string[]];
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (!["basic", "base64", "pro", "edit", "custom"].includes(mode)) throw new Error(`未知模式: ${mode}\n${USAGE}`);

  const auth = (values.auth ?? "bearer") as AuthMode;
  if (auth !== "bearer" && auth !== "key") throw new Error("--auth 只能是 bearer 或 key");
  const apiKey = process.env.OPENLUX_API_KEY ?? "";
  if (!values["dry-run"] && (!apiKey || apiKey === "your_api_key_here")) throw new Error("请在 .env 文件中设置 OPENLUX_API_KEY");
  const config: Config = {
    apiBase: process.env.OPENLUX_GEMINI_API_BASE ?? "https://api.openlux.ai/v1beta/models",
    apiKey,
    timeout: Number(process.env.OPENLUX_TIMEOUT_MS ?? "300000"),
    auth,
  };

  const options: BuildOptions = mode === "custom" ? { prompt: "", model: DEFAULT_MODEL } : presetOptions(mode);
  const promptFromArgs = values["prompt-file"] ? readFileSync(resolve(values["prompt-file"]), "utf-8").trim() : promptTokens.join(" ").trim();
  if (promptFromArgs) options.prompt = promptFromArgs;
  if (values.model) options.model = values.model as ImageModel;
  if (values.image) options.images = values.image;
  if (values["aspect-ratio"]) options.aspectRatio = values["aspect-ratio"];
  if (values["image-size"]) options.imageSize = values["image-size"];
  if (values.modalities) options.modalities = values.modalities.split(",").map((m) => m.trim().toUpperCase()) as Modality[];
  if (values.url && values.base64) throw new Error("--url 与 --base64 不能同时使用");
  if (values.url) options.responseFormat = "url";
  if (values.base64) options.responseFormat = "base64";
  if (values.search) options.search = true;
  if (values["include-thoughts"]) options.includeThoughts = true;
  if (values.temperature !== undefined) options.temperature = Number(values.temperature);
  if (mode === "custom" && !options.prompt) throw new Error(`custom 模式需要 prompt\n${USAGE}`);

  const model = options.model ?? DEFAULT_MODEL;
  console.log(`\n========== OpenLux Gemini 图片生成: ${mode} ==========`);
  const body = await buildRequest(options, config.timeout);
  if (values["dry-run"]) {
    console.log(`[预演] POST ${buildUrl(model, config, true)}`);
    console.log(JSON.stringify(redactBody(body), null, 2));
    return;
  }

  const response = await generateImage(model, body, config);
  const stamp = Date.now();
  const prefix = `openlux_gemini_image_${mode}_${stamp}`;
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const jsonPath = join(OUTPUT_DIR, `${prefix}.json`);
  writeFileSync(jsonPath, JSON.stringify({ request: { url: buildUrl(model, config, true), body: redactBody(body) }, response: redactBody(response) }, null, 2));
  console.log(`[保存] 响应（base64 已省略） -> ${jsonPath}`);

  const candidate = response.candidates?.[0];
  console.log(`  modelVersion: ${response.modelVersion ?? "-"}  finishReason: ${candidate?.finishReason ?? "-"}`);
  if (response.promptFeedback?.blockReason) console.log(`  blockReason: ${response.promptFeedback.blockReason}`);
  if (response.usageMetadata) console.log(`  usage: ${JSON.stringify(response.usageMetadata)}`);
  const text = extractText(response);
  if (text) console.log(`[文本]\n${text}`);

  const images = extractImages(response);
  if (images.length === 0) {
    throw new Error(`响应中没有图片（finishReason=${candidate?.finishReason ?? "-"}），原始响应见 ${jsonPath}`);
  }
  await saveImages(images, prefix, OUTPUT_DIR, config.timeout);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(`\n[错误] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
