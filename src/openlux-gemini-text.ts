import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";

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
    // .env 文件不存在时忽略，方便直接使用 shell 环境变量运行。
  }
}
loadEnv();

// OpenLux 中转站 Gemini 原生文本生成接口（v1beta）
// 文档：
//   - https://doc.openlux.ai/reference/gemini-v1beta?op=post-v1beta-models-gemini-2-5-pro-generatecontent          （非流式，文档已标 deprecated）
//   - https://doc.openlux.ai/reference/gemini-v1beta?op=post-v1beta-models-gemini-2-5-pro-streamgeneratecontent    （流式 + 思考）
//   - https://doc.openlux.ai/reference/gemini-v1beta?op=post-v1beta-models-gemini-3-pro-preview-streamgeneratecontent（流式）
// 三个接口协议完全一致，仅路径中的模型名和 :generateContent / :streamGenerateContent 不同，故合并为一个脚本。
// 与 Google 官方 v1beta 一致：
//   - 鉴权：Authorization: Bearer <key>，或 query 参数 ?key=<key>
//   - 流式：query 加 alt=sse 时按 SSE 返回（每行 data: {...}）；不加时返回一个 JSON 数组分块下发
//   - 请求体：contents / systemInstruction / generationConfig(thinkingConfig) / safetySettings / tools
//   - 文档里的响应示例（resp_example）是占位符，真实响应为 { candidates, usageMetadata, modelVersion, responseId }
type Role = "user" | "model";
type AuthMode = "bearer" | "key";
type ThinkingLevel = "low" | "high";
type HarmCategory =
  | "HARM_CATEGORY_HATE_SPEECH"
  | "HARM_CATEGORY_SEXUALLY_EXPLICIT"
  | "HARM_CATEGORY_HARASSMENT"
  | "HARM_CATEGORY_DANGEROUS_CONTENT"
  | "HARM_CATEGORY_CIVIC_INTEGRITY";
type HarmThreshold = "OFF" | "BLOCK_NONE" | "BLOCK_ONLY_HIGH" | "BLOCK_MEDIUM_AND_ABOVE" | "BLOCK_LOW_AND_ABOVE";

interface Part {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: { mimeType: string; data: string };
}

interface Content {
  role?: Role;
  parts: Part[];
}

interface ThinkingConfig {
  includeThoughts?: boolean;
  thinkingBudget?: number;
  thinkingLevel?: ThinkingLevel;
}

interface GenerationConfig {
  temperature?: number;
  topP?: number;
  topK?: number;
  maxOutputTokens?: number;
  stopSequences?: string[];
  thinkingConfig?: ThinkingConfig;
}

interface SafetySetting {
  category: HarmCategory;
  threshold: HarmThreshold;
}

interface GenerateContentRequest {
  contents: Content[];
  systemInstruction?: Content;
  generationConfig?: GenerationConfig;
  safetySettings?: SafetySetting[];
  tools?: unknown[];
}

interface UsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  totalTokenCount?: number;
  [key: string]: unknown;
}

interface Candidate {
  content?: Content;
  finishReason?: string;
  index?: number;
  safetyRatings?: unknown[];
  [key: string]: unknown;
}

interface GenerateContentResponse {
  candidates?: Candidate[];
  usageMetadata?: UsageMetadata;
  modelVersion?: string;
  responseId?: string;
  promptFeedback?: { blockReason?: string; [key: string]: unknown };
  error?: { code?: number; message?: string; status?: string; type?: string };
  message?: string;
  [key: string]: unknown;
}

interface RequestOptions {
  model: string;
  stream: boolean;
  sse: boolean;
  auth: AuthMode;
}

interface GenerateResult {
  // 非流式：接口返回的完整 JSON；流式：所有 chunk 合并后的结果
  merged: GenerateContentResponse;
  // 流式时保留全部原始 chunk，便于核对网关的分块行为
  chunks: GenerateContentResponse[];
  text: string;
  thoughts: string;
  elapsedMs: number;
}

