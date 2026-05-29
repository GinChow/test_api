import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { postApi, getApi, waitForCompletion, downloadVideos } from "./common.ts";
import type { CameraControl, MultiPromptItem } from "./common.ts";
import { uploadFile } from "./cos-upload.ts";

// ---------- 加载图片（小文件用 Base64，大文件上传 COS） ----------
const MAX_BASE64_SIZE = 5 * 1024 * 1024; // 5MB 阈值

function loadImageAsBase64(filePath: string): string {
  const absPath = resolve(import.meta.dirname ?? ".", "..", filePath);
  const buffer = readFileSync(absPath);
  const base64 = buffer.toString("base64");
  console.log(`[图片] 加载本地文件: ${absPath} (${(buffer.length / 1024).toFixed(1)} KB)`);
  return base64;
}

async function loadImage(filePath: string): Promise<string> {
  const absPath = resolve(import.meta.dirname ?? ".", "..", filePath);
  const size = statSync(absPath).size;
  if (size > MAX_BASE64_SIZE) {
    console.log(`[图片] 文件较大 (${(size / 1024 / 1024).toFixed(2)} MB)，上传到 COS...`);
    return await uploadFile(filePath);
  }
  return loadImageAsBase64(filePath);
}

// ---------- 类型定义 ----------
interface Trajectory {
  x: number;
  y: number;
}

interface DynamicMask {
  mask: string;
  trajectories: Trajectory[];
}

interface VoiceItem {
  voice_id: string;
}

interface Image2VideoRequest {
  model_name: string;
  image: string;
  image_tail?: string;
  prompt?: string;
  negative_prompt?: string;
  voice_list?: VoiceItem[];
  sound?: string;
  cfg_scale?: number;
  mode: string;
  static_mask?: string;
  multi_shot?: boolean;
  shot_type?: string;
  multi_prompt?: MultiPromptItem[];
  dynamic_masks?: DynamicMask[];
  camera_control?: CameraControl;
  duration: string;
  watermark_info?: { enabled: boolean };
  callback_url?: string;
  external_task_id?: string;
}

const QUERY_PATH = "/videos/image2video";

async function createAndWait(params: Image2VideoRequest, prefix: string) {
  const result = await postApi(QUERY_PATH, params as unknown as Record<string, unknown>);
  if (result.data?.task_id) {
    const final = await waitForCompletion(QUERY_PATH, result.data.task_id);
    await downloadVideos(final, prefix);
  }
}

// ---------- 测试用例 ----------
const LOCAL_IMAGE = "test.webp";
const PROMPT = "连绵起伏的山脉延伸至天际，山峰高耸入云，云雾在半山腰缭绕翻滚，镜头缓缓升起展现宏伟的山川全貌";

// 测试1: 基础图生视频
async function testBasicImage2Video() {
  console.log("\n========== 图生视频 测试1: 基础图生视频 ==========");
  const imageBase64 = loadImageAsBase64(LOCAL_IMAGE);
  await createAndWait({
    model_name: "kling-v3",
    image: imageBase64,
    prompt: PROMPT,
    negative_prompt: "模糊，低质量",
    cfg_scale: 0.5,
    mode: "std",
    sound: "on",
    duration: "5",
  }, "i2v_basic");
}

// 测试2: 带摄像机控制的图生视频
async function testImage2VideoWithCamera() {
  console.log("\n========== 图生视频 测试2: 带摄像机控制 ==========");
  const imageBase64 = loadImageAsBase64(LOCAL_IMAGE);
  await createAndWait({
    model_name: "kling-v3",
    image: imageBase64,
    prompt: PROMPT,
    mode: "std",
    sound: "on",
    duration: "5",
    camera_control: {
      type: "simple",
      config: {
        horizontal: 0,
        vertical: 1.0,
        pan: 0,
        tilt: 0,
        roll: 0,
        zoom: 0,
      },
    },
  }, "i2v_camera");
}

// 测试3: 带动态笔刷的图生视频
async function testImage2VideoWithDynamicMask() {
  console.log("\n========== 图生视频 测试3: 动态笔刷 ==========");
  const imageBase64 = loadImageAsBase64(LOCAL_IMAGE);
  await createAndWait({
    model_name: "kling-v3",
    image: imageBase64,
    prompt: PROMPT,
    mode: "std",
    sound: "on",
    duration: "5",
    dynamic_masks: [
      {
        mask: imageBase64,
        trajectories: [
          { x: 0, y: 0 },
          { x: 1, y: 1 },
        ],
      },
    ],
  }, "i2v_dynmask");
}

