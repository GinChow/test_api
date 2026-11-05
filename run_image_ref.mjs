// 图片参考生成音频 —— 两段式编排：
//   1) yunwu-gemini-chat-image.ts 由 imgPrompt 生成参考图 -> output/img_<id>.<ext>
//   2) huoshan-tts-audio.ts 以该图为 --image-file，配 audioPrompt 生成音频 -> output/imgcase_<id>.mp3
// 产出映射打印到末尾，供 web/data.js 引用。
import { execFileSync } from "node:child_process";
import { readdirSync, statSync, renameSync, existsSync, readFileSync } from "node:fs";
import { join, extname } from "node:path";

const OUT = "output";
const IMG_SCRIPT = "src/yunwu-gemini-chat-image.ts";
const TTS_SCRIPT = "src/huoshan-tts-audio.ts";

// 图像脚本读 KLING_API_KEY，本仓库实际密钥在 YUNWU_API_KEY（同为 yunwu.ai）
const YUNWU_KEY = (() => {
  let content = "";
  try { content = readFileSync(".env", "utf-8"); } catch {}
  const line = content.split("\n").find((l) => l.startsWith("YUNWU_API_KEY="));
  return line ? line.slice("YUNWU_API_KEY=".length).trim() : "";
})();

import { CASES } from "./image_ref_cases.mjs";

function newest(prefix, exts) {
  const files = readdirSync(OUT).filter(
    (f) => f.startsWith(prefix) && exts.some((e) => f.endsWith(e)),
  );
  let best = null, bestT = -1;
  for (const f of files) {
    const t = statSync(join(OUT, f)).mtimeMs;
    if (t > bestT) { bestT = t; best = f; }
  }
  return best;
}

const results = {};
for (const c of CASES) {
  const rec = { img: null, audio: null, imgErr: null, audioErr: null };
  // ---- 1) 生成参考图 ----
  const imgTarget = existingImg(c.id);
  if (imgTarget) {
    rec.img = imgTarget; // 已存在则复用，避免重复消耗
    process.stdout.write(`\n===== [${c.id}] 图已存在，复用 ${imgTarget}`);
  } else {
    process.stdout.write(`\n===== [${c.id}] 生成参考图 ... `);
    try {
      execFileSync(
        "node",
        ["--experimental-strip-types", IMG_SCRIPT, "custom", c.img, "--aspect-ratio", c.aspect, "--image-size", "1K"],
        { stdio: "pipe", timeout: 180000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, KLING_API_KEY: YUNWU_KEY } },
      );
      const nf = newest("yunwu_gemini_chat_custom_", [".jpg", ".png", ".webp"]);
      if (nf) {
        const target = `img_${c.id}${extname(nf)}`;
        renameSync(join(OUT, nf), join(OUT, target));
        rec.img = target;
        process.stdout.write(`✓ 图 -> ${target}`);
      } else {
        rec.imgErr = "无图片输出";
        process.stdout.write(`✗ 无图片输出`);
      }
    } catch (e) {
      rec.imgErr = extractErr(e);
      process.stdout.write(`✗ 图失败: ${rec.imgErr}`);
    }
  }

  // ---- 2) 图参考生成音频 ----
  const audioTarget = `imgcase_${c.id}.mp3`;
  if (rec.img && existsSync(join(OUT, audioTarget))) {
    rec.audio = audioTarget; // 已存在则复用
    process.stdout.write(`  |  音频已存在，复用 ${audioTarget}`);
  } else if (rec.img) {
    process.stdout.write(`  |  生成音频 ... `);
    try {
      execFileSync(
        "node",
        ["--experimental-strip-types", TTS_SCRIPT, "custom", c.audio, "--image-file", `${OUT}/${rec.img}`],
        { stdio: "pipe", timeout: 180000, maxBuffer: 64 * 1024 * 1024 },
      );
      const nf = newest("huoshan_tts_custom_", [".mp3"]);
      if (nf) {
        const target = `imgcase_${c.id}.mp3`;
        renameSync(join(OUT, nf), join(OUT, target));
        rec.audio = target;
        process.stdout.write(`✓ 音频 -> ${target}`);
      } else {
        rec.audioErr = "无音频输出";
        process.stdout.write(`✗ 无音频输出`);
      }
    } catch (e) {
      rec.audioErr = extractErr(e);
      process.stdout.write(`✗ 音频失败: ${rec.audioErr}`);
    }
  }
  results[c.id] = rec;
}

function existingImg(id) {
  for (const e of [".jpg", ".png", ".webp"]) {
    if (existsSync(join(OUT, `img_${id}${e}`))) return `img_${id}${e}`;
  }
  return null;
}
function extractErr(e) {
  const msg = (e.stdout?.toString() || "") + (e.stderr?.toString() || e.message || "");
  const m = msg.match(/"message":\s*"([^"]+)"/) || msg.match(/(HTTP \d+[^\n]*)/);
  return m ? m[1] : "见日志";
}

console.log("\n\n===== 结果映射 =====");
console.log(JSON.stringify(results, null, 2));
