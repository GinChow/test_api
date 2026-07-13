import { existsSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { postApi, getApi, downloadVideos } from "./common.ts";
import type { MultiPromptItem } from "./common.ts";

const MAX_INLINE_BYTES = 10 * 1024 * 1024;

interface OmniImageItem {
  image_url: string;
  type?: "first_frame" | "end_frame";
}

interface OmniVideoItem {
  video_url: string;
  refer_type?: "feature" | "base";
  keep_original_sound?: "yes" | "no";
}

interface OmniElementItem {
  element_id: string | number;
}

interface OmniVideoRequest {
  model_name: "kling-video-o1" | "kling-v3-omni";
  multi_shot: boolean;
  shot_type?: "customize" | "intelligence";
  prompt?: string;
  multi_prompt?: MultiPromptItem[];
  negative_prompt?: string;
  sound?: "on" | "off";
  image_list?: OmniImageItem[];
  video_list?: OmniVideoItem[];
  element_list?: OmniElementItem[];
  mode: "std" | "pro";
  aspect_ratio?: "16:9" | "9:16" | "1:1";
  duration: string;
  watermark_info?: { enabled: boolean };
  callback_url?: string;
  external_task_id?: string;
}

const API_PATH = "/videos/omni-video";

function getImageMimeByExt(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".png") return "image/png";
  throw new Error(`不支持的图片格式: ${ext}，仅支持 .jpg/.jpeg/.png`);
}

// 用 sips（macOS 自带）将超大图压缩到目标体积以内，输出临时 jpg 文件
function compressForUpload(absPath: string): { path: string; cleanup: () => void } {
  const target = 5 * 1024 * 1024;
  // 逐级降低最长边与 JPEG 质量，命中目标（≤5MB）即停，尽量保留画质
  const attempts = [
    { dim: 6000, q: 95 },
    { dim: 4096, q: 90 },
    { dim: 3200, q: 85 },
    { dim: 2560, q: 80 },
    { dim: 2048, q: 75 },
  ];
  const outPath = join(tmpdir(), `omni_${Date.now()}_${basename(absPath, extname(absPath))}.jpg`);
  for (const a of attempts) {
    execFileSync(
      "sips",
      ["-Z", String(a.dim), "-s", "format", "jpeg", "-s", "formatOptions", String(a.q), absPath, "--out", outPath],
      { stdio: "ignore" },
    );
    const size = statSync(outPath).size;
    console.log(`  压缩尝试 maxDim=${a.dim} q=${a.q} -> ${(size / 1024 / 1024).toFixed(2)}MB`);
    if (size <= target) break;
  }
  return {
    path: outPath,
    cleanup: () => {
      try {
        unlinkSync(outPath);
      } catch {
        // 临时文件清理失败不影响主流程
      }
    },
  };
}

// 本地图统一上传 COS 并返回可访问 URL：≤10MB 直接传原图（保真），>10MB 先压缩再传
async function localImageToImageUrl(input: string): Promise<string> {
  const absPath = resolve(input);
  const stat = statSync(absPath);
  getImageMimeByExt(absPath);

  // 动态 import：仅在确实需要上传时才加载 COS（避免无需上传的场景被 COS 配置校验阻断）
  const { uploadFile } = await import("./cos-upload.ts");

  if (stat.size <= MAX_INLINE_BYTES) {
    const key = `upload/omni_${Date.now()}_${basename(absPath)}`;
    return await uploadFile(absPath, key);
  }

  console.log(`[压缩] ${absPath} (${(stat.size / 1024 / 1024).toFixed(2)}MB) 超过 10MB，压缩后上传 COS`);
  const { path: compressed, cleanup } = compressForUpload(absPath);
  try {
    const key = `upload/omni_${Date.now()}_${basename(compressed)}`;
    return await uploadFile(compressed, key);
  } finally {
    cleanup();
  }
}

function readPromptFile(input: string): string {
  const absPath = resolve(input);
  if (!existsSync(absPath)) {
    throw new Error(`prompt 文件不存在: ${absPath}`);
  }
  const content = readFileSync(absPath, "utf-8").trim();
  if (!content) {
    throw new Error(`prompt 文件为空: ${absPath}`);
  }
  return content;
}

