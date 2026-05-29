import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { postApi } from "./common.ts";
import { uploadFile } from "./cos-upload.ts";

// ---------- 类型定义 ----------
interface IdentifyFaceByIdRequest {
  video_id: string;
  video_url?: never;
}

interface IdentifyFaceByUrlRequest {
  video_id?: never;
  video_url: string;
}

type IdentifyFaceRequest = IdentifyFaceByIdRequest | IdentifyFaceByUrlRequest;

const API_PATH = "/videos/identify-face";

async function identifyFace(params: IdentifyFaceRequest) {
  const result = await postApi(API_PATH, params as unknown as Record<string, unknown>);
  return result;
}

// ---------- 测试用例 ----------

// 测试1: 通过 video_id 识别人脸（需替换为实际生成的视频ID）
async function testByVideoId() {
  console.log("\n========== 人脸识别 测试1: 通过 video_id ==========");
  const videoId = process.argv[3];
  if (!videoId) {
    console.error("请提供 video_id 参数");
    console.error("用法: node --experimental-strip-types src/identify-face.ts byid <video_id>");
    process.exit(1);
  }
  await identifyFace({ video_id: videoId });
}

// 测试2: 通过 video_url 识别人脸（需替换为实际视频URL）
async function testByVideoUrl() {
  console.log("\n========== 人脸识别 测试2: 通过 video_url ==========");
  const videoUrl = process.argv[3];
  if (!videoUrl) {
    console.error("请提供 video_url 参数");
    console.error("用法: node --experimental-strip-types src/identify-face.ts byurl <video_url>");
    process.exit(1);
  }
  await identifyFace({ video_url: videoUrl });
}

// 测试3: 通过本地视频文件（Base64）识别人脸
async function testByLocalFile() {
  console.log("\n========== 人脸识别 测试3: 本地视频 Base64 ==========");
  const filePath = process.argv[3] || "test_kouxing.mp4";
  const absPath = resolve(import.meta.dirname ?? ".", "..", filePath);
  const buffer = readFileSync(absPath);
  const base64 = buffer.toString("base64");
  console.log(`[视频] 加载本地文件: ${absPath} (${(buffer.length / 1024 / 1024).toFixed(2)} MB)`);
  await identifyFace({ video_url: base64 });
}

// 测试4: 上传本地视频到 COS，再用 URL 识别人脸
async function testByCosUpload() {
  console.log("\n========== 人脸识别 测试4: 上传COS后识别 ==========");
  const filePath = process.argv[3] || "test_kouxing.mp4";
  const url = await uploadFile(filePath);
  console.log(`\n使用 COS URL 调用人脸识别...`);
  await identifyFace({ video_url: url });
}

// ---------- 主流程 ----------
async function main() {
  const testName = process.argv[2];

  switch (testName) {
    case "byid":
      await testByVideoId();
      break;
    case "byurl":
      await testByVideoUrl();
      break;
    case "file":
      await testByLocalFile();
      break;
    case "cos":
      await testByCosUpload();
      break;
    default:
      console.log("用法: node --experimental-strip-types src/identify-face.ts <test> <value>");
      console.log("可选 test:");
      console.log("  byid  <video_id>    通过可灵生成的视频ID识别人脸");
      console.log("  byurl <video_url>   通过视频URL识别人脸");
      console.log("  file  [file_path]   通过本地视频Base64识别人脸 (默认: test_kouxing.mp4)");
      console.log("  cos   [file_path]   先上传COS再用URL识别人脸 (默认: test_kouxing.mp4)");
  }
}

main().catch((err) => {
  console.error("执行出错:", err);
  process.exit(1);
});