const API_BASE = process.env.OPENLUX_GEMINI_API_BASE ?? "https://api.openlux.ai/v1beta/models";
const API_KEY = process.env.OPENLUX_API_KEY;
const OUTPUT_DIR = resolve(import.meta.dirname ?? ".", "../output");
const REQUEST_TIMEOUT_MS = Number(process.env.OPENLUX_TIMEOUT_MS ?? "300000");
const DEFAULT_MODEL = "gemini-3.8-flash";
// 文档里出现过的模型；其他模型名不拦截，只提示一下，方便试探网关支持范围
const KNOWN_MODELS = ["gemini-3.8-flash", "gemini-2.5-pro", "gemini-2.5-flash", "gemini-3-pro-preview", "gemini-3-flash-preview"];
const ALLOWED_THINKING_LEVELS: ThinkingLevel[] = ["low", "high"];
const ALLOWED_AUTH_MODES: AuthMode[] = ["bearer", "key"];
// gemini-2.5-pro 的 thinkingBudget 范围（-1 为动态，不允许 0 关闭思考）
const THINKING_BUDGET_MIN = 128;
const THINKING_BUDGET_MAX = 32768;

// 关闭所有安全拦截，与 2.5-pro 流式文档示例一致
const SAFETY_OFF: SafetySetting[] = [
  { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "OFF" },
  { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "OFF" },
  { category: "HARM_CATEGORY_HARASSMENT", threshold: "OFF" },
  { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "OFF" },
  { category: "HARM_CATEGORY_CIVIC_INTEGRITY", threshold: "BLOCK_NONE" },
];

if (!API_KEY || API_KEY === "your_api_key_here") {
  console.error("请在 .env 文件中设置 OPENLUX_API_KEY");
  process.exit(1);
}
const AUTH_API_KEY = API_KEY;

function assertEnum<T extends string>(name: string, value: T | undefined, allowed: T[]): void {
  if (value !== undefined && !allowed.includes(value)) {
    throw new Error(`${name} 只能是: ${allowed.join(", ")}（当前: ${value}）`);
  }
}

function validateRequest(body: GenerateContentRequest, options: RequestOptions): void {
  if (!options.model.trim()) {
    throw new Error("model 不能为空");
  }
  if (!KNOWN_MODELS.includes(options.model)) {
    console.warn(`[提示] ${options.model} 不在文档已列出的模型中（${KNOWN_MODELS.join(", ")}），网关不一定支持`);
  }
  if (options.model === "gemini-2.5-pro" && !options.stream) {
    console.warn("[提示] gemini-2.5-pro:generateContent 在 OpenLux 文档中已标记为 deprecated，建议使用流式接口或 gemini-3-pro-preview");
  }
  assertEnum("auth", options.auth, ALLOWED_AUTH_MODES);

  if (!Array.isArray(body.contents) || body.contents.length === 0) {
    throw new Error("contents 不能为空");
  }
  for (const [i, content] of body.contents.entries()) {
    if (!Array.isArray(content.parts) || content.parts.length === 0) {
      throw new Error(`contents[${i}].parts 不能为空`);
    }
    const hasPayload = content.parts.some((p) => (p.text && p.text.trim()) || p.inlineData);
    if (!hasPayload) {
      throw new Error(`contents[${i}].parts 至少需要一个非空 text 或 inlineData`);
    }
  }
  // 多轮对话要求 user / model 交替，且最后一条为 user
  const last = body.contents[body.contents.length - 1];
  if (last.role && last.role !== "user") {
    throw new Error("contents 最后一条的 role 必须是 user");
  }

  const gc = body.generationConfig;
  if (gc) {
    if (gc.temperature !== undefined && (gc.temperature < 0 || gc.temperature > 2)) {
      throw new Error("temperature 必须在 0 到 2 之间");
    }
    if (gc.topP !== undefined && (gc.topP < 0 || gc.topP > 1)) {
      throw new Error("topP 必须在 0 到 1 之间");
    }
    if (gc.maxOutputTokens !== undefined && (!Number.isInteger(gc.maxOutputTokens) || gc.maxOutputTokens < 1)) {
      throw new Error("maxOutputTokens 必须是正整数");
    }
    const tc = gc.thinkingConfig;
    if (tc) {
      assertEnum("thinkingLevel", tc.thinkingLevel, ALLOWED_THINKING_LEVELS);
      if (tc.thinkingBudget !== undefined) {
        if (!Number.isInteger(tc.thinkingBudget)) {
          throw new Error("thinkingBudget 必须是整数");
        }
        if (tc.thinkingBudget === 0) {
          throw new Error("thinkingBudget 不能为 0（pro 系列模型不支持关闭思考）");
        }
        if (tc.thinkingBudget !== -1 && (tc.thinkingBudget < THINKING_BUDGET_MIN || tc.thinkingBudget > THINKING_BUDGET_MAX)) {
          throw new Error(`thinkingBudget 必须为 -1（动态）或 ${THINKING_BUDGET_MIN} ~ ${THINKING_BUDGET_MAX}`);
        }
      }
      if (tc.thinkingBudget !== undefined && tc.thinkingLevel !== undefined) {
        throw new Error("thinkingBudget 与 thinkingLevel 不能同时设置");
      }
      // Google 文档：gemini-3 系列推荐用 thinkingLevel，thinkingBudget 仅做向后兼容
      if (options.model.startsWith("gemini-3") && tc.thinkingBudget !== undefined) {
        console.warn("[提示] gemini-3 系列推荐使用 thinkingLevel（low/high），thinkingBudget 仅为向后兼容");
      }
      if (!options.model.startsWith("gemini-3") && tc.thinkingLevel !== undefined) {
        console.warn(`[提示] thinkingLevel 是 gemini-3 系列参数，${options.model} 可能忽略或报错`);
      }
    }
  }
}

