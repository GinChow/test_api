import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";

// https://docs.volcengine.com/docs/doubao-voice/seed-tts-3-0-http-streaming?lang=zh
// https://docs.volcengine.com/docs/doubao-voice/audio-emotion-tag-inline-best-practices?lang=zh
const envPath = resolve(import.meta.dirname, "../.env");
if (existsSync(envPath)) process.loadEnvFile(envPath);

const API_BASE = "https://voice.cn-beijing.volces.com/api/v3/text-to-speech";
// 豆包语音的模型权限按项目隔离。3.0 可使用独立项目的 Key，旧脚本仍使用原有配置。
const API_KEY_ENV = ["HUOSHAN_SEED_TTS_API_KEY", "HUOSHAN_TTS_API_KEY", "OPENSPEECH_API_KEY"]
  .find((name) => process.env[name]?.trim());
const API_KEY = API_KEY_ENV && process.env[API_KEY_ENV]?.trim();
const DEFAULT_VOICE = process.env.HUOSHAN_SEED_TTS_VOICE_ID ?? "multi_female_tuanzi_v3_uranus_bigtts";
const OUTPUT_DIR = resolve(import.meta.dirname, "../output");
const REQUEST_TIMEOUT_MS = Number(process.env.HUOSHAN_TTS_TIMEOUT_MS ?? 120_000);

// basic 和 inline 保持文案、音色和合成参数一致，只改变标签。
const DEMO_INLINE = "[紧张]你听，门外好像有动静。[surprised]是你呀！[轻笑][开心]快进来，汤刚煮好。";
const DEMO_BASIC = DEMO_INLINE.replace(/\[[^\]]+\]/g, "");

// 两种模式的中文标签也有差异，例如 [恐惧] 和 [害怕]。仅提示，不改写用户输入。
export const TAGS_82 = `happy/开心|commanding/命令|indifferent/冷漠|whispering/耳语|excited/兴奋|pleading/恳求
very low pitch/音高很低|soft/轻柔发声|bored/无聊|reassuring/安抚|low pitch/音高低|shouting/大喊
sad/伤心|sarcastic/讽刺|high pitch/音高高|muttering/咕哝|distressed/心理痛苦|laughing/边笑边说
very high pitch/音高很高|weak/无力|angry/生气|crying/边哭边说|very slow/语速很慢|tired/疲惫
nervous/紧张|disappointed/失望|slow/慢速|in pain/疼痛中说话|fearful/恐惧|hopeless/无望
fast/快速|panting/边喘气边说|panicked/恐慌|desperate/急切无助|very fast/语速很快|trembling/声音颤抖
surprised/惊讶|frustrated/挫败|very quiet/极低音量|stammering/结巴|disgusted/厌恶|worried/担心
quiet/低音量|sympathetic/同情|curious/好奇|embarrassed/尴尬|loud/高音量|serious/严肃
puzzled/疑惑|guilty/愧疚|very loud/极高音量|hurried/急促|confident/自信|thoughtful/若有所思
laughs/笑声|sighs/叹气|chuckles/轻笑|pants/喘息|giggles/咯咯笑|wheezing/喘鸣
whimpers/呜咽|clears throat/清嗓|cries/哭声|coughs/咳嗽|sobs/抽泣|grunts/闷哼
wails/嚎哭|groans/呻吟|screams/尖叫|sniffs/抽鼻子|scoffs/轻蔑哼声|sneezes/打喷嚏
inhales/吸气|smacks lips/咂嘴|inhales deeply/深吸气|clicks tongue/啧舌|gasps/倒吸气|yawns/打哈欠
exhales/呼气|laughing hysterically/失控狂笑|exhales sharply/急促呼气|swallows/吞咽`;

const TAGS_36 = `happy/开心|frustrated/懊恼|excited/兴奋|sarcastic/讽刺|sad/伤心|stammering/结巴
angry/生气|whispering/耳语|nervous/紧张|shouting/大喊|fearful/害怕|muttering/嘟囔
panicked/惊慌|tired/疲惫|surprised/惊讶|crying/哭着说|disgusted/厌恶|trembling/声音发抖
desperate/急切|laughs/笑声|pants/急喘|chuckles/轻笑|wheezing/喘鸣声|giggles/咯咯笑
clears throat/清嗓子|sobs/抽泣|coughs/咳嗽声|scoffs/嗤笑|groans/痛哼|inhales deeply/深吸气
sniffs/吸鼻子|gasps/倒吸气|sneezes/喷嚏声|exhales sharply/急呼气|yawns/打哈欠|sighs/叹气`;