function validateDuration(body: OmniVideoRequest): void {
  if (!/^\d+$/.test(body.duration)) {
    throw new Error("duration 必须是整数字符串");
  }

  const duration = Number(body.duration);
  const hasBaseVideo = (body.video_list ?? []).some((v) => v.refer_type === "base");
  const hasFirstOrEndFrame = (body.image_list ?? []).some((img) => img.type === "first_frame" || img.type === "end_frame");

  if (body.model_name === "kling-v3-omni") {
    if (duration < 3 || duration > 15) {
      throw new Error("kling-v3-omni 的 duration 必须是 3 到 15 的整数");
    }
    return;
  }

  if (duration < 3 || duration > 10) {
    throw new Error("kling-video-o1 的 duration 必须是 3 到 10 的整数");
  }

  if (!hasBaseVideo && (!body.image_list || hasFirstOrEndFrame) && body.duration !== "5" && body.duration !== "10") {
    throw new Error("kling-video-o1 使用文生视频或首帧图生视频时，duration 仅支持 5 或 10");
  }
}

function validateRequest(body: OmniVideoRequest): void {
  if (body.prompt && body.prompt.length > 2500) {
    throw new Error("prompt 长度不能超过 2500");
  }

  validateDuration(body);

  if (body.multi_shot) {
    if (!body.shot_type) {
      throw new Error("multi_shot=true 时，shot_type 必填");
    }
    if (body.shot_type === "customize") {
      if (!body.multi_prompt || body.multi_prompt.length === 0) {
        throw new Error("multi_shot=true 且 shot_type=customize 时，multi_prompt 至少需要 1 个分镜");
      }
    }
    if (body.shot_type === "intelligence" && (!body.prompt || !body.prompt.trim())) {
      throw new Error("multi_shot=true 且 shot_type=intelligence 时，prompt 不可为空");
    }
  } else if (!body.prompt || !body.prompt.trim()) {
    throw new Error("multi_shot=false 时，prompt 不可为空");
  }

  if (body.multi_prompt) {
    if (body.multi_prompt.length > 6) {
      throw new Error("multi_prompt 最多支持 6 个分镜");
    }
    const totalDuration = Number(body.duration);
    let sum = 0;
    for (let i = 0; i < body.multi_prompt.length; i++) {
      const item = body.multi_prompt[i];
      if (!/^\d+$/.test(item.duration.trim())) {
        throw new Error(`multi_prompt[${i}].duration 必须是整数字符串，例如 \"2\"`);
      }
      const d = Number(item.duration);
      if (item.prompt.length > 512) {
        throw new Error(`multi_prompt[${i}].prompt 长度不能超过 512`);
      }
      if (!Number.isFinite(d) || d < 1) {
        throw new Error(`multi_prompt[${i}].duration 非法，必须 >= 1`);
      }
      if (Number.isFinite(totalDuration) && d > totalDuration) {
        throw new Error(`multi_prompt[${i}].duration 不能大于总时长 ${body.duration}`);
      }
      sum += d;
    }
    if (Number.isFinite(totalDuration) && sum !== totalDuration) {
      throw new Error(`multi_prompt 分镜时长之和(${sum})必须等于 duration(${totalDuration})`);
    }
  }

  if (body.video_list?.some((v) => v.refer_type === "base")) {
    const hasFrame = (body.image_list ?? []).some((img) => img.type === "first_frame" || img.type === "end_frame");
    if (hasFrame) {
      throw new Error("使用 refer_type=base 的视频编辑时，不能同时设置首尾帧图片");
    }
  }

  if ((body.video_list ?? []).length > 1) {
    throw new Error("video_list 至多支持 1 段视频");
  }
  if ((body.video_list ?? []).length > 0 && body.sound === "on") {
    throw new Error("有参考视频时，sound 只能为 off");
  }
  for (let i = 0; i < (body.video_list ?? []).length; i++) {
    if (!body.video_list![i].video_url?.trim()) {
      throw new Error(`video_list[${i}].video_url 不得为空`);
    }
  }

  const imageList = body.image_list ?? [];
  if (imageList.length > 0) {
    for (let i = 0; i < imageList.length; i++) {
      const img = imageList[i];
      if (!img.image_url || !img.image_url.trim()) {
        throw new Error(`image_list[${i}].image_url 不得为空`);
      }
    }

    const hasFirstFrame = imageList.some((x) => x.type === "first_frame");
    const hasEndFrame = imageList.some((x) => x.type === "end_frame");
    if (body.multi_shot && (hasFirstFrame || hasEndFrame)) {
      throw new Error("multi_shot=true 时不支持设置首尾帧");
    }
    if (hasEndFrame && !hasFirstFrame) {
      throw new Error("暂不支持仅尾帧：设置 end_frame 时必须同时设置 first_frame");
    }

    if (body.model_name === "kling-video-o1" && imageList.length > 2 && (hasFirstFrame || hasEndFrame)) {
      throw new Error("kling-video-o1 模型在图片超过 2 张时，不支持设置首尾帧");
    }

    const maxImages = (body.video_list ?? []).length > 0 ? 4 : 7;
    if (imageList.length > maxImages) {
      throw new Error(`当前参数组合下 image_list 最多 ${maxImages} 张，实际 ${imageList.length} 张`);
    }
  }
}

