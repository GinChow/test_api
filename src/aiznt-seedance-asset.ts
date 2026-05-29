import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import { uploadFile } from "./cos-upload.ts";

function loadEnv() {
  try {
    const envPath = resolve(import.meta.dirname ?? ".", "../.env");
    const content = readFileSync(envPath, "utf-8");
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const idx = trimmed.indexOf("=");
      if (idx < 0) continue;
      const key = trimmed.slice(0, idx).trim();
      const value = trimmed.slice(idx + 1).trim();
      if (!process.env[key]) process.env[key] = value;
    }
  } catch {
    // .env 不存在时忽略
  }
}

loadEnv();

// 即梦（aiznt provider）seedance 真人素材库：上传(创建)素材 / 查询素材
// 实测：素材接口在 api-cn.aiznt.com（New API 实例）上，沿用火山原生前缀 /api/v3/open，
// token 用 .env 的 AIZNT_API_KEY。两者均可经环境变量覆盖。
const API_BASE = process.env.AIZNT_BASE_URL || "https://api-cn.aiznt.com";
const ASSET_PREFIX = process.env.AIZNT_ASSET_PREFIX || "/api/v3/open";
const CREATE_PATH = `${ASSET_PREFIX}/creatAsset`; // 注意官方拼写少一个 e
const GET_PATH = `${ASSET_PREFIX}/getAsset`;

type AssetType = "Image" | "Video" | "Audio";

interface CreateAssetRequest {
  URL: string;
  Name?: string;
  AssetType: AssetType;
}

function usage() {
  console.log("用法:");
  console.log("  node --experimental-strip-types src/aiznt-seedance-asset.ts create --url <publicUrl> [--type Image|Video|Audio] [--name <名称>]");
  console.log("  node --experimental-strip-types src/aiznt-seedance-asset.ts create --file <本地文件> [--type ...] [--name ...]");
  console.log("  node --experimental-strip-types src/aiznt-seedance-asset.ts get <asset_id> [--poll]");
  console.log("");
  console.log("create 参数:");
  console.log("  --url <url>       素材公网 URL（与 --file 二选一）");
  console.log("  --file <path>     本地素材，先上传 COS 换取 URL（CreateAsset 不支持 base64）");
  console.log("  --type <type>     Image | Video | Audio，缺省按文件/URL 扩展名推断");
  console.log("  --name <name>     素材名称，<=64 字符，仅用于 ListAssets 模糊搜索");
  console.log("  --poll            创建后自动轮询素材状态直至 Active/Failed");
  console.log("");
  console.log("get 参数:");
  console.log("  --poll            轮询直至 Active/Failed");
  console.log("  --interval <ms>   轮询间隔，默认 10000");
  console.log("  --max-retries <n> 最大轮询次数，默认 60");
}

function getApiKey(): string {
  const key = process.env.AIZNT_API_KEY;
  if (!key) {
    throw new Error("缺少 API Key，请在 .env 设置 AIZNT_API_KEY");
  }
  return key;
}

