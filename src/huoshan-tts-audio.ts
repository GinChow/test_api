import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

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

// 火山「音频生成 HTTP」非流式接口：https://www.volcengine.com/docs
const API_URL = "https://openspeech.bytedance.com/api/v3/tts/create";
const MODEL = "seed-audio-1.0";
const API_KEY = process.env.HUOSHAN_TTS_API_KEY ?? process.env.OPENSPEECH_API_KEY;
const OUTPUT_DIR = resolve(import.meta.dirname ?? ".", "../output");
const REQUEST_TIMEOUT_MS = Number(process.env.HUOSHAN_TTS_TIMEOUT_MS ?? "120000");

const ALLOWED_FORMATS = ["wav", "mp3", "pcm", "ogg_opus"] as const;
const ALLOWED_SAMPLE_RATES = [8000, 16000, 24000, 32000, 44100, 48000];

type AudioFormat = (typeof ALLOWED_FORMATS)[number];

// references 中单条参考资源：speaker / audio_data / audio_url / image_data / image_url 互斥
interface Reference {
  speaker?: string;
  audio_data?: string;
  audio_url?: string;
  image_data?: string;
  image_url?: string;
}

interface AudioConfig {
  format?: AudioFormat;
  sample_rate?: number;
  speech_rate?: number;
  loudness_rate?: number;
  pitch_rate?: number;
}

interface TtsRequest {
  text_prompt: string;
  references?: Reference[];
  audio_config?: AudioConfig;
}

interface TtsResponse {
  code?: number;
  message?: string;
  audio?: string;
  duration?: number;
  original_duration?: number;
  url?: string;
  [key: string]: unknown;
}

if (!API_KEY || API_KEY === "your_api_key_here") {
  console.error("请在 .env 文件中设置 HUOSHAN_TTS_API_KEY（或 OPENSPEECH_API_KEY）");
  process.exit(1);
}

const EXT_TO_MIME: Record<string, string> = {
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".pcm": "audio/L16",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

function fileToBase64(filePath: string): string {
  const buffer = readFileSync(filePath);
  return buffer.toString("base64");
}

function extToFormat(filePath: string): AudioFormat {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".mp3") return "mp3";
  if (ext === ".pcm") return "pcm";
  if (ext === ".ogg" || ext === ".opus") return "ogg_opus";
  return "wav";
}

