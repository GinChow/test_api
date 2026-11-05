import { createHmac, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { loadEnvFile } from "node:process";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";
import { get } from "node:https";
import { randomBytes } from "node:crypto";

// 原生 WebSocket 不暴露握手响应体；失败后仅重新握手诊断，不发送音频。
export function diagnoseHandshake(url: string): Promise<string> {
  return new Promise((resolveDiagnostic) => {
    const parsed = new URL(url);
    if (parsed.protocol !== "wss:") { resolveDiagnostic("无法获取握手详情"); return; }
    parsed.protocol = "https:";
    const req = get(parsed, { headers: {
      Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13",
      "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
    } });
    const timer = setTimeout(() => req.destroy(new Error("握手诊断超时")), 5000);
    function done(message: string) { clearTimeout(timer); resolveDiagnostic(message); }
    req.on("upgrade", (_response, socket) => {
      socket.destroy(); done("诊断握手成功，原连接可能存在临时网络问题，请重试");
    });
    req.on("response", (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => { body = (body + chunk).slice(0, 4096); });
      response.on("error", (error) => done(`读取握手响应失败：${error.message}`));
      response.on("end", () => done(handshakeMessage(response.statusCode ?? 0, body)));
    });
    req.on("error", (error) => done(`握手网络错误：${error.message}`));
  });
}

export function handshakeMessage(status: number, body: string): string {
  let hint = "";
  if (body.includes("apikey not found")) hint = "；讯飞服务端找不到当前 XFYUN_API_KEY，请从讯飞控制台对应应用的 suntone 服务复制 APIKey/APISecret（不是其他平台的 AK/SK）";
  else if (body.includes("signature does not match")) hint = "；请核对 APIKey 与 APISecret 是否属于同一应用且复制完整";
  else if (status === 403) hint = "；请核对系统时间及服务权限";
  return `HTTP ${status}: ${body}${hint}`;
}

// 2026-10-28 Codex：协议及官方示例来源见 docs/xfyun-suntone.md。
export interface Options {
  appId: string; lang: string; core: string; text: string;
  encoding: string; sampleRate: number; bitDepth: number;
}

export function endpoint(lang: string): string {
  return `wss://cn-east-1.ws-api.xf-yun.com/v1/private/${["cn", "en"].includes(lang) ? "s8e098720" : "sffc17cdb"}`;
}

export function signedUrl(url: string, apiKey: string, apiSecret: string, date = new Date().toUTCString()): string {
  const parsed = new URL(url);
  const origin = `host: ${parsed.host}\ndate: ${date}\nGET ${parsed.pathname} HTTP/1.1`;
  const signature = createHmac("sha256", apiSecret).update(origin).digest("base64");
  const authorization = `api_key="${apiKey}", algorithm="hmac-sha256", headers="host date request-line", signature="${signature}"`;
  parsed.search = new URLSearchParams({ host: parsed.host, date, authorization: Buffer.from(authorization).toString("base64") }).toString();
  return parsed.toString();
}

export function* frames(audio: Buffer, options: Options, chunkSize: number) {
  if (!audio.length) throw new Error("音频不能为空");
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 1) throw new Error("分帧大小必须为正整数");
  for (let offset = 0, seq = 0; offset < audio.length; offset += chunkSize, seq++) {
    const end = Math.min(offset + chunkSize, audio.length);
    // 单帧直接结束；多帧依次使用开始、继续、结束状态。
    const status = end === audio.length ? 2 : seq === 0 ? 0 : 1;
    yield {
      header: { app_id: options.appId, status },
      parameter: { st: { lang: options.lang, core: options.core, refText: options.text,
        // 段落模式默认不返回词级评分，显式开启以保留细粒度结果。
        ...(options.core === "para" ? { paragraph_need_word_score: 1 } : {}),
        result: { encoding: "utf8", compress: "raw", format: "plain" } } },
      payload: { data: { encoding: options.encoding, sample_rate: options.sampleRate,
        channels: 1, bit_depth: options.bitDepth, status, seq,
        audio: audio.subarray(offset, end).toString("base64"), frame_size: 0 } },
    };
  }
}