async function requestJson(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
  const url = `${API_BASE}${path}`;
  const key = getApiKey();

  const res = await fetch(url, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`,
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let json: unknown = text;
  let parsed = false;
  try {
    json = JSON.parse(text);
    parsed = true;
  } catch {
    // 兼容非 JSON 返回
  }

  console.log(`\n[${method}] ${url}`);
  if (body) {
    console.log("[请求参数]", JSON.stringify(body, null, 2));
  }
  console.log(`[响应状态] HTTP ${res.status}`);
  if (parsed) {
    console.log("[响应内容]", JSON.stringify(json, null, 2));
  } else {
    console.log("[响应内容]", typeof json === "string" ? json.slice(0, 500) : json);
  }

  if (!res.ok) {
    throw new Error(`请求失败: HTTP ${res.status}`);
  }
  // 成功状态码却返回非 JSON（如 HTML 首页），通常是 base/路径错误命中前端兜底页
  if (!parsed) {
    throw new Error("响应不是 JSON（疑似命中前端页面），请检查 AIZNT_BASE_URL / AIZNT_ASSET_PREFIX 是否正确");
  }

  return json;
}

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
}

function extractAssetId(payload: unknown): string | undefined {
  const obj = asRecord(payload);
  const data = asRecord(obj.data);
  const result = asRecord(obj.Result); // 火山官方 ResponseMetadata/Result 包裹
  const candidates = [obj.Id, obj.id, obj.asset_id, data.Id, data.id, result.Id, result.id];
  for (const v of candidates) {
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

function extractStatus(payload: unknown): string | undefined {
  const obj = asRecord(payload);
  const data = asRecord(obj.data);
  const result = asRecord(obj.Result);
  const candidates = [obj.Status, obj.status, data.Status, data.status, result.Status, result.status];
  for (const v of candidates) {
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

function inferAssetType(pathOrUrl: string): AssetType {
  const ext = extname(pathOrUrl.split("?")[0]).toLowerCase();
  if ([".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tif", ".tiff", ".gif", ".heic", ".heif"].includes(ext)) {
    return "Image";
  }
  if ([".mp4", ".mov"].includes(ext)) return "Video";
  if ([".wav", ".mp3"].includes(ext)) return "Audio";
  throw new Error(`无法从扩展名 "${ext || "unknown"}" 推断 AssetType，请用 --type 显式指定`);
}

async function getAsset(assetId: string): Promise<unknown> {
  return await requestJson("POST", GET_PATH, { Id: assetId });
}

async function pollAsset(assetId: string, intervalMs = 10000, maxRetries = 60): Promise<unknown> {
  for (let i = 1; i <= maxRetries; i++) {
    if (i > 1) {
      await new Promise((resolveWait) => setTimeout(resolveWait, intervalMs));
    }
    const result = await getAsset(assetId);
    const status = extractStatus(result);
    console.log(`[轮询] 第 ${i}/${maxRetries} 次，状态: ${status ?? "unknown"}`);
    if (["Active", "Failed"].includes(status ?? "")) {
      return result;
    }
  }
  throw new Error("轮询超时，素材未进入终态（Active/Failed）");
}

async function runCreate() {
  const args = process.argv.slice(3);

  let url: string | undefined;
  let file: string | undefined;
  let type: AssetType | undefined;
  let name: string | undefined;
  let shouldPoll = false;
  let intervalMs = 10000;
  let maxRetries = 60;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--poll") {
      shouldPoll = true;
      continue;
    }
    if (!arg.startsWith("--")) continue;
    const value = args[++i];
    if (value === undefined) throw new Error(`参数 ${arg} 缺少值`);
    switch (arg) {
      case "--url":
        url = value;
        break;
      case "--file":
        file = value;
        break;
      case "--type":
        if (!["Image", "Video", "Audio"].includes(value)) {
          throw new Error("--type 仅支持 Image | Video | Audio");
        }
        type = value as AssetType;
        break;
      case "--name":
        name = value;
        break;
      case "--interval":
        intervalMs = Number(value);
        break;
      case "--max-retries":
        maxRetries = Number(value);
        break;
      default:
        throw new Error(`未知参数: ${arg}`);
    }
  }

  if (!url && !file) throw new Error("create 需要 --url 或 --file");
  if (url && file) throw new Error("--url 和 --file 只能二选一");

  if (file) {
    const absPath = resolve(file);
    if (!existsSync(absPath)) throw new Error(`本地文件不存在: ${absPath}`);
    const size = statSync(absPath).size;
    console.log(`[素材] ${absPath} (${(size / 1024 / 1024).toFixed(2)} MB)，上传到 COS...`);
    url = await uploadFile(file);
  }

  const finalType = type ?? inferAssetType(file ?? url!);
  if (name && name.length > 64) throw new Error("--name 上限 64 字符");

  const body: CreateAssetRequest = { URL: url!, AssetType: finalType };
  if (name) body.Name = name;

  const raw = await requestJson("POST", CREATE_PATH, body);
  const assetId = extractAssetId(raw);
  if (assetId) {
    console.log(`\n[素材ID] ${assetId}`);
    console.log(`[提示] 生视频时用 asset://${assetId} 引用该素材`);
  } else {
    console.log("\n[素材ID] 未在响应中解析到 Id，请检查响应结构");
  }

  if (shouldPoll && assetId) {
    await pollAsset(assetId, intervalMs, maxRetries);
  } else if (shouldPoll) {
    console.log("[轮询] 未获取到素材 Id，跳过轮询");
  }
}

async function runGet() {
  const args = process.argv.slice(3);
  const assetId = args.find((a) => !a.startsWith("--"));
  if (!assetId) {
    throw new Error("get 需要 asset_id，例如: ... get asset-20260224190652-6g4vg");
  }

  let shouldPoll = false;
  let intervalMs = 10000;
  let maxRetries = 60;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--poll") shouldPoll = true;
    else if (arg === "--interval") intervalMs = Number(args[++i]);
    else if (arg === "--max-retries") maxRetries = Number(args[++i]);
  }

  if (shouldPoll) {
    await pollAsset(assetId, intervalMs, maxRetries);
  } else {
    await getAsset(assetId);
  }
}

async function main() {
  const action = process.argv[2];

  if (!action || action === "help" || action === "-h" || action === "--help") {
    usage();
    return;
  }
  if (action === "create" || action === "create-asset") {
    await runCreate();
    return;
  }
  if (action === "get" || action === "get-asset") {
    await runGet();
    return;
  }

  usage();
  throw new Error(`未知命令: ${action}`);
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error("执行失败:", msg);
  process.exit(1);
});
