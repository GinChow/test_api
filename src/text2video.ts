import { postApi, waitForCompletion, downloadVideos } from "./common.ts";
import type { CameraControl, MultiPromptItem } from "./common.ts";

// ---------- 类型定义 ----------
interface Text2VideoRequest {
  model_name: string;
  prompt?: string;
  multi_shot: boolean;
  shot_type?: string;
  multi_prompt?: MultiPromptItem[];
  negative_prompt?: string;
  cfg_scale?: number;
  mode: string;
  sound?: string;
  camera_control?: CameraControl;
  aspect_ratio?: string;
  duration: string;
  watermark_info?: { enabled: boolean };
  callback_url?: string;
  external_task_id?: string;
}

const QUERY_PATH = "/videos/text2video";

async function createAndWait(params: Text2VideoRequest, prefix: string) {
  const result = await postApi(QUERY_PATH, params as unknown as Record<string, unknown>);
  if (result.data?.task_id) {
    const final = await waitForCompletion(QUERY_PATH, result.data.task_id);
    await downloadVideos(final, prefix);
  }
}

// ---------- 测试用例 ----------
async function testBasicText2Video() {
  console.log("\n========== 测试1: 基础文生视频 ==========");
  await createAndWait({
    model_name: "kling-v3",
    prompt: "一只金色的猫咪在阳光下的花园里悠闲地散步，画面温暖柔和",
    multi_shot: false,
    negative_prompt: "模糊，低质量",
    cfg_scale: 0.5,
    mode: "std",
    sound: "on",
    aspect_ratio: "16:9",
    duration: "3",
  }, "t2v_basic");
}

async function testWithCameraControl() {
  console.log("\n========== 测试2: 带摄像机控制 ==========");
  await createAndWait({
    model_name: "kling-v3",
    prompt: "城市天际线的日落景色，高楼大厦的轮廓在夕阳下显得格外壮观",
    multi_shot: false,
    mode: "std",
    duration: "3",
    aspect_ratio: "16:9",
    camera_control: {
      type: "simple",
      config: {
        horizontal: 1.0,
        vertical: 0,
        pan: 0,
        tilt: 0,
        roll: 0,
        zoom: 0,
      },
    },
  }, "t2v_camera");
}

async function testMultiShot() {
  console.log("\n========== 测试3: 多镜头视频 ==========");
  await createAndWait({
    model_name: "kling-v1",
    prompt: "",
    multi_shot: true,
    shot_type: "customize",
    multi_prompt: [
      { index: 1, prompt: "一个人走在海边沙滩上", duration: "3" },
      { index: 2, prompt: "镜头切换到海面上的日落", duration: "2" },
    ],
    mode: "std",
    duration: "5",
    aspect_ratio: "16:9",
  }, "t2v_multishot");
}

// ---------- 主流程 ----------
async function main() {
  const testName = process.argv[2];

  switch (testName) {
    case "basic":
      await testBasicText2Video();
      break;
    case "camera":
      await testWithCameraControl();
      break;
    case "multishot":
      await testMultiShot();
      break;
    case "all":
      await testBasicText2Video();
      await testWithCameraControl();
      await testMultiShot();
      break;
    default:
      console.log("用法: node --experimental-strip-types src/text2video.ts <test>");
      console.log("可选 test: basic | camera | multishot | all");
      if (!testName) {
        console.log("\n未指定测试，默认运行 basic...\n");
        await testBasicText2Video();
      }
  }
}

main().catch((err) => {
  console.error("执行出错:", err);
  process.exit(1);
});