function warnAboutTags(text: string, tags: string) {
  const known = new Set(tags.split(/[|/\n]/));
  if (/[【［]/.test(text)) console.warn("[提示] 标签请用半角方括号，例如 [开心]。");
  const unknown = new Set<string>();
  for (const [raw, name] of text.matchAll(/\[([^\[\]\n]*)\]/g)) {
    if ([...name].length > 100) console.warn("[提示] 超过 100 字符的标签会按普通文本朗读。");
    else if (!known.has(name)) unknown.add(raw);
  }
  if (unknown.size) {
    console.warn(`[提示] 以下内容未列入当前模式的标签表，可能被过滤：${[...unknown].join(" ")}`);
  }
}

const USAGE = `火山 Seed TTS 3.0 单向流式合成
  npm run huoshan:seed-tts:basic
  npm run huoshan:seed-tts:inline
  npm run huoshan:seed-tts:custom -- "[耳语]你听到了吗？[happy]是小猫！[chuckles]"
  npm run huoshan:seed-tts:custom -- --text-file ./script.txt --subtitle

在 .env 配置已开通语音合成大模型 3.0 的项目 Key，音频保存到 output/。
按顺序读取 HUOSHAN_SEED_TTS_API_KEY、HUOSHAN_TTS_API_KEY、OPENSPEECH_API_KEY。
  --voice-id <id>             3.0 音色，默认读取 HUOSHAN_SEED_TTS_VOICE_ID 或使用团子
  --text-file <path>          自定义模式读取 UTF-8 文本，不能同时传入正文
  --language-code <code>      默认 auto
  --fidelity-boost true|false 默认 false 支持 82 种标签，true 支持 36 种
  --list-tags                 显示当前模式的中英文标签，不请求接口
  --no-inline-tag             关闭标签解析，适合含 Markdown 链接的正文
  --instruction <指令>        可重复，如 --instruction "温柔自然"
  --speed <倍数>              0.5 到 2
  --volume <倍数>             0.5 到 2
  --pitch <整数>              -12 到 12，负数示例 --pitch=-2
  --format mp3|pcm|ogg_opus   默认 mp3
  --sample-rate <Hz>          默认 24000，ogg_opus 固定 48000
  --bit-rate <bps>            64000 或 160000，pcm 不传
  --subtitle                  保存服务返回的字词时间戳 JSON
  --dry-run                   仅预览请求，不消耗额度`;

