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

type ImageSize = "1024x1024" | "1536x1024" | "1024x1536";

interface ImageGenerationRequest {
  model: "gpt-image-2-all";
  size?: ImageSize;
  n?: number;
  prompt: string;
  image?: string[];
}

interface ImageGenerationResponse {
  created?: number;
  data?: Array<{
    revised_prompt?: string;
    url?: string;
    b64_json?: string;
  }>;
  [key: string]: unknown;
}

const API_URL = "https://yunwu.ai/v1/images/generations";
const API_KEY = process.env.YUNWU_API_KEY ?? process.env.KLING_API_KEY;
const OUTPUT_DIR = resolve(import.meta.dirname ?? ".", "../output");
const REQUEST_TIMEOUT_MS = Number(process.env.YUNWU_TIMEOUT_MS ?? "120000");
const ALLOWED_SIZES: ImageSize[] = ["1024x1024", "1536x1024", "1024x1536"];

if (!API_KEY || API_KEY === "your_api_key_here") {
  console.error("请在 .env 文件中设置 YUNWU_API_KEY 或 KLING_API_KEY");
  process.exit(1);
}

function validateRequest(params: ImageGenerationRequest): void {
  if (!params.prompt.trim()) {
    throw new Error("prompt 不能为空");
  }

  if (params.size && !ALLOWED_SIZES.includes(params.size)) {
    throw new Error(`size 只能是: ${ALLOWED_SIZES.join(", ")}`);
  }

  if (params.n !== undefined && (!Number.isInteger(params.n) || params.n < 1)) {
    throw new Error("n 必须是大于等于 1 的整数");
  }

  if (params.image !== undefined) {
    if (!Array.isArray(params.image)) {
      throw new Error("image 必须是图片 URL 数组");
    }
    if (params.image.length > 5) {
      throw new Error("image 最多可传 5 张");
    }
    for (const imageUrl of params.image) {
      if (!/^https?:\/\//.test(imageUrl)) {
        throw new Error(`image 只支持 http/https URL: ${imageUrl}`);
      }
    }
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

function extFromUrl(url: string): string {
  const pathname = new URL(url).pathname.toLowerCase();
  if (pathname.endsWith(".png")) return "png";
  if (pathname.endsWith(".jpg") || pathname.endsWith(".jpeg")) return "jpg";
  if (pathname.endsWith(".webp")) return "webp";
  return "webp";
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

async function saveResults(response: ImageGenerationResponse, prefix: string): Promise<void> {
  const data = response.data;
  if (!Array.isArray(data) || data.length === 0) {
    console.log("[保存] 响应中没有找到 data 图片数组，跳过保存");
    return;
  }

  if (!existsSync(OUTPUT_DIR)) {
    mkdirSync(OUTPUT_DIR, { recursive: true });
  }

  for (let i = 0; i < data.length; i++) {
    const item = data[i];
    if (item.url) {
      const fileName = `${prefix}_${Date.now()}_${i}.${extFromUrl(item.url)}`;
      await downloadImage(item.url, join(OUTPUT_DIR, fileName));
    } else if (item.b64_json) {
      const fileName = `${prefix}_${Date.now()}_${i}.png`;
      const filePath = join(OUTPUT_DIR, fileName);
      writeFileSync(filePath, Buffer.from(item.b64_json, "base64"));
      console.log(`[保存] base64 图片 -> ${filePath}`);
    } else {
      console.log(`[保存] data[${i}] 未包含 url 或 b64_json，跳过`);
    }
  }
}

async function testBasic() {
  console.log("\n========== Yunwu gpt-image-2-all 图片生成: 基础测试 ==========");
  const params: ImageGenerationRequest = {
    model: "gpt-image-2-all",
    size: "1024x1024",
    n: 1,
    prompt: "将他们合并在一起",
    image: [
      "https://imageproxy.zhongzhuan.chat/api/proxy/image/c42f4361295d6d70e3228498855c5814.png",
      "https://imageproxy.zhongzhuan.chat/api/proxy/image/5b718c199e90b1fbbe06e7db9d88ebab.jpg",
    ],
  };

  const response = await generateImage(params);
  await saveResults(response, "yunwu_gpt_image_2_all_basic");
}

async function testCustom() {
  const args = process.argv.slice(3);
  if (args.length === 0) {
    console.error("用法: ... custom <prompt> [--size 1024x1024|1536x1024|1024x1536] [--n <count>] [--image <url> ...]");
    process.exit(1);
  }

  let size: ImageSize = "1024x1024";
  let n = 1;
  const images: string[] = [];
  const promptTokens: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--size" || arg === "-s") size = args[++i] as ImageSize;
    else if (arg === "--n") n = Number(args[++i]);
    else if (arg === "--image" || arg === "-i") images.push(args[++i]);
    else if (!arg.startsWith("-")) promptTokens.push(arg);
  }

  const prompt = promptTokens.join(" ").trim();
  const params: ImageGenerationRequest = {
    model: "gpt-image-2-all",
    size,
    n,
    prompt,
  };
  if (images.length > 0) {
    params.image = images;
  }

  console.log("\n========== Yunwu gpt-image-2-all 图片生成: 自定义参数 ==========");
  const response = await generateImage(params);
  await saveResults(response, "yunwu_gpt_image_2_all_custom");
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