function extractOmniStatus(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const obj = payload as Record<string, unknown>;
  const topLevel = obj.status;
  if (typeof topLevel === "string" && topLevel.trim()) {
    return topLevel.trim();
  }
  const data = obj.data;
  if (data && typeof data === "object") {
    const taskStatus = (data as Record<string, unknown>).task_status;
    if (typeof taskStatus === "string" && taskStatus.trim()) {
      return taskStatus.trim();
    }
  }
  return undefined;
}

function extractOmniError(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const obj = payload as Record<string, unknown>;
  const err = obj.error;
  if (typeof err === "string" && err.trim()) {
    return err.trim();
  }
  const message = obj.message;
  if (typeof message === "string" && message.trim()) {
    return message.trim();
  }
  return undefined;
}

async function waitForOmniCompletion(taskId: string, intervalMs = 10000, maxRetries = 60): Promise<unknown> {
  console.log(`\n开始轮询 Omni 任务状态，间隔 ${intervalMs / 1000}s，最多 ${maxRetries} 次`);
  for (let i = 0; i < maxRetries; i++) {
    await new Promise((r) => setTimeout(r, intervalMs));
    const result = await getApi(`${API_PATH}/${taskId}`) as unknown;
    const status = extractOmniStatus(result);
    console.log(`  第 ${i + 1} 次查询，状态: ${status ?? "unknown"}`);
    if (status === "succeed") {
      return result;
    }
    if (status === "failed") {
      const reason = extractOmniError(result) ?? "未知错误";
      throw new Error(`任务失败: ${reason}`);
    }
  }
  throw new Error("轮询超时，任务未完成");
}

async function createAndWait(params: OmniVideoRequest, prefix: string): Promise<void> {
  validateRequest(params);
  const result = await postApi(API_PATH, params as unknown as Record<string, unknown>);
  const taskId = result.data?.task_id;
  if (!taskId) {
    console.log("[提示] 响应中没有 task_id，无法继续轮询");
    return;
  }
  const finalResult = await waitForOmniCompletion(taskId);
  await downloadVideos(finalResult as Parameters<typeof downloadVideos>[0], prefix);
}

async function testBasic(): Promise<void> {
  console.log("\n========== Yunwu Kling Omni Video: 基础测试 ==========");
  await createAndWait({
    model_name: "kling-video-o1",
    multi_shot: false,
    prompt: "一个人在海边迎着夕阳跳舞，镜头平稳推进，光线温暖细腻",
    negative_prompt: "模糊，低清晰度，畸形肢体",
    mode: "std",
    sound: "on",
    aspect_ratio: "16:9",
    duration: "5",
  }, "yunwu_omni_basic");
}