function parseRequest(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      "voice-id": { type: "string", default: DEFAULT_VOICE },
      "text-file": { type: "string" },
      "language-code": { type: "string", default: "auto" },
      "fidelity-boost": { type: "string", default: "false" },
      "list-tags": { type: "boolean" },
      "no-inline-tag": { type: "boolean" },
      instruction: { type: "string", multiple: true },
      speed: { type: "string", default: "1" },
      volume: { type: "string", default: "1" },
      pitch: { type: "string", default: "0" },
      format: { type: "string", default: "mp3" },
      "sample-rate": { type: "string" },
      "bit-rate": { type: "string" },
      subtitle: { type: "boolean" },
      "dry-run": { type: "boolean" },
    },
  });
  if (values.help) return console.log(USAGE);
  const [mode = "basic", ...args] = positionals;
  if (!["basic", "inline", "custom"].includes(mode)) throw new Error(`未知测试 ${mode}，可用 basic | inline | custom`);
  if (!["true", "false"].includes(values["fidelity-boost"])) throw new Error("--fidelity-boost 仅接受 true 或 false");
  const fidelity = values["fidelity-boost"] === "true";
  const tags = fidelity ? TAGS_36 : TAGS_82;
  if (values["list-tags"]) return console.log(tags.replace(/[^|\n/]+/g, "[$&]").replaceAll("|", "  "));

  const file = values["text-file"];
  let text = mode === "basic" ? DEMO_BASIC : DEMO_INLINE;
  if (mode === "custom") {
    if (file !== undefined && args.length) throw new Error("正文和 --text-file 只能选一个");
    text = (file !== undefined ? readFileSync(resolve(file), "utf8") : args.join(" ")).trim();
  } else if (file !== undefined || args.length) {
    throw new Error("请用 custom 模式传入自定义文本");
  }
  if (!text) throw new Error(`请提供待合成文本。\n${USAGE}`);
  if ([...text].length > 10_000) throw new Error("文本最多 10000 个字符");
  if (!values["no-inline-tag"]) warnAboutTags(text, tags);

  const voiceId = values["voice-id"].trim();
  if (!voiceId || voiceId === "." || voiceId === "..") throw new Error("请指定有效的 3.0 音色 ID");
  const format = values.format;
  const sampleRate = Number(values["sample-rate"] ?? (format === "ogg_opus" ? 48000 : 24000));
  const bitRate = Number(values["bit-rate"] ?? 64000);
  if (!["mp3", "pcm", "ogg_opus"].includes(format)) throw new Error("--format 仅支持 mp3、pcm、ogg_opus");
  const rates = format === "ogg_opus" ? [48000] : [8000, 16000, 22050, 24000, 32000, 44100, 48000];
  if (!rates.includes(sampleRate)) throw new Error(`${format} 的采样率仅支持 ${rates.join("/")} Hz`);
  if (format === "pcm" && values["bit-rate"] !== undefined) throw new Error("pcm 不支持 --bit-rate");
  if (![64000, 160000].includes(bitRate)) throw new Error("--bit-rate 仅支持 64000 或 160000");
  if (format === "mp3" && sampleRate === 8000 && bitRate !== 64000) throw new Error("8000 Hz 的 mp3 仅支持 64000 bps");

  const speed = Number(values.speed);
  const volume = Number(values.volume);
  const pitch = Number(values.pitch);
  if (![speed, volume].every(n => n >= 0.5 && n <= 2)) throw new Error("语速和音量倍率必须在 0.5 到 2 之间");
  if (!Number.isInteger(pitch) || Math.abs(pitch) > 12) throw new Error("音高必须是 -12 到 12 之间的整数");

  const body = {
    model_id: "doubao-seed-tts-3.0",
    text,
    language_code: values["language-code"],
    enable_inline_tag: !values["no-inline-tag"],
    enable_subtitle: values.subtitle ?? false,
    voice_settings: { speed, volume, pitch, instructions: values.instruction, fidelity_boost: fidelity },
    output_format: { format, sample_rate: sampleRate, bit_rate: format === "pcm" ? undefined : bitRate },
  };
  return { mode, voiceId, body, dryRun: values["dry-run"] };
}

interface ApiError {
  code?: string;
  message?: string;
  param?: string | null;
  request_id?: string;
}

function describeError(error?: ApiError) {
  const detail = [error?.code, error?.message, error?.param, error?.request_id].filter(Boolean).join(" / ") || "未知错误";
  switch (error?.code) {
    case "forbidden":
    case "model_access_denied":
    case "insufficient_permissions":
      return `${detail}\n[权限] 请在豆包语音控制台切换到 ${API_KEY_ENV} 所属项目，在「开通管理」检查语音合成大模型 3.0 的权限。\n` +
        "若服务已在其他项目开通，可在 .env 中将该项目的 Key 配置为 HUOSHAN_SEED_TTS_API_KEY。";
    case "voice_access_denied":
      return `${detail}\n[权限] 当前项目无权使用此音色，请用 --voice-id 指定已授权的 3.0 音色。`;
    default:
      return detail;
  }
}

// HTTP 分块可能拆开 UTF-8 字符或 JSON 行，也可能一次返回多行。
async function* readLines(stream: NonNullable<Response["body"]>) {
  let pending = "";
  for await (const chunk of stream.pipeThrough(new TextDecoderStream())) {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop()!;
    for (const line of lines) {
      if (line.trim()) yield line;
    }
  }
  if (pending.trim()) yield pending;
}