function buildUrl(options: RequestOptions, masked: boolean): string {
  const method = options.stream ? "streamGenerateContent" : "generateContent";
  const url = new URL(`${API_BASE}/${encodeURIComponent(options.model)}:${method}`);
  if (options.stream && options.sse) {
    url.searchParams.set("alt", "sse");
  }
  if (options.auth === "key") {
    url.searchParams.set("key", masked ? "***" : AUTH_API_KEY);
  }
  return url.toString();
}

function buildHeaders(options: RequestOptions): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: options.stream && options.sse ? "text/event-stream" : "application/json",
  };
  if (options.auth === "bearer") {
    headers.Authorization = `Bearer ${AUTH_API_KEY}`;
  }
  return headers;
}

function maskAuthHeaders(headers: Record<string, string>): Record<string, string> {
  if (!headers.Authorization) return headers;
  return { ...headers, Authorization: "Bearer ***" };
}

// 去掉 undefined 字段，避免网关对显式 null/undefined 报参数错误
function compact<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function parseErrorMessage(json: GenerateContentResponse): string {
  return json.error?.message ?? json.message ?? "未知错误";
}

// 从一个响应（或 chunk）中拆出正文和思考内容
function splitParts(response: GenerateContentResponse): { text: string; thoughts: string } {
  let text = "";
  let thoughts = "";
  for (const candidate of response.candidates ?? []) {
    for (const part of candidate.content?.parts ?? []) {
      if (typeof part.text !== "string") continue;
      if (part.thought) thoughts += part.text;
      else text += part.text;
    }
  }
  return { text, thoughts };
}

// 把流式 chunk 合并成一份与非流式等价的响应：拼接 parts 文本，保留最后一个 chunk 的 finishReason / usageMetadata
function mergeChunks(chunks: GenerateContentResponse[]): GenerateContentResponse {
  const merged: GenerateContentResponse = {};
  const parts: Part[] = [];
  let finishReason: string | undefined;
  for (const chunk of chunks) {
    for (const candidate of chunk.candidates ?? []) {
      for (const part of candidate.content?.parts ?? []) {
        const prev = parts[parts.length - 1];
        // 相邻同类（正文 / 思考）文本 part 直接拼接
        if (prev && typeof prev.text === "string" && typeof part.text === "string" && !!prev.thought === !!part.thought && !part.thoughtSignature) {
          prev.text += part.text;
        } else {
          parts.push({ ...part });
        }
      }
      if (candidate.finishReason) finishReason = candidate.finishReason;
    }
    if (chunk.usageMetadata) merged.usageMetadata = chunk.usageMetadata;
    if (chunk.modelVersion) merged.modelVersion = chunk.modelVersion;
    if (chunk.responseId) merged.responseId = chunk.responseId;
    if (chunk.promptFeedback) merged.promptFeedback = chunk.promptFeedback;
  }
  merged.candidates = [{ content: { role: "model", parts }, finishReason }];
  return merged;
}

