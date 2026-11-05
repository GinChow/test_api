import { existsSync, readFileSync } from "node:fs";
import { resolve, basename } from "node:path";
import { loadEnvFile } from "node:process";
import { pathToFileURL } from "node:url";
import COS from "cos-nodejs-sdk-v5";

// 独立加载 COS 配置，避免公共 Kling 模块的凭证校验副作用。
const envPath = resolve(import.meta.dirname, "../.env");
if (existsSync(envPath)) loadEnvFile(envPath);

// ---------- 上传文件 ----------
export async function uploadFile(localPath: string, cosKey?: string, signedUrlExpires?: number): Promise<string> {
  const secretId = process.env.COS_SECRET_ID;
  const secretKey = process.env.COS_SECRET_KEY;
  const bucket = process.env.COS_BUCKET || "tmp-media-1256938913";
  const region = process.env.COS_REGION || "ap-shanghai";
  if (!secretId || !secretKey) {
    throw new Error("请在 .env 文件中设置 COS_SECRET_ID 和 COS_SECRET_KEY");
  }
  const cos = new COS({ SecretId: secretId, SecretKey: secretKey });
  const absPath = resolve(localPath);
  const buffer = readFileSync(absPath);
  const key = cosKey || `upload/${Date.now()}_${basename(absPath)}`;

  console.log(`[上传] ${absPath} (${(buffer.length / 1024 / 1024).toFixed(2)} MB)`);
  console.log(`  -> cos://${bucket}/${key}`);

  return new Promise((ok, fail) => {
    cos.putObject(
      {
        Bucket: bucket,
        Region: region,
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
          if (signedUrlExpires !== undefined) {
            // 供异步服务读取私有对象，签名有效期由调用方根据等待时间设置。
            cos.getObjectUrl({
              Bucket: bucket, Region: region, Key: key,
              Sign: true, Method: "GET", Protocol: "https:", Expires: signedUrlExpires,
            }, (signError, signed) => {
              if (signError) fail(signError);
              else {
                console.log(`  已生成下载链接，有效期 ${signedUrlExpires} 秒`);
                ok(signed.Url);
              }
            });
            return;
          }
          const url = /^https?:\/\//.test(data.Location) ? data.Location : `https://${data.Location}`;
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
const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main().catch((err) => {
    console.error("执行出错:", err);
    process.exit(1);
  });
}
