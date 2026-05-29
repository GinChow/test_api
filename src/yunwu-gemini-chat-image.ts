import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { resolve, extname, join } from "node:path";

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

type AspectRatio = "1:1" | "3:4" | "4:3" | "16:9" | "9:16";
type ImageSize = "1K" | "2K" | "4K";

interface InlineData {
  mime_type: string;
  data: string;
}

interface Part {
  text?: string;
  inline_data?: InlineData;
}

interface GenerateBody {
  contents: Array<{
    role: "user";
    parts: Part[];
  }>;
  generationConfig: {
    responseModalities: string[];
    imageConfig: {
      aspectRatio: AspectRatio;
      imageSize: ImageSize;
    };
  };
}

interface ApiResponse {
  [key: string]: unknown;
}

const API_KEY = process.env.KLING_API_KEY;
const API_BASE = "https://yunwu.ai/v1beta/models";
const OUTPUT_DIR = resolve(import.meta.dirname ?? ".", "../output");
const REQUEST_TIMEOUT_MS = Number(process.env.YUNWU_TIMEOUT_MS ?? "120000");

if (!API_KEY || API_KEY === "your_api_key_here") {
  console.error("请在 .env 文件中设置 KLING_API_KEY");
  process.exit(1);
}
const AUTH_API_KEY = API_KEY;

function getMimeByExt(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  return "application/octet-stream";
}

function localImageToInlineData(imagePath: string): InlineData {
  const absPath = resolve(imagePath);
  if (!existsSync(absPath)) {
    throw new Error(`图片不存在: ${absPath}`);
  }
  const mimeType = getMimeByExt(absPath);
  const data = readFileSync(absPath).toString("base64");
  return {
    mime_type: mimeType,
    data,
  };
}

async function generate(
  model: string,
  body: GenerateBody,
): Promise<ApiResponse> {
  const url = `${API_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(AUTH_API_KEY)}`;
  const logUrl = `${API_BASE}/${encodeURIComponent(model)}:generateContent?key=***`;
  const logBody: Record<string, unknown> = {
    ...body,
    contents: body.contents.map((c) => ({
      ...c,
      parts: c.parts.map((p) => {
        if (p.inline_data) {
          return {
            inline_data: {
              mime_type: p.inline_data.mime_type,
              data: `[base64 omitted, length=${p.inline_data.data.length}]`,
            },
          };
        }
        return p;
      }),
    })),
  };

  console.log(`\n[请求] POST ${logUrl}`);
  console.log("[参数]", JSON.stringify(logBody, null, 2));
  console.log(`[状态] 等待接口响应中（超时 ${Math.floor(REQUEST_TIMEOUT_MS / 1000)}s）...`);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${AUTH_API_KEY}`,
      },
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
    const inlineData = obj.inline_data as Record<string, unknown> | undefined;
    const inlineDataAlt = obj.inlineData as Record<string, unknown> | undefined;
    const candidate = inlineData ?? inlineDataAlt;

    if (candidate && typeof candidate === "object") {
      const mime = candidate.mime_type ?? candidate.mimeType;
      const data = candidate.data;
      if (typeof mime === "string" && typeof data === "string") {
        result.push({ mime_type: mime, data });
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
    console.log("[保存] 响应中未找到 inline 图片数据");
    return;
  }
  if (!existsSync(OUTPUT_DIR)) {
    mkdirSync(OUTPUT_DIR, { recursive: true });
  }

  for (let i = 0; i < images.length; i++) {
    const ext = extByMime(images[i].mime_type);
    const fileName = `${prefix}_${Date.now()}_${i}.${ext}`;
    const filePath = join(OUTPUT_DIR, fileName);
    writeFileSync(filePath, Buffer.from(images[i].data, "base64"));
    console.log(`[保存] 图片已写入: ${filePath}`);
  }
}

async function testBasic() {
  const model = "gemini-3-pro-image-preview";
  const body: GenerateBody = {
    contents: [
      {
        role: "user",
        parts: [{ text: "请生成一张赛博朋克风格的城市夜景海报，霓虹灯，高对比度，电影感。" }],
      },
    ],
    generationConfig: {
      responseModalities: ["TEXT", "IMAGE"],
      imageConfig: {
        aspectRatio: "9:16",
        imageSize: "1K",
      },
    },
  };

  console.log("\n========== Yunwu Gemini 对话式图片生成: 基础测试 ==========");
  const response = await generate(model, body);
  saveImages(response, "yunwu_gemini_chat_basic");
}

async function testCustom() {
  const args = process.argv.slice(3);
  if (args.length === 0) {
    console.error("用法: ... custom <prompt> [--model <name>] [--image <path>] [--aspect-ratio 1:1|3:4|4:3|16:9|9:16] [--image-size 1K|2K]");
    process.exit(1);
  }

  let model = "gemini-3-pro-image-preview";
  let imagePath: string | undefined;
  let aspectRatio: AspectRatio = "9:16";
  let imageSize: ImageSize = "1K";
  const promptTokens: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--model" || arg === "-m") model = args[++i];
    else if (arg === "--image" || arg === "-i") imagePath = args[++i];
    else if (arg === "--aspect-ratio" || arg === "-a") aspectRatio = args[++i] as AspectRatio;
    else if (arg === "--image-size" || arg === "-s") imageSize = args[++i] as ImageSize;
    else if (!arg.startsWith("-")) promptTokens.push(arg);
  }

  const prompt = promptTokens.join(" ").trim();
  if (!prompt) {
    console.error("错误: 必须提供 prompt");
    process.exit(1);
  }

  const parts: Part[] = [{ text: prompt }];
  if (imagePath) {
    parts.push({ inline_data: localImageToInlineData(imagePath) });
  }

  const body: GenerateBody = {
    contents: [{ role: "user", parts }],
    generationConfig: {
      responseModalities: ["TEXT", "IMAGE"],
      imageConfig: {
        aspectRatio,
        imageSize,
      },
    },
  };

  console.log("\n========== Yunwu Gemini 对话式图片生成: 自定义参数 ==========");
  const response = await generate(model, body);
  saveImages(response, "yunwu_gemini_chat_custom");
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