async function readSseStream(res: Response, onChunk: (chunk: GenerateContentResponse) => void): Promise<GenerateContentResponse[]> {
  if (!res.body) throw new Error("响应没有 body");
  const chunks: GenerateContentResponse[] = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const handleEvent = (rawEvent: string) => {
    const dataLines = rawEvent
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim());
    if (dataLines.length === 0) return;
    const data = dataLines.join("\n");
    if (data === "[DONE]") return;
    let json: GenerateContentResponse;
    try {
      json = JSON.parse(data) as GenerateContentResponse;
    } catch {
      console.warn(`[警告] 无法解析的 SSE 数据: ${data.slice(0, 200)}`);
      return;
    }
    chunks.push(json);
    onChunk(json);
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    // SSE 事件以空行分隔
    let sep: number;
    while ((sep = buffer.indexOf("\n\n")) !== -1) {
      const rawEvent = buffer.slice(0, sep).replace(/\r/g, "");
      buffer = buffer.slice(sep + 2);
      handleEvent(rawEvent);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) handleEvent(buffer.replace(/\r/g, ""));
  return chunks;
}

// 不带 alt=sse 时，Gemini 流式接口返回的是分块下发的 JSON 数组，这里整体读完再解析
async function readJsonArrayStream(res: Response, onChunk: (chunk: GenerateContentResponse) => void): Promise<GenerateContentResponse[]> {
  const rawText = await res.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(`流式响应不是合法 JSON 数组: ${rawText.slice(0, 500)}`);
  }
  const chunks = (Array.isArray(parsed) ? parsed : [parsed]) as GenerateContentResponse[];
  for (const chunk of chunks) onChunk(chunk);
  return chunks;
}

