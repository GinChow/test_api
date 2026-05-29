import { readFileSync } from "node:fs";
import { resolve, basename, extname } from "node:path";
import COS from "cos-nodejs-sdk-v5";
import { loadEnv } from "./common.ts";

loadEnv();

// ---------- 配置 ----------
const SECRET_ID = process.env.COS_SECRET_ID;
const SECRET_KEY = process.env.COS_SECRET_KEY;
const BUCKET = process.env.COS_BUCKET || "tmp-media-1256938913";
const REGION = process.env.COS_REGION || "ap-shanghai";

if (!SECRET_ID || !SECRET_KEY) {
  console.error("请在 .env 文件中设置 COS_SECRET_ID 和 COS_SECRET_KEY");
  process.exit(1);
}

const cos = new COS({
  SecretId: SECRET_ID,
  SecretKey: SECRET_KEY,
});

// ---------- 上传文件 ----------
export async function uploadFile(localPath: string, cosKey?: string): Promise<string> {
  const absPath = resolve(localPath);
  const buffer = readFileSync(absPath);
  const key = cosKey || `upload/${Date.now()}_${basename(absPath)}`;

  console.log(`[上传] ${absPath} (${(buffer.length / 1024 / 1024).toFixed(2)} MB)`);
  console.log(`  -> cos://${BUCKET}/${key}`);

  return new Promise((ok, fail) => {
    cos.putObject(
      {
        Bucket: BUCKET,
        Region: REGION,
        Key: key,
        Body: buffer,
        onProgress(progressData: { percent: number }) {
          const pct = (progressData.percent * 100).toFixed(1);
          process.stdout.write(`\r  进度: ${pct}%`);
        },
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (err: any, data: any) => {
        if (err) {
          fail(err);
        } else {
          console.log(`\n  上传完成, HTTP ${data.statusCode}`);
          const url = `https://${data.Location}`;
          console.log(`  URL: ${url}`);
          ok(url);
        }
      },
    );
  });
}

// ---------- 主流程 ----------
async function main() {
  const filePath = process.argv[2];
  const cosKey = process.argv[3];

  if (!filePath) {
    console.log("用法: node --experimental-strip-types src/cos-upload.ts <local_file> [cos_key]");
    console.log("示例:");
    console.log("  node --experimental-strip-types src/cos-upload.ts test.webp");
    console.log("  node --experimental-strip-types src/cos-upload.ts test_kouxing.mp4 videos/test.mp4");
    process.exit(0);
  }

  const url = await uploadFile(filePath, cosKey);
  console.log(`\n文件 URL: ${url}`);
}

// 仅直接运行时执行，被 import 时不执行
const isMain = process.argv[1]?.includes("cos-upload");
if (isMain) {
  main().catch((err) => {
    console.error("执行出错:", err);
    process.exit(1);
  });
}
