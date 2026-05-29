import { postApi, getApi } from "./common.ts";
import { uploadFile } from "./cos-upload.ts";

// ---------- 类型定义 ----------
interface CustomVoiceRequest {
  voice_name: string;
  voice_url?: string;
  video_id?: string;
  callback_url?: string;
  external_task_id?: string;
}

const API_PATH = "/general/custom-voices";

async function createCustomVoice(params: CustomVoiceRequest) {
  const result = await postApi(API_PATH, params as unknown as Record<string, unknown>);

  // 如果有 task_id，轮询等待完成
  if (result.data?.task_id) {
    console.log(`\n开始轮询任务状态...`);
    const taskId = result.data.task_id;
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 5000));
      const status = await getApi(`${API_PATH}/${taskId}`);
      const st = status.data?.task_status;
      console.log(`  第 ${i + 1} 次查询，状态: ${st}`);
      if (st === "succeed" || st === "failed") {
        console.log(JSON.stringify(status, null, 2));
        return status;
      }
    }
  }
  return result;
}

// ---------- 测试用例 ----------

// 测试1: 通过音频 URL 创建自定义音色
async function testWithUrl() {
  const voiceName = process.argv[3];
  const voiceUrl = process.argv[4];
  if (!voiceName || !voiceUrl) {
    console.error("用法: ... url <voice_name> <voice_url>");
    process.exit(1);
  }

  console.log("\n========== 自定义音色 测试1: 通过URL ==========");
  await createCustomVoice({ voice_name: voiceName, voice_url: voiceUrl });
}

// 测试2: 上传本地音频到 COS 后创建自定义音色
async function testWithLocalFile() {
  const voiceName = process.argv[3];
  const filePath = process.argv[4];
  if (!voiceName || !filePath) {
    console.error("用法: ... file <voice_name> <audio_file>");
    process.exit(1);
  }

  console.log("\n========== 自定义音色 测试2: 本地文件上传COS ==========");
  const url = await uploadFile(filePath);
  console.log(`\n使用 COS URL 创建自定义音色...`);
  await createCustomVoice({ voice_name: voiceName, voice_url: url });
}

// 测试3: 通过历史作品 video_id 创建自定义音色
async function testWithVideoId() {
  const voiceName = process.argv[3];
  const videoId = process.argv[4];
  if (!voiceName || !videoId) {
    console.error("用法: ... videoid <voice_name> <video_id>");
    process.exit(1);
  }

  console.log("\n========== 自定义音色 测试3: 通过 video_id ==========");
  await createCustomVoice({ voice_name: voiceName, video_id: videoId });
}

// ---------- 主流程 ----------
async function main() {
  const testName = process.argv[2];

  switch (testName) {
    case "url":
      await testWithUrl();
      break;
    case "file":
      await testWithLocalFile();
      break;
    case "videoid":
      await testWithVideoId();
      break;
    default:
      console.log("用法: node --experimental-strip-types src/custom-voice.ts <test> <args...>");
      console.log("");
      console.log("可选 test:");
      console.log("  url     <voice_name> <voice_url>    通过音频URL创建");
      console.log("  file    <voice_name> <audio_file>   本地文件上传COS后创建");
      console.log("  videoid <voice_name> <video_id>     通过历史作品ID创建");
      console.log("");
      console.log("支持音频格式: .mp3 / .wav / .mp4 / .mov");
      console.log("要求: 人声干净无杂音，仅一种人声，时长 5~30 秒");
  }
}

main().catch((err) => {
  console.error("执行出错:", err);
  process.exit(1);
});