async function generateContent(body: GenerateContentRequest, options: RequestOptions): Promise<GenerateResult> {
  validateRequest(body, options);

  const url = buildUrl(options, false);
  const headers = buildHeaders(options);
  const payload = compact(body);

  console.log(`\n[请求] POST ${buildUrl(options, true)}`);
  console.log("[请求头]", JSON.stringify(maskAuthHeaders(headers), null, 2));
  console.log("[请求体]", JSON.stringify(payload, null, 2));
  console.log(`[状态] 等待接口响应中（超时 ${Math.floor(REQUEST_TIMEOUT_MS / 1000)}s，${options.stream ? `流式/${options.sse ? "sse" : "json-array"}` : "非流式"}）...`);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const startedAt = Date.now();

  try {
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new Error(`请求超时: 超过 ${Math.floor(REQUEST_TIMEOUT_MS / 1000)}s 未收到响应`);
      }
      throw err;
    }

    console.log(`[响应] HTTP ${res.status}，content-type: ${res.headers.get("content-type") ?? "?"}，首包耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);

    if (!res.ok) {
      const rawText = await res.text();
      let message = rawText.slice(0, 500);
      try {
        message = parseErrorMessage(JSON.parse(rawText) as GenerateContentResponse);
      } catch {
        // 非 JSON 错误体，直接输出原文
      }
      throw new Error(`请求失败: HTTP ${res.status} - ${message}`);
    }

    if (!options.stream) {
      const rawText = await res.text();
      let json: GenerateContentResponse;
      try {
        json = JSON.parse(rawText) as GenerateContentResponse;
      } catch {
        throw new Error(`响应不是合法 JSON: ${rawText.slice(0, 500)}`);
      }
      const { text, thoughts } = splitParts(json);
      return { merged: json, chunks: [json], text, thoughts, elapsedMs: Date.now() - startedAt };
    }

    // 流式：边收边打印，思考内容和正文分开标注
    let printedSection: "thought" | "text" | null = null;
    let chunkCount = 0;
    const onChunk = (chunk: GenerateContentResponse) => {
      chunkCount++;
      const { text, thoughts } = splitParts(chunk);
      if (thoughts) {
        if (printedSection !== "thought") process.stdout.write(`\n[思考]\n`);
        process.stdout.write(thoughts);
        printedSection = "thought";
      }
      if (text) {
        if (printedSection !== "text") process.stdout.write(`\n[正文]\n`);
        process.stdout.write(text);
        printedSection = "text";
      }
    };
    // 实测 OpenLux 网关忽略 alt 参数，streamGenerateContent 一律返回 text/event-stream（官方不带 alt=sse 时返回 JSON 数组），
    // 所以按响应 content-type 选解析器，而不是按请求参数
    const isSseResponse = (res.headers.get("content-type") ?? "").includes("text/event-stream");
    if (isSseResponse !== options.sse) {
      console.warn(`[提示] 请求${options.sse ? "带" : "不带"} alt=sse，但网关返回的是 ${isSseResponse ? "SSE" : "JSON"}，按实际响应格式解析`);
    }
    const chunks = isSseResponse ? await readSseStream(res, onChunk) : await readJsonArrayStream(res, onChunk);
    process.stdout.write("\n");
    console.log(`[流式] 共收到 ${chunkCount} 个 chunk`);
    if (chunks.length === 0) {
      throw new Error("流式响应没有收到任何 chunk");
    }

    const merged = mergeChunks(chunks);
    const { text, thoughts } = splitParts(merged);
    return { merged, chunks, text, thoughts, elapsedMs: Date.now() - startedAt };
  } finally {
    clearTimeout(timeoutId);
  }
}

function printSummary(result: GenerateResult): void {
  const { merged, text, thoughts, elapsedMs } = result;
  const candidate = merged.candidates?.[0];
  console.log(`\n[结果] 总耗时 ${(elapsedMs / 1000).toFixed(1)}s`);
  console.log(`  modelVersion: ${merged.modelVersion ?? "-"}`);
  console.log(`  responseId:   ${merged.responseId ?? "-"}`);
  console.log(`  finishReason: ${candidate?.finishReason ?? "-"}`);
  if (merged.promptFeedback?.blockReason) {
    console.log(`  blockReason:  ${merged.promptFeedback.blockReason}`);
  }
  const usage = merged.usageMetadata;
  if (usage) {
    console.log(
      `  usage: prompt=${usage.promptTokenCount ?? "-"} candidates=${usage.candidatesTokenCount ?? "-"} thoughts=${usage.thoughtsTokenCount ?? "-"} total=${usage.totalTokenCount ?? "-"}`,
    );
  }
  if (thoughts) {
    console.log(`\n[思考]（${[...thoughts].length} 字）\n${thoughts}`);
  }
  console.log(`\n[正文]（${[...text].length} 字）\n${text || "（空）"}`);
  if (!text) {
    console.warn("[警告] 响应中没有正文文本，请检查 finishReason / promptFeedback");
  }
}

function saveResults(result: GenerateResult, prefix: string, request: GenerateContentRequest, options: RequestOptions): void {
  if (!existsSync(OUTPUT_DIR)) {
    mkdirSync(OUTPUT_DIR, { recursive: true });
  }
  const stamp = Date.now();
  const jsonPath = join(OUTPUT_DIR, `${prefix}_${stamp}.json`);
  const mdPath = join(OUTPUT_DIR, `${prefix}_${stamp}.md`);

  writeFileSync(
    jsonPath,
    JSON.stringify(
      {
        request: { url: buildUrl(options, true), body: compact(request) },
        response: result.merged,
        chunks: options.stream ? result.chunks : undefined,
        elapsedMs: result.elapsedMs,
      },
      null,
      2,
    ),
  );

  const md: string[] = [`# ${prefix}`, "", `- model: ${options.model}`, `- stream: ${options.stream}`, `- elapsed: ${(result.elapsedMs / 1000).toFixed(1)}s`, ""];
  if (result.thoughts) {
    md.push("## 思考", "", result.thoughts, "");
  }
  md.push("## 正文", "", result.text || "（空）", "");
  writeFileSync(mdPath, md.join("\n"));

  console.log(`\n[保存] 完整响应 -> ${jsonPath}`);
  console.log(`[保存] 文本内容 -> ${mdPath}`);
}

