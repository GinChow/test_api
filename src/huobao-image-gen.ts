import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from "node:fs";
import { resolve, join } from "node:path";
import { uploadFile } from "./cos-upload.ts";

// ---------- 读取 .env ----------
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
    // .env 文件不存在也没关系
  }
}
loadEnv();

// ---------- 配置 ----------
const API_BASE = "https://api.chatfire.site/v1";
const API_KEY = process.env.CHATFIRE_API_KEY;

if (!API_KEY) {
  console.error("请在 .env 文件中设置 CHATFIRE_API_KEY");
  process.exit(1);
}

// ---------- 类型定义 ----------
type Model = "nano-banana-2" | "nano-banana" | "gemini-2.5-flash-image" | "gemini-2.5-flash-image-preview" | "nano-banana-pro" | "nano-banana-pro_4k";
type Size = "1x1" | "3x4" | "4x3" | "16x9" | "9x16";

interface ImageGenRequest {
  model: Model;
  prompt: string;
  image?: string[];
  size: Size;
}

interface ImageGenResponse {
  [key: string]: unknown;
}

// ---------- 输出目录 ----------
const OUTPUT_DIR = resolve(import.meta.dirname ?? ".", "../output");

// ---------- API 请求 ----------
async function generateImage(params: ImageGenRequest): Promise<ImageGenResponse> {
  const url = `${API_BASE}/images/generations`;
  console.log(`\n[请求] POST ${url}`);
  console.log("[参数]", JSON.stringify(params, null, 2));

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${API_KEY}`,
    },
    body: JSON.stringify(params),
  });

  const json = (await res.json()) as ImageGenResponse;
  console.log(`[响应] HTTP ${res.status}`);
  console.log(JSON.stringify(json, null, 2));
  return json;
}

// ---------- 下载图片 ----------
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

async function saveResults(response: ImageGenResponse, prefix: string): Promise<void> {
  // OpenAI 兼容格式: response.data[].url 或 response.data[].b64_json
  const data = response.data as Array<{ url?: string; b64_json?: string }> | undefined;
  if (!data || !Array.isArray(data) || data.length === 0) {
    console.log("[保存] 响应中没有找到图片数据，跳过下载");
    return;
  }

  if (!existsSync(OUTPUT_DIR)) {
    mkdirSync(OUTPUT_DIR, { recursive: true });
  }

  for (let i = 0; i < data.length; i++) {
    const item = data[i];
    if (item.url) {
      const ext = item.url.includes(".png") ? "png" : "webp";
      const fileName = `${prefix}_${Date.now()}_${i}.${ext}`;
      await downloadImage(item.url, join(OUTPUT_DIR, fileName));
    } else if (item.b64_json) {
      const fileName = `${prefix}_${Date.now()}_${i}.png`;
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

// ---------- 测试用例 ----------

// 测试1: 纯文本生成图片
async function testTextToImage() {
  console.log("\n========== 测试1: 纯文本生成图片 (nano-banana) ==========");
  const response = await generateImage({
    model: "nano-banana",
    prompt: "一只可爱的橘猫坐在窗台上，窗外是下雨的城市夜景，赛博朋克风格",
    size: "1x1",
  });
  await saveResults(response, "img_text");
}

// 测试2: 带参考图片生成
async function testImageToImage() {
  console.log("\n========== 测试2: 带参考图片生成 (nano-banana) ==========");
  const response = await generateImage({
    model: "nano-banana",
    prompt: "把小鸭子放在女人的T恤上面",
    image: [
      "https://v3.fal.media/files/penguin/XoW0qavfF-ahg-jX4BMyL_image.webp",
      "https://v3.fal.media/files/tiger/bml6YA7DWJXOigadvxk75_image.webp",
    ],
    size: "1x1",
  });
  await saveResults(response, "img_ref");
}

// 测试3: Gemini 模型生成
async function testGeminiImage() {
  console.log("\n========== 测试3: Gemini 图片生成 ==========");
  const response = await generateImage({
    model: "gemini-2.5-flash-image",
    prompt: "一幅水彩画风格的风景画，远处有雪山，近处是开满野花的草地",
    size: "16x9",
  });
  await saveResults(response, "img_gemini");
}

// 测试4: nano-banana-pro 高质量生成
async function testProImage() {
  console.log("\n========== 测试4: Pro 高质量生成 ==========");
  const response = await generateImage({
    model: "nano-banana-pro",
    prompt: "一个精致的日式庭院，有枯山水、石灯笼和盛开的樱花树，摄影级画质",
    size: "4x3",
  });
  await saveResults(response, "img_pro");
}

// 测试5: 自定义参数生成
async function testCustomImage() {
  // 解析命令行参数: custom <prompt> [options]
  const args = process.argv.slice(3);
  if (args.length === 0) {
    console.error("用法: ... custom <prompt> [--model <name>] [--prompt-file <path>] [--size <size>] [--image <url> ...]");
    console.error("      或: ... custom --prompt-file <path> [--model <name>] [--size <size>] [--image <url> ...]");
    console.error("");
    console.error("选项:");
    console.error("  --model, -m   模型名称 (默认: nano-banana)");
    console.error("                可选: nano-banana, nano-banana-2, gemini-2.5-flash-image,");
    console.error("                      gemini-2.5-flash-image-preview, nano-banana-pro, nano-banana-pro_4k");
    console.error("  --prompt-file, -p  从 UTF-8 文本文件读取 prompt");
    console.error("  --size, -s    图片尺寸 (默认: 1x1)");
    console.error("                可选: 1x1, 3x4, 4x3, 16x9, 9x16");
    console.error("  --image, -i   参考图片URL或本地文件路径（本地文件会自动上传到COS），可多次指定");
    process.exit(1);
  }

  let prompt = "";
  let promptFile: string | undefined;
  let model: Model = "nano-banana";
  let size: Size = "1x1";
  const images: string[] = [];
  const promptTokens: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--model" || arg === "-m") {
      model = args[++i] as Model;
    } else if (arg === "--prompt-file" || arg === "-p") {
      promptFile = args[++i];
    } else if (arg === "--size" || arg === "-s") {
      size = args[++i] as Size;
    } else if (arg === "--image" || arg === "-i") {
      images.push(args[++i]);
    } else if (!arg.startsWith("-")) {
      promptTokens.push(arg);
    }
  }

  prompt = promptFile ? readPromptFile(promptFile) : promptTokens.join(" ").trim();
  if (!prompt) {
    console.error("错误: 必须提供 prompt");
    process.exit(1);
  }

  // 处理图片参数：本地文件自动上传到 COS
  const resolvedImages: string[] = [];
  for (const img of images) {
    if (img.startsWith("http://") || img.startsWith("https://")) {
      resolvedImages.push(img);
    } else {
      // 本地文件，上传到 COS
      const absPath = resolve(img);
      if (!existsSync(absPath)) {
        console.error(`错误: 文件不存在: ${absPath}`);
        process.exit(1);
      }
      console.log(`\n[本地文件] 检测到本地图片，上传到 COS...`);
      const url = await uploadFile(absPath);
      resolvedImages.push(url);
    }
  }

  console.log("\n========== 自定义图片生成 ==========");
  const params: ImageGenRequest = { model, prompt, size };
  if (resolvedImages.length > 0) {
    params.image = resolvedImages;
  }

  const response = await generateImage(params);
  await saveResults(response, "img_custom");
}

// ---------- 入口 ----------
const testMap: Record<string, () => Promise<void>> = {
  text: testTextToImage,
  ref: testImageToImage,
  gemini: testGeminiImage,
  pro: testProImage,
  custom: testCustomImage,
};

const arg = process.argv[2] ?? "text";

if (arg === "all") {
  for (const [name, fn] of Object.entries(testMap)) {
    if (name === "custom") continue;
    try {
      await fn();
    } catch (err) {
      console.error(`[${name}] 测试失败:`, err);
    }
  }
} else {
  const fn = testMap[arg];
  if (!fn) {
    console.error(`未知测试: ${arg}`);
    console.log(`可用: ${Object.keys(testMap).join(", ")}, all, custom`);
    process.exit(1);
  }
  await fn();
}