async function* decodeAudio(stream: NonNullable<Response["body"]>, started: number, alignments: unknown[]) {
  let chunks = 0;
  for await (const line of readLines(stream)) {
    const data = JSON.parse(line);
    switch (data.event) {
      case "ready":
        console.log(`[就绪] session_id=${data.session_id}`);
        break;
      case "audio": {
        // 每片各自包含 Base64 填充，必须解码后再拼接字节。
        if (typeof data.audio !== "string" || !data.audio) {
          throw new Error(`第 ${chunks + 1} 个音频片段无效`);
        }
        const audio = Buffer.from(data.audio, "base64");
        const encoded = audio.toString("base64");
        if (encoded !== data.audio && encoded.replace(/=+$/, "") !== data.audio) {
          throw new Error(`第 ${chunks + 1} 个音频片段无效`);
        }
        if (++chunks === 1) console.log(`[首包音频] ${Date.now() - started} ms`);
        yield audio;
        break;
      }
      case "alignment":
        alignments.push(data);
        break;
      case "error":
        throw new Error(describeError(data.error));
      case "final":
        if (data.is_final !== true || data.reason !== "TTS_STREAM_FINAL_REASON_CLOSED") {
          throw new Error(`合成异常结束，reason=${data.reason}`);
        }
        if (!chunks) throw new Error("合成结束但未收到音频");
        console.log(`[完成] 共 ${chunks} 个音频片段，耗时 ${Date.now() - started} ms`);
        return;
      default:
        console.warn(`[提示] 未知事件 ${data.event}`);
    }
  }
  throw new Error("音频流中断，未收到 final 事件");
}

export async function runSeedTts(argv: string[], cancel: AbortSignal) {
  const request = parseRequest(argv);
  if (!request) return;
  const { mode, voiceId, body, dryRun } = request;
  const url = `${API_BASE}/${encodeURIComponent(voiceId)}/streaming`;
  console.log(`\n========== 火山 Seed TTS 3.0 ${mode} ==========\n[请求] POST ${url}`);
  console.log("[参数]", JSON.stringify(body, null, 2));
  if (dryRun) return console.log("[预览] 未发送请求");
  if (!API_KEY || API_KEY === "your_api_key_here") {
    throw new Error("请在 .env 设置 HUOSHAN_SEED_TTS_API_KEY，或复用 HUOSHAN_TTS_API_KEY / OPENSPEECH_API_KEY");
  }

  console.log(`[鉴权] 使用 ${API_KEY_ENV}`);
  const requestId = randomUUID();
  console.log(`[X-Request-Id] ${requestId}`);
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
  const started = Date.now();
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Api-Key": API_KEY, "X-Request-Id": requestId },
    body: JSON.stringify(body),
    signal,
  });
  const logId = response.headers.get("X-Tt-Logid");
  console.log(`[响应] HTTP ${response.status}${logId ? `  X-Tt-Logid=${logId}` : ""}`);
  if (!response.ok) {
    const raw = await response.text();
    let message = raw.slice(0, 500);
    try {
      const data = JSON.parse(raw);
      message = data.error ? describeError(data.error) : data.message ?? message;
    } catch {
      // 网关有时返回纯文本，保留原始错误摘要。
    }
    throw new Error(`HTTP ${response.status} ${message}`);
  }
  if (!response.body) throw new Error("响应体为空");

  mkdirSync(OUTPUT_DIR, { recursive: true });
  const format = body.output_format.format;
  const prefix = join(OUTPUT_DIR, `huoshan_seed_tts_${mode}_${started}_${requestId.slice(0, 8)}`);
  const path = `${prefix}.${format === "ogg_opus" ? "ogg" : format}`;
  const temp = `${path}.part`;
  const alignments: unknown[] = [];
  // 先等临时文件创建完成，防止错误事件比异步打开文件更早到达。
  const output = (await open(temp, "wx")).createWriteStream();
  try {
    await pipeline(decodeAudio(response.body, started, alignments), output, { signal });
    renameSync(temp, path);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
  console.log(`[保存] ${path}（${(output.bytesWritten / 1024).toFixed(2)} KB）`);
  if (body.enable_subtitle) {
    if (!alignments.length) return console.warn("[字幕] 未收到 alignment 事件，请检查语种是否支持字幕。");
    writeFileSync(`${prefix}.json`, JSON.stringify(alignments, null, 2));
    console.log(`[字幕] ${prefix}.json`);
  }
  return { path, voiceId, requestId, logId, elapsedMs: Date.now() - started };
}

if (import.meta.main) {
  const interrupt = new AbortController();
  process.once("SIGINT", () => interrupt.abort());
  runSeedTts(process.argv.slice(2), interrupt.signal).catch((err) => {
    if (err.name === "AbortError" && interrupt.signal.aborted) {
      console.error("已取消合成");
      process.exitCode = 130;
      return;
    }
    if (err.name === "TimeoutError" || err.name === "AbortError") {
      console.error(`请求超时（${REQUEST_TIMEOUT_MS} ms）`);
    } else {
      console.error("执行出错", err.message, err.cause?.message ?? "");
    }
    process.exitCode = 1;
  });
}