// 测试4: 带尾帧控制的图生视频（首尾帧）
async function testImage2VideoWithTailFrame() {
  console.log("\n========== 图生视频 测试4: 尾帧控制 ==========");
  const imageBase64 = loadImageAsBase64(LOCAL_IMAGE);
  await createAndWait({
    model_name: "kling-v3",
    image: imageBase64,
    image_tail: imageBase64,
    prompt: PROMPT,
    mode: "std",
    sound: "on",
    duration: "5",
  }, "i2v_tailframe");
}

// 测试5: 自定义参数图生视频
async function testCustomImage2Video() {
  // 解析命令行参数: custom <image> [options]
  const args = process.argv.slice(3);
  if (args.length === 0) {
    console.error("用法: ... custom <image_path> [--prompt <text>] [--model <name>] [--mode std|pro] [--duration 5|10] [--sound on|off] [--negative <text>] [--cfg <number>]");
    process.exit(1);
  }

  const imagePath = args[0];
  let prompt = "";
  let model = "kling-v3";
  let mode = "pro";
  let duration = "5";
  let sound = "on";
  let negativePrompt = "";
  let cfgScale: number | undefined;
  const voiceIds: string[] = [];

  for (let i = 1; i < args.length; i++) {
    switch (args[i]) {
      case "--prompt": case "-p": prompt = args[++i]; break;
      case "--model": case "-m": model = args[++i]; break;
      case "--mode": mode = args[++i]; break;
      case "--duration": case "-d": duration = args[++i]; break;
      case "--sound": case "-s": sound = args[++i]; break;
      case "--negative": case "-n": negativePrompt = args[++i]; break;
      case "--cfg": cfgScale = parseFloat(args[++i]); break;
      case "--voice": case "-v": voiceIds.push(args[++i]); break;
    }
  }

  console.log("\n========== 图生视频 自定义参数 ==========");
  console.log(`  图片: ${imagePath}`);
  console.log(`  模型: ${model}, 模式: ${mode}, 时长: ${duration}s, 声音: ${sound}`);
  if (prompt) console.log(`  prompt: ${prompt}`);
  if (negativePrompt) console.log(`  negative: ${negativePrompt}`);
  if (voiceIds.length > 0) console.log(`  voice_list: ${voiceIds.join(", ")}`);

  const imageData = await loadImage(imagePath);
  const params: Image2VideoRequest = {
    model_name: model,
    image: imageData,
    prompt: prompt || undefined,
    negative_prompt: negativePrompt || undefined,
    cfg_scale: cfgScale,
    mode,
    sound,
    duration,
  };

  if (voiceIds.length > 0) {
    params.voice_list = voiceIds.map((id) => ({ voice_id: id }));
  }

  await createAndWait(params, "i2v_custom");
}

// ---------- 主流程 ----------
async function main() {
  const testName = process.argv[2];

  switch (testName) {
    case "basic":
      await testBasicImage2Video();
      break;
    case "camera":
      await testImage2VideoWithCamera();
      break;
    case "dynmask":
      await testImage2VideoWithDynamicMask();
      break;
    case "tailframe":
      await testImage2VideoWithTailFrame();
      break;
    case "custom":
      await testCustomImage2Video();
      break;
    case "query": {
      const taskId = process.argv[3];
      if (!taskId) {
        console.error("用法: ... query <task_id>");
        process.exit(1);
      }
      console.log(`\n========== 查询图生视频任务: ${taskId} ==========`);
      const result = await getApi(`${QUERY_PATH}/${taskId}`);
      if (result.data?.task_status === "succeed") {
        await downloadVideos(result, "i2v_query");
      }
      break;
    }
    case "all":
      await testBasicImage2Video();
      await testImage2VideoWithCamera();
      await testImage2VideoWithDynamicMask();
      await testImage2VideoWithTailFrame();
      break;
    default:
      console.log("用法: node --experimental-strip-types src/image2video.ts <test>");
      console.log("可选 test: basic | camera | dynmask | tailframe | custom | query | all");
      console.log("");
      console.log("custom 用法:");
      console.log("  ... custom <image_path> [options]");
      console.log("  --prompt, -p   <text>      正向提示词");
      console.log("  --model, -m    <name>      模型 (默认: kling-v3)");
      console.log("  --mode         std|pro     模式 (默认: std)");
      console.log("  --duration, -d 5|10        时长秒数 (默认: 5)");
      console.log("  --sound, -s    on|off      声音 (默认: on)");
      console.log("  --negative, -n <text>      负向提示词");
      console.log("  --cfg          <number>    自由度 (0~1)");
      console.log("  --voice, -v    <voice_id>  自定义音色ID (可多次指定，最多2个)");
      console.log("");
      console.log("query 用法:");
      console.log("  ... query <task_id>        查询任务状态，完成后自动下载");
      if (!testName) {
        console.log("\n未指定测试，默认运行 basic...\n");
        await testBasicImage2Video();
      }
  }
}

main().catch((err) => {
  console.error("执行出错:", err);
  process.exit(1);
});