interface Reply {
  header: { code: number; message?: string; sid?: string; status: number };
  payload?: { result?: { text?: string; encoding?: string; compress?: string; status?: number; seq?: number } };
}

export function decodeResult(result: NonNullable<NonNullable<Reply["payload"]>["result"]>): string {
  let bytes = Buffer.from(result.text ?? "", "base64");
  if (result.compress === "gzip") bytes = gunzipSync(bytes);
  else if (result.compress && result.compress !== "raw") throw new Error(`未知压缩格式：${result.compress}`);
  return new TextDecoder(result.encoding === "gb2312" ? "gb18030" : "utf-8", { fatal: true }).decode(bytes);
}

export function evaluate(url: string, audio: Buffer, options: Options, chunkSize: number, interval: number, timeout: number): Promise<{ sid?: string; responses: Reply[]; text: string }> {
  return new Promise((resolveResult, reject) => {
    const ws = new WebSocket(url);
    const responses: Reply[] = [];
    const parts: string[] = [];
    const iterator = frames(audio, options, chunkSize);
    let settled = false;
    let opened = false;
    let sendTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = setTimeout(() => finish(new Error(`评测超时（${timeout}ms）`)), timeout);
    function finish(error?: Error) {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(sendTimer);
      ws.close();
      if (error) reject(error);
      else resolveResult({ sid: responses.at(-1)?.header.sid, responses, text: parts.join("") });
    }
    function sendNext() {
      if (settled) return;
      try {
        const next = iterator.next();
        if (!next.done) {
          ws.send(JSON.stringify(next.value));
          if (next.value.header.status !== 2) sendTimer = setTimeout(sendNext, interval);
        }
      } catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
    }
    ws.addEventListener("open", () => { opened = true; sendNext(); });
    let diagnosing = false;
    ws.addEventListener("message", (event) => {
      if (settled) return;
      try {
        const reply = JSON.parse(String(event.data)) as Reply;
        if (!reply?.header || reply.header.code !== 0) {
          throw new Error(`评测失败 code=${reply?.header?.code ?? "缺失"} message=${reply?.header?.message ?? "响应缺少 header"} sid=${reply?.header?.sid ?? ""}`);
        }
        responses.push(reply);
        if (reply.payload?.result?.text) parts.push(decodeResult(reply.payload.result));
        if (reply.header.status === 2) {
          if (!parts.length) throw new Error("评测结束但未返回结果文本");
          finish();
        }
      } catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
    });
    ws.addEventListener("error", async () => {
      if (settled || diagnosing) return;
      diagnosing = true;
      const detail = opened ? "已完成握手，传输期间连接中断" : await diagnoseHandshake(url);
      finish(new Error(`WebSocket 连接失败：${detail}`));
    });
    ws.addEventListener("close", (event) => {
      if (!settled && !diagnosing) finish(new Error(`服务端提前断开连接 code=${event.code} reason=${event.reason}`));
    });
  });
}

function integer(value: string, name: string, minimum = 1): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum || number > 2147483647) throw new Error(`${name} 必须为 ${minimum}～2147483647 的整数`);
  return number;
}