async function createAudio(params: TtsRequest): Promise<TtsResponse> {
  const body: Record<string, unknown> = {
    model: MODEL,
    text_prompt: params.text_prompt,
    audio_config: params.audio_config ?? { format: "mp3", sample_rate: 48000 },
    watermark: {},
  };
  if (params.references && params.references.length > 0) {
    body.references = params.references;
  }

  const requestId = randomUUID();
  console.log(`\n[请求] POST ${API_URL}`);
  console.log(`[X-Api-Request-Id] ${requestId}`);
  // 参考资源中的 base64 内容很长，打印时做截断
  const bodyForLog = JSON.parse(JSON.stringify(body)) as Record<string, unknown>;
  if (Array.isArray(bodyForLog.references)) {
    bodyForLog.references = (bodyForLog.references as Reference[]).map((ref) => {
      const clone: Reference = { ...ref };
      if (clone.audio_data) clone.audio_data = `<base64 ${clone.audio_data.length} chars>`;
      if (clone.image_data) clone.image_data = `<base64 ${clone.image_data.length} chars>`;
      return clone;
    });
  }
  console.log("[参数]", JSON.stringify(bodyForLog, null, 2));
  console.log(`[状态] 等待接口响应中（超时 ${Math.floor(REQUEST_TIMEOUT_MS / 1000)}s）...`);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let res: Response;
  try {
    res = await fetch(API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Api-Key": API_KEY!,
        "X-Api-Request-Id": requestId,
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

  const logId = res.headers.get("X-Tt-Logid");
  console.log(`[响应] HTTP ${res.status}${logId ? `  X-Tt-Logid: ${logId}` : ""}`);

  const json = (await res.json()) as TtsResponse;
  // audio 字段是超长 base64，打印时隐藏
  const jsonForLog = { ...json };
  if (typeof jsonForLog.audio === "string") {
    jsonForLog.audio = `<base64 ${jsonForLog.audio.length} chars>`;
  }
  console.log(JSON.stringify(jsonForLog, null, 2));

  if (!res.ok) {
    throw new Error(`请求失败: HTTP ${res.status} - ${json.message ?? "未知错误"}`);
  }
  if (typeof json.code === "number" && json.code !== 0 && json.code !== 200) {
    throw new Error(`业务失败: code=${json.code} - ${json.message ?? "未知错误"}`);
  }
  return json;
}

function saveAudio(response: TtsResponse, prefix: string, format: AudioFormat): void {
  if (!response.audio) {
    console.log("[保存] 响应中没有 audio 字段，跳过保存");
    return;
  }
  if (!existsSync(OUTPUT_DIR)) {
    mkdirSync(OUTPUT_DIR, { recursive: true });
  }
  const ext = format === "ogg_opus" ? "ogg" : format;
  const filePath = join(OUTPUT_DIR, `${prefix}_${Date.now()}.${ext}`);
  const buffer = Buffer.from(response.audio, "base64");
  writeFileSync(filePath, buffer);
  console.log(`[保存] -> ${filePath}`);
  console.log(`  文件大小: ${(buffer.length / 1024).toFixed(2)} KB`);
  if (typeof response.original_duration === "number") {
    console.log(`  原始时长(计费): ${response.original_duration}s`);
  }
  if (typeof response.duration === "number") {
    console.log(`  处理后时长: ${response.duration}s`);
  }
  if (response.url) {
    console.log(`  在线地址(2小时有效): ${response.url}`);
  }
}

const DEMO_PROMPT =
  "先是一声手机震动的声音，环境中持续的鸟鸣声。音乐以马林巴为主奏乐器，加入合成器lead、电贝斯、打击乐，整体情绪紧张悬疑。" +
  "男子1（中青年男性，台湾口音，嗓音低沉，浑厚）用严肃语气说道：“钟sir，你是什么时候被收买的？”" +
  "男子2（中年男性，台湾口音，嗓音沙哑，成熟）平静无奈的语气说：“既然你都知道了，我也没有什么好隐瞒的。”" +
  "然后出现一阵轻微的汽车行驶声，接着是一声轻微的汽车刹车声，随后是两声高跟鞋走路脚步声。";

// 纯文本（提示词）生成音频
async function testBasic() {
  console.log("\n========== 火山 音频生成HTTP 纯文本基础测试 ==========");
  const response = await createAudio({
    text_prompt: DEMO_PROMPT,
    audio_config: { format: "mp3", sample_rate: 48000, pitch_rate: 0, speech_rate: 0, loudness_rate: 0 },
  });
  saveAudio(response, "huoshan_tts_basic", "mp3");
}

// 通过音色ID（speaker）合成指定音色的语音
async function testSpeaker() {
  const speaker = process.argv[3] ?? process.env.HUOSHAN_TTS_SPEAKER;
  if (!speaker) {
    console.error("用法: ... speaker <speaker_id> [text]");
    console.error("或在 .env 设置 HUOSHAN_TTS_SPEAKER");
    process.exit(1);
  }
  const text = process.argv.slice(4).join(" ").trim() || "你好，这是一段使用指定音色合成的测试语音。";
  console.log("\n========== 火山 音频生成HTTP 指定音色(speaker)测试 ==========");
  const response = await createAudio({
    text_prompt: text,
    references: [{ speaker }],
    audio_config: { format: "mp3", sample_rate: 48000 },
  });
  saveAudio(response, "huoshan_tts_speaker", "mp3");
}

function parseInt10(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// 自定义参数：纯文本 / 参考音频 / 参考图片 三种模式
async function testCustom() {
  const args = process.argv.slice(3);
  if (args.length === 0) {
    console.error(
      "用法: ... custom <text_prompt> [选项]\n" +
        "  --speaker <id>          音色ID（与 audio-url/audio-file 互斥）\n" +
        "  --audio-url <url>       参考音频URL，可重复（最多3条，每条<=30s/10MB）\n" +
        "  --audio-file <path>     本地参考音频转base64，可重复（最多3条）\n" +
        "  --image-url <url>       参考图片URL（仅1张，<=10MB，不能与音频混用）\n" +
        "  --image-file <path>     本地参考图片转base64（仅1张）\n" +
        "  --format <wav|mp3|pcm|ogg_opus>  默认 mp3\n" +
        "  --sample-rate <int>     默认 48000，可选 8000/16000/24000/32000/44100/48000\n" +
        "  --speech-rate <int>     语速 [-50,100]，默认 0\n" +
        "  --loudness-rate <int>   音量 [-50,100]，默认 0\n" +
        "  --pitch-rate <int>      音调 [-12,12]，默认 0\n" +
        "提示: 引用参考音频时在 text_prompt 中用 @音频1 @音频2 @音频3 对应上传顺序",
    );
    process.exit(1);
  }

  let format: AudioFormat = "mp3";
  let sampleRate = 48000;
  let speechRate = 0;
  let loudnessRate = 0;
  let pitchRate = 0;
  const references: Reference[] = [];
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--speaker") {
      references.push({ speaker: args[++i] });
    } else if (arg === "--audio-url") {
      references.push({ audio_url: args[++i] });
    } else if (arg === "--audio-file") {
      references.push({ audio_data: fileToBase64(args[++i]) });
    } else if (arg === "--image-url") {
      references.push({ image_url: args[++i] });
    } else if (arg === "--image-file") {
      references.push({ image_data: fileToBase64(args[++i]) });
    } else if (arg === "--format") {
      format = args[++i] as AudioFormat;
    } else if (arg === "--sample-rate") {
      sampleRate = parseInt10(args[++i], 48000);
    } else if (arg === "--speech-rate") {
      speechRate = parseInt10(args[++i], 0);
    } else if (arg === "--loudness-rate") {
      loudnessRate = parseInt10(args[++i], 0);
    } else if (arg === "--pitch-rate") {
      pitchRate = parseInt10(args[++i], 0);
    } else if (!arg.startsWith("-")) {
      positional.push(arg);
    }
  }

  const textPrompt = positional.join(" ").trim();
  if (!textPrompt) {
    console.error("错误: 必须提供 text_prompt");
    process.exit(1);
  }
  if (!ALLOWED_FORMATS.includes(format)) {
    console.error(`错误: format 不在可选值中: ${format}（可选 ${ALLOWED_FORMATS.join(" | ")}）`);
    process.exit(1);
  }
  if (!ALLOWED_SAMPLE_RATES.includes(sampleRate)) {
    console.error(`错误: sample_rate 不在可选值中: ${sampleRate}（可选 ${ALLOWED_SAMPLE_RATES.join(" | ")}）`);
    process.exit(1);
  }

  // 参数互斥与数量校验
  const audioRefs = references.filter((r) => r.speaker || r.audio_url || r.audio_data);
  const imageRefs = references.filter((r) => r.image_url || r.image_data);
  if (audioRefs.length > 0 && imageRefs.length > 0) {
    console.error("错误: 参考图片不能与参考音频/音色混用");
    process.exit(1);
  }
  if (audioRefs.length > 3) {
    console.error("错误: 最多支持 3 条参考音频");
    process.exit(1);
  }
  if (imageRefs.length > 1) {
    console.error("错误: 仅支持 1 张参考图片");
    process.exit(1);
  }

  console.log("\n========== 火山 音频生成HTTP 自定义参数测试 ==========");
  const response = await createAudio({
    text_prompt: textPrompt,
    references: references.length > 0 ? references : undefined,
    audio_config: {
      format,
      sample_rate: sampleRate,
      speech_rate: speechRate,
      loudness_rate: loudnessRate,
      pitch_rate: pitchRate,
    },
  });
  saveAudio(response, "huoshan_tts_custom", format);
}

const testMap: Record<string, () => Promise<void>> = {
  basic: testBasic,
  speaker: testSpeaker,
  custom: testCustom,
};

const testName = process.argv[2] ?? "basic";
const runner = testMap[testName];

if (!runner) {
  console.error(`未知测试: ${testName}`);
  console.log("可用: basic | speaker | custom");
  process.exit(1);
}

runner().catch((err) => {
  console.error("执行出错:", err);
  process.exit(1);
});