function userText(text: string): Content {
  return { role: "user", parts: [{ text }] };
}

function modelText(text: string): Content {
  return { role: "model", parts: [{ text }] };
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

async function runCase(name: string, request: GenerateContentRequest, options: RequestOptions): Promise<void> {
  console.log(`\n========== OpenLux Gemini 文本生成: ${name} ==========`);
  const result = await generateContent(request, options);
  printSummary(result);
  saveResults(result, `openlux_gemini_${name}`, request, options);
}

// 非流式：对应文档 gemini-2.5-pro:generateContent（已 deprecated），带 systemInstruction
async function testBasic() {
  await runCase(
    "basic",
    {
      systemInstruction: { parts: [{ text: "你是一只小猪。你会在回复开始的时候加一个「哼哼」。" }] },
      contents: [userText("你是谁？用一句话介绍自己。")],
      generationConfig: { temperature: 1, topP: 1 },
    },
    { model: "gemini-2.5-pro", stream: false, sse: false, auth: "bearer" },
  );
}

// 流式 + 思考：对应文档 gemini-2.5-pro:streamGenerateContent（alt=sse）
async function testStream() {
  await runCase(
    "stream",
    {
      contents: [userText("1+2+3+4+5+....+999 等于多少？先给出计算思路，再给出结果。")],
      safetySettings: SAFETY_OFF,
      tools: [],
      generationConfig: {
        temperature: 1,
        topP: 1,
        thinkingConfig: { includeThoughts: true, thinkingBudget: 2048 },
      },
    },
    { model: "gemini-2.5-pro", stream: true, sse: true, auth: "bearer" },
  );
}

// gemini-3-pro-preview 流式：对应文档 gemini-3-pro-preview:streamGenerateContent
async function testGemini3() {
  await runCase(
    "gemini3",
    {
      systemInstruction: { parts: [{ text: "You are a cat. Your name is Neko." }] },
      contents: [userText("Hello there")],
      generationConfig: {
        temperature: 1,
        topP: 1,
        thinkingConfig: { includeThoughts: true, thinkingLevel: "low" },
      },
    },
    { model: "gemini-3-pro-preview", stream: true, sse: true, auth: "bearer" },
  );
}

// 多轮对话：验证网关是否正确透传历史 contents
async function testMultiturn() {
  await runCase(
    "multiturn",
    {
      contents: [
        userText("我叫小明，我最喜欢的颜色是蓝色。"),
        modelText("你好小明！蓝色是个很棒的颜色，宁静又深邃。"),
        userText("我叫什么？我最喜欢什么颜色？请只回答这两个问题。"),
      ],
      generationConfig: { temperature: 0.2, maxOutputTokens: 4096 },
    },
    { model: DEFAULT_MODEL, stream: true, sse: true, auth: "bearer" },
  );
}

// query 参数 ?key= 鉴权 + 不加 alt=sse 的 JSON 数组流式：验证网关对两种非默认用法的兼容性
async function testCompat() {
  await runCase(
    "compat",
    {
      contents: [userText("用一句话说明什么是 SSE。")],
      generationConfig: { temperature: 0.5 },
    },
    { model: DEFAULT_MODEL, stream: true, sse: false, auth: "key" },
  );
}

async function testCustom() {
  const args = process.argv.slice(3);
  if (args.length === 0) {
    console.error("用法: ... custom <prompt>  或  ... custom --prompt-file <path>");
    console.error("可选参数:");
    console.error(`      --model <name>                     （默认 ${DEFAULT_MODEL}；已知：${KNOWN_MODELS.join(" / ")}）`);
    console.error("      --stream                           使用 :streamGenerateContent（默认非流式）");
    console.error("      --no-sse                           流式时不加 alt=sse，按 JSON 数组接收");
    console.error("      --system <text>                    systemInstruction");
    console.error("      --temperature <0-2>");
    console.error("      --top-p <0-1>");
    console.error("      --max-tokens <n>                   maxOutputTokens");
    console.error("      --thinking-budget <-1|128-32768>   thinkingConfig.thinkingBudget（2.5 系列）");
    console.error("      --thinking-level low|high          thinkingConfig.thinkingLevel（3 系列）");
    console.error("      --include-thoughts                 thinkingConfig.includeThoughts=true");
    console.error("      --safety-off                       关闭所有安全拦截");
    console.error("      --auth bearer|key                  鉴权方式（默认 bearer）");
    process.exit(1);
  }

  let model = DEFAULT_MODEL;
  let stream = false;
  let sse = true;
  let auth: AuthMode = "bearer";
  let system: string | undefined;
  let promptFile: string | undefined;
  let temperature: number | undefined;
  let topP: number | undefined;
  let maxOutputTokens: number | undefined;
  let thinkingBudget: number | undefined;
  let thinkingLevel: ThinkingLevel | undefined;
  let includeThoughts: boolean | undefined;
  let safetyOff = false;
  const promptTokens: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--prompt-file" || arg === "-p") promptFile = args[++i];
    else if (arg === "--model" || arg === "-m") model = args[++i];
    else if (arg === "--stream") stream = true;
    else if (arg === "--no-sse") sse = false;
    else if (arg === "--system") system = args[++i];
    else if (arg === "--temperature") temperature = Number(args[++i]);
    else if (arg === "--top-p") topP = Number(args[++i]);
    else if (arg === "--max-tokens") maxOutputTokens = Number(args[++i]);
    else if (arg === "--thinking-budget") thinkingBudget = Number(args[++i]);
    else if (arg === "--thinking-level") thinkingLevel = args[++i] as ThinkingLevel;
    else if (arg === "--include-thoughts") includeThoughts = true;
    else if (arg === "--safety-off") safetyOff = true;
    else if (arg === "--auth") auth = args[++i] as AuthMode;
    else if (arg.startsWith("--")) throw new Error(`未知参数: ${arg}`);
    else promptTokens.push(arg);
  }

  const prompt = promptFile ? readPromptFile(promptFile) : promptTokens.join(" ").trim();
  if (!prompt) {
    throw new Error("prompt 不能为空");
  }
  if (!sse && !stream) {
    console.warn("[提示] --no-sse 仅在 --stream 时生效");
  }

  const thinkingConfig =
    thinkingBudget !== undefined || thinkingLevel !== undefined || includeThoughts !== undefined
      ? compact({ includeThoughts, thinkingBudget, thinkingLevel })
      : undefined;
  const generationConfig = compact({ temperature, topP, maxOutputTokens, thinkingConfig });

  await runCase(
    "custom",
    {
      systemInstruction: system ? { parts: [{ text: system }] } : undefined,
      contents: [userText(prompt)],
      generationConfig: Object.keys(generationConfig).length > 0 ? generationConfig : undefined,
      safetySettings: safetyOff ? SAFETY_OFF : undefined,
    },
    { model, stream, sse, auth },
  );
}

async function main() {
  const mode = process.argv[2] ?? "basic";
  try {
    switch (mode) {
      case "basic":
        await testBasic();
        break;
      case "stream":
        await testStream();
        break;
      case "gemini3":
        await testGemini3();
        break;
      case "multiturn":
        await testMultiturn();
        break;
      case "compat":
        await testCompat();
        break;
      case "all":
        await testBasic();
        await testStream();
        await testGemini3();
        await testMultiturn();
        await testCompat();
        break;
      case "custom":
        await testCustom();
        break;
      default:
        console.error(`未知模式: ${mode}`);
        console.error("可用模式: basic | stream | gemini3 | multiturn | compat | all | custom");
        process.exit(1);
    }
  } catch (err) {
    console.error("\n[错误]", err instanceof Error ? err.message : err);
    process.exit(1);
  }
}

main();