export async function main(args = process.argv.slice(2)) {
  const { values } = parseArgs({ args, options: {
    help: { type: "boolean", short: "h" }, audio: { type: "string" }, text: { type: "string" },
    "text-file": { type: "string" }, lang: { type: "string", default: "cn" },
    core: { type: "string", default: "sent" }, encoding: { type: "string" },
    "sample-rate": { type: "string", default: "16000" }, "bit-depth": { type: "string", default: "16" },
    "chunk-size": { type: "string" }, interval: { type: "string", default: "40" },
    timeout: { type: "string", default: "120000" }, output: { type: "string" },
    "dry-run": { type: "boolean", default: false },
  } });
  if (values.help) {
    console.log(`讯飞 suntone 语音评测（Node.js 22.6+）
用法：npm run xfyun:suntone -- --audio sample.mp3 --text "您好，欢迎来到科大讯飞。"
凭证：.env 中设置 XFYUN_APP_ID、XFYUN_API_KEY、XFYUN_API_SECRET
--text-file 文件   UTF-8 参考文本，与 --text 二选一
--lang cn|en|jp|kr|fr|de|ru|sp  默认 cn
--core word|sent|para          默认 sent
--encoding lame|speex|speex-wb（MP3 自动使用 lame）
--sample-rate 16000|8000 --bit-depth 16|8（需与源音频一致）
--chunk-size 字节数  可选分帧，默认一次上传
--interval 毫秒     帧间隔，默认 40
--timeout 毫秒      总超时，默认 120000
--output 目录       默认 output
--dry-run           只检查输入并显示请求摘要，不需要凭证、不联网`);
    return;
  }
  if (!values.audio) throw new Error("请指定 --audio 本地音频文件");
  if ((values.text !== undefined) === (values["text-file"] !== undefined)) throw new Error("--text 和 --text-file 必须且只能提供一个");
  const text = (values.text ?? readFileSync(resolve(values["text-file"]!), "utf8")).replace(/^\uFEFF/, "").trim();
  if (!text || [...text].length > 4096) throw new Error("参考文本长度必须为 1～4096");
  if (!["cn", "en", "jp", "kr", "fr", "de", "ru", "sp"].includes(values.lang)) throw new Error("不支持的 lang");
  if (!["word", "sent", "para"].includes(values.core)) throw new Error("core 必须为 word/sent/para");
  const encoding = values.encoding ?? (extname(values.audio).toLowerCase() === ".mp3" ? "lame" : "");
  if (!["lame", "speex", "speex-wb"].includes(encoding)) throw new Error("仅支持 MP3/Speex；Speex 请显式指定 --encoding");
  const sampleRate = integer(values["sample-rate"], "sample-rate");
  const bitDepth = integer(values["bit-depth"], "bit-depth");
  if (![8000, 16000].includes(sampleRate) || ![8, 16].includes(bitDepth)) throw new Error("采样率仅支持 8000/16000，位深仅支持 8/16");
  const size = statSync(values.audio).size;
  if (!size || Math.ceil(size / 3) * 4 > 10 * 1024 * 1024) throw new Error("音频不能为空，且 base64 编码后不得超过 10MiB");
  const chunkSize = values["chunk-size"] ? integer(values["chunk-size"], "chunk-size") : size;
  const interval = integer(values.interval, "interval", 0);
  const timeout = integer(values.timeout, "timeout");
  const audio = readFileSync(values.audio);
  const url = endpoint(values.lang);
  console.log(`[请求] ${url} lang=${values.lang} core=${values.core} encoding=${encoding} 字节=${size} 帧数=${Math.ceil(size / chunkSize)}`);
  if (values["dry-run"]) { console.log("[检查通过] 请确认实际音频为单声道且采样率、位深与参数一致"); return; }
  const envPath = resolve(import.meta.dirname, "../.env");
  if (existsSync(envPath)) loadEnvFile(envPath);
  const { XFYUN_APP_ID: appId, XFYUN_API_KEY: apiKey, XFYUN_API_SECRET: apiSecret } = process.env;
  if (!appId || !apiKey || !apiSecret) throw new Error("请在 .env 设置 XFYUN_APP_ID、XFYUN_API_KEY、XFYUN_API_SECRET");
  const result = await evaluate(signedUrl(url, apiKey, apiSecret), audio,
    { appId, lang: values.lang, core: values.core, text, encoding, sampleRate, bitDepth }, chunkSize, interval, timeout);
  let decoded: unknown = result.text;
  try { decoded = JSON.parse(result.text); } catch { /* plain 格式允许非 JSON 文本。 */ }
  const prefix = resolve(values.output ?? resolve(import.meta.dirname, "../output"), `xfyun_suntone_${Date.now()}_${randomUUID()}`);
  mkdirSync(dirname(prefix), { recursive: true });
  writeFileSync(`${prefix}.json`, JSON.stringify({ ...result, result: decoded }, null, 2) + "\n");
  writeFileSync(`${prefix}.txt`, result.text + "\n");
  console.log(`[评测结果] sid=${result.sid ?? ""}\n${JSON.stringify(decoded, null, 2)}\n[保存] ${prefix}.json / .txt`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(`[错误] ${error.message}`); process.exitCode = 1; });
}