async function testCustom(): Promise<void> {
  let prompt: string | undefined;
  let promptFile: string | undefined;
  let argStart = 3;
  if (process.argv[3] && !process.argv[3].startsWith("-")) {
    prompt = process.argv[3];
    argStart = 4;
  }

  let model: OmniVideoRequest["model_name"] = "kling-video-o1";
  let mode: OmniVideoRequest["mode"] = "pro";
  let duration = "5";
  let ratio: OmniVideoRequest["aspect_ratio"] = "16:9";
  let sound: OmniVideoRequest["sound"] = "on";
  let watermark = false;
  let multiShot = false;
  let shotType: NonNullable<OmniVideoRequest["shot_type"]> = "customize";
  let manualMultiPrompt: MultiPromptItem[] | undefined;
  let imageList: OmniImageItem[] = [];
  let videoList: OmniVideoItem[] | undefined;

  const args = process.argv.slice(argStart);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const value = args[i + 1];
    if (!value && arg !== "--multishot") break;

    switch (arg) {
      case "--model":
        if (value === "kling-video-o1" || value === "kling-v3-omni") {
          model = value;
          i++;
        }
        break;
      case "--mode":
        if (value === "std" || value === "pro") {
          mode = value;
          i++;
        }
        break;
      case "--duration":
        duration = value;
        i++;
        break;
      case "--ratio":
        if (value === "16:9" || value === "9:16" || value === "1:1") {
          ratio = value;
          i++;
        }
        break;
      case "--sound":
        if (value === "on" || value === "off") {
          sound = value;
          i++;
        }
        break;
      case "--watermark":
        watermark = value === "true";
        i++;
        break;
      case "--prompt-file":
      case "--prompt_file":
      case "-p":
        promptFile = value;
        i++;
        break;
      case "--multishot":
        multiShot = true;
        break;
      case "--shot-type":
      case "--shot_type":
        if (value === "customize" || value === "intelligence") {
          shotType = value;
          i++;
        }
        break;
      case "--multi-prompt":
      case "--multi_prompt":
        try {
          const parsed = JSON.parse(value) as unknown;
          if (!Array.isArray(parsed)) {
            throw new Error("multi_prompt 必须是 JSON 数组");
          }
          manualMultiPrompt = parsed.map((item, index) => {
            if (!item || typeof item !== "object") {
              throw new Error(`multi_prompt[${index}] 必须是对象`);
            }
            const obj = item as Record<string, unknown>;
            const itemIndex = Number(obj.index);
            const itemPrompt = String(obj.prompt ?? "").trim();
            const itemDuration = String(obj.duration ?? "").trim();
            if (!Number.isFinite(itemIndex) || itemIndex <= 0) {
              throw new Error(`multi_prompt[${index}].index 非法`);
            }
            if (!itemPrompt) {
              throw new Error(`multi_prompt[${index}].prompt 不能为空`);
            }
            if (!itemDuration) {
              throw new Error(`multi_prompt[${index}].duration 不能为空`);
            }
            if (!/^\d+$/.test(itemDuration)) {
              throw new Error(`multi_prompt[${index}].duration 必须是整数字符串，例如 \"2\"`);
            }
            return { index: itemIndex, prompt: itemPrompt, duration: itemDuration };
          });
          i++;
        } catch (error) {
          throw new Error(`解析 --multi-prompt 失败: ${error instanceof Error ? error.message : String(error)}`);
        }
        break;
      case "--image-local":
      case "--image_local":
        {
          const localPaths = value.split(",").map((x) => x.trim()).filter(Boolean);
          for (const p of localPaths) {
            imageList.push({ image_url: await localImageToImageUrl(p) });
          }
          i++;
        }
        break;
      case "--first-frame-local":
      case "--first_frame_local":
        imageList.push({ image_url: await localImageToImageUrl(value), type: "first_frame" });
        i++;
        break;
      case "--end-frame-local":
      case "--end_frame_local":
        imageList.push({ image_url: await localImageToImageUrl(value), type: "end_frame" });
        i++;
        break;
      case "--image-list":
      case "--image_list":
        try {
          const parsed = JSON.parse(value) as unknown;
          if (!Array.isArray(parsed)) {
            throw new Error("image_list 必须是 JSON 数组");
          }
          const parsedList = parsed.map((item, index) => {
            if (!item || typeof item !== "object") {
              throw new Error(`image_list[${index}] 必须是对象`);
            }
            const obj = item as Record<string, unknown>;
            const imageUrl = String(obj.image_url ?? "").trim();
            const type = obj.type;
            if (!imageUrl) {
              throw new Error(`image_list[${index}].image_url 不能为空`);
            }
            if (type !== undefined && type !== "first_frame" && type !== "end_frame") {
              throw new Error(`image_list[${index}].type 非法`);
            }
            return { image_url: imageUrl, type: type as OmniImageItem["type"] };
          });
          imageList = imageList.concat(parsedList);
          i++;
        } catch (error) {
          throw new Error(`解析 --image-list 失败: ${error instanceof Error ? error.message : String(error)}`);
        }
        break;
      case "--video-list":
      case "--video_list":
        try {
          const parsed = JSON.parse(value) as unknown;
          if (!Array.isArray(parsed)) {
            throw new Error("video_list 必须是 JSON 数组");
          }
          videoList = parsed.map((item, index) => {
            if (!item || typeof item !== "object") {
              throw new Error(`video_list[${index}] 必须是对象`);
            }
            const obj = item as Record<string, unknown>;
            const videoUrl = String(obj.video_url ?? "").trim();
            const referType = obj.refer_type;
            const keepOriginalSound = obj.keep_original_sound;
            if (!videoUrl) {
              throw new Error(`video_list[${index}].video_url 不能为空`);
            }
            if (referType !== undefined && referType !== "feature" && referType !== "base") {
              throw new Error(`video_list[${index}].refer_type 非法`);
            }
            if (keepOriginalSound !== undefined && keepOriginalSound !== "yes" && keepOriginalSound !== "no") {
              throw new Error(`video_list[${index}].keep_original_sound 非法`);
            }
            return {
              video_url: videoUrl,
              refer_type: referType as OmniVideoItem["refer_type"],
              keep_original_sound: keepOriginalSound as OmniVideoItem["keep_original_sound"],
            };
          });
          i++;
        } catch (error) {
          throw new Error(`解析 --video-list 失败: ${error instanceof Error ? error.message : String(error)}`);
        }
        break;
      default:
        break;
    }
  }

  if (promptFile) {
    prompt = readPromptFile(promptFile);
  }

  if (!prompt && !multiShot) {
    console.error("用法: node --experimental-strip-types src/yunwu-kling-omni-video.ts custom [prompt] [--prompt-file <path>] [--model <kling-video-o1|kling-v3-omni>] [--mode <std|pro>] [--duration <3-15>] [--ratio <16:9|9:16|1:1>] [--sound <on|off>] [--watermark <true|false>] [--multishot] [--shot-type <customize|intelligence>] [--multi-prompt '<json数组>'] [--image-local 'a.jpg,b.png'] [--first-frame-local a.jpg] [--end-frame-local b.jpg] [--image-list '<json数组>'] [--video-list '<json数组>']");
    console.error("      或: node --experimental-strip-types src/yunwu-kling-omni-video.ts custom --prompt-file prompt.txt [options]");
    console.error("示例: --multi-prompt '[{\"index\":1,\"prompt\":\"镜头1\",\"duration\":\"3\"},{\"index\":2,\"prompt\":\"镜头2\",\"duration\":\"2\"}]'");
    return;
  }

  if (!multiShot && manualMultiPrompt && manualMultiPrompt.length > 0) {
    multiShot = true;
  }

  const body: OmniVideoRequest = {
    model_name: model,
    multi_shot: multiShot,
    prompt: multiShot ? (shotType === "intelligence" ? prompt : undefined) : prompt,
    shot_type: multiShot ? shotType : undefined,
    multi_prompt: multiShot && shotType === "customize"
      ? (manualMultiPrompt && manualMultiPrompt.length > 0
          ? manualMultiPrompt
          : [
              { index: 1, prompt: `${prompt ?? "场景" }，第一镜头，远景建立环境`, duration: "3" },
              { index: 2, prompt: `${prompt ?? "场景" }，第二镜头，近景突出主体动作`, duration: "2" },
            ])
      : undefined,
    image_list: imageList.length > 0 ? imageList : undefined,
    video_list: videoList,
    mode,
    sound,
    aspect_ratio: ratio,
    duration,
    watermark_info: { enabled: watermark },
  };

  console.log("\n========== Yunwu Kling Omni Video: 自定义参数测试 ==========");
  await createAndWait(body, "yunwu_omni_custom");
}

async function testQuery(): Promise<void> {
  const taskId = process.argv[3];
  if (!taskId) {
    console.error("用法: node --experimental-strip-types src/yunwu-kling-omni-video.ts query <task_id>");
    return;
  }

  const result = await getApi(`${API_PATH}/${taskId}`);
  await downloadVideos(result, "yunwu_omni_query");
}

async function main(): Promise<void> {
  const cmd = process.argv[2];
  switch (cmd) {
    case "basic":
      await testBasic();
      break;
    case "custom":
      await testCustom();
      break;
    case "query":
      await testQuery();
      break;
    default:
      console.log("用法: node --experimental-strip-types src/yunwu-kling-omni-video.ts <basic|custom|query>");
      console.log("未指定命令，默认运行 basic...\n");
      await testBasic();
  }
}

main().catch((err) => {
  console.error("执行出错:", err);
  process.exit(1);
});
