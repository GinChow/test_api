import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { postApi, waitForCompletion, downloadVideos } from "./common.ts";
import { uploadFile } from "./cos-upload.ts";

// ---------- 类型定义 ----------
interface FaceChooseItem {
  face_id: string;
  audio_id?: string;
  sound_file?: string;
  sound_start_time: number;
  sound_end_time: number;
  sound_insert_time: number;
  sound_volume: number;
  original_audio_volume: number;
}

interface LipSyncRequest {
  session_id: string;
  face_choose: FaceChooseItem[];
  external_task_id?: string;
  callback_url?: string;
}

const API_PATH = "/videos/advanced-lip-sync";

async function createLipSync(params: LipSyncRequest) {
  const result = await postApi(API_PATH, params as unknown as Record<string, unknown>);
  if (result.data?.task_id) {
    const final = await waitForCompletion(API_PATH, result.data.task_id);
    await downloadVideos(final, "lipsync");
  }
  return result;
}

// ---------- 工具函数 ----------
function loadAudioAsBase64(filePath: string): string {
  const absPath = resolve(import.meta.dirname ?? ".", "..", filePath);
  const buffer = readFileSync(absPath);
  const base64 = buffer.toString("base64");
  console.log(`[音频] 加载本地文件: ${absPath} (${(buffer.length / 1024).toFixed(1)} KB)`);
  return base64;
}

async function loadAudioAsCosUrl(filePath: string): Promise<string> {
  return await uploadFile(filePath);
}

// ---------- 测试用例 ----------

// 测试1: 使用 audio_id（需提供 session_id、face_id、audio_id）
async function testWithAudioId() {
  const sessionId = process.argv[3];
  const faceId = process.argv[4];
  const audioId = process.argv[5];
  if (!sessionId || !faceId || !audioId) {
    console.error("用法: ... audioid <session_id> <face_id> <audio_id>");
    process.exit(1);
  }

  console.log("\n========== 对口型 测试1: 使用 audio_id ==========");
  await createLipSync({
    session_id: sessionId,
    face_choose: [
      {
        face_id: faceId,
        audio_id: audioId,
        sound_start_time: 0,
        sound_end_time: 5000,
        sound_insert_time: 0,
        sound_volume: 1,
        original_audio_volume: 1,
      },
    ],
  });
}

// 测试2: 使用本地音频文件 Base64（需提供 session_id、face_id、音频文件路径）
async function testWithLocalAudio() {
  const sessionId = process.argv[3];
  const faceId = process.argv[4];
  const audioFile = process.argv[5];
  if (!sessionId || !faceId || !audioFile) {
    console.error("用法: ... file <session_id> <face_id> <audio_file>");
    process.exit(1);
  }

  console.log("\n========== 对口型 测试2: 本地音频 Base64 ==========");
  const base64 = loadAudioAsBase64(audioFile);
  await createLipSync({
    session_id: sessionId,
    face_choose: [
      {
        face_id: faceId,
        sound_file: base64,
        sound_start_time: 0,
        sound_end_time: 5000,
        sound_insert_time: 0,
        sound_volume: 1,
        original_audio_volume: 1,
      },
    ],
  });
}

// 测试3: 上传音频到 COS 后使用 URL（需提供 session_id、face_id、音频文件路径）
async function testWithCosAudio() {
  const sessionId = process.argv[3];
  const faceId = process.argv[4];
  const audioFile = process.argv[5];
  if (!sessionId || !faceId || !audioFile) {
    console.error("用法: ... cos <session_id> <face_id> <audio_file>");
    process.exit(1);
  }

  console.log("\n========== 对口型 测试3: 上传COS音频URL ==========");
  const url = await loadAudioAsCosUrl(audioFile);
  console.log(`\n使用 COS URL 调用对口型...`);
  await createLipSync({
    session_id: sessionId,
    face_choose: [
      {
        face_id: faceId,
        sound_file: url,
        sound_start_time: 0,
        sound_end_time: 5000,
        sound_insert_time: 0,
        sound_volume: 1,
        original_audio_volume: 1,
      },
    ],
  });
}

// ---------- 主流程 ----------
async function main() {
  const testName = process.argv[2];

  switch (testName) {
    case "audioid":
      await testWithAudioId();
      break;
    case "file":
      await testWithLocalAudio();
      break;
    case "cos":
      await testWithCosAudio();
      break;
    default:
      console.log("用法: node --experimental-strip-types src/lip-sync.ts <test> <args...>");
      console.log("");
      console.log("可选 test:");
      console.log("  audioid <session_id> <face_id> <audio_id>     使用已有的 audio_id");
      console.log("  file    <session_id> <face_id> <audio_file>   本地音频 Base64");
      console.log("  cos     <session_id> <face_id> <audio_file>   上传COS后用URL");
      console.log("");
      console.log("参数说明:");
      console.log("  session_id  人脸识别接口返回的会话ID");
      console.log("  face_id     人脸识别接口返回的人脸ID");
      console.log("  audio_id    试听接口生成的音频ID");
      console.log("  audio_file  本地音频文件路径 (.mp3/.wav/.m4a)");
  }
}

main().catch((err) => {
  console.error("执行出错:", err);
  process.exit(1);
});
