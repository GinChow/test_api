// 为每个图片参考 case 复用已有参考图（output/img_<id>.jpg），用相同 audioPrompt 再多跑 NEW 次。
// take1 = 已有的 imgcase_<id>.mp3；新增 -> imgcase_<id>_x2.mp3 / _x3.mp3 ...
// 结果写入 web/image_ref_takes.js: window.IMGREF_TAKES = { "<id>": [take1, take2, take3] }
import { execFileSync } from "node:child_process";
import { readdirSync, statSync, renameSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CASES } from "./image_ref_cases.mjs";

const OUT = "output";
const TTS_SCRIPT = "src/huoshan-tts-audio.ts";
const NEW = 2; // 每个 case 再多跑几次

function newestCustom() {
  const files = readdirSync(OUT).filter((f) => f.startsWith("huoshan_tts_custom_") && f.endsWith(".mp3"));
  let best = null, bestT = -1;
  for (const f of files) { const t = statSync(join(OUT, f)).mtimeMs; if (t > bestT) { bestT = t; best = f; } }
  return best;
}
function findImg(id) {
  for (const e of [".jpg", ".png", ".webp"]) if (existsSync(join(OUT, `img_${id}${e}`))) return `img_${id}${e}`;
  return null;
}

const takesMap = {};
for (const c of CASES) {
  const take1 = `imgcase_${c.id}.mp3`;
  const takes = existsSync(join(OUT, take1)) ? [take1] : [];
  const img = findImg(c.id);
  if (!img) { process.stdout.write(`\n[${c.id}] ✗ 缺参考图，跳过`); takesMap[c.id] = takes; continue; }

  for (let k = 2; k <= NEW + 1; k++) {
    const target = `imgcase_${c.id}_x${k}.mp3`;
    if (existsSync(join(OUT, target))) { takes.push(target); process.stdout.write(`\n[${c.id}] 第${k}次已存在，复用`); continue; }
    process.stdout.write(`\n[${c.id}] 第${k}次生成 ... `);
    try {
      execFileSync(
        "node",
        ["--experimental-strip-types", TTS_SCRIPT, "custom", c.audio, "--image-file", `${OUT}/${img}`],
        { stdio: "pipe", timeout: 180000, maxBuffer: 64 * 1024 * 1024 },
      );
      const nf = newestCustom();
      if (nf) { renameSync(join(OUT, nf), join(OUT, target)); takes.push(target); process.stdout.write(`✓ -> ${target}`); }
      else process.stdout.write(`✗ 无输出`);
    } catch (e) {
      const msg = (e.stdout?.toString() || "") + (e.stderr?.toString() || e.message || "");
      const m = msg.match(/"message":\s*"([^"]+)"/) || msg.match(/(HTTP \d+[^\n]*)/);
      process.stdout.write(`✗ ${m ? m[1] : "见日志"}`);
    }
  }
  takesMap[c.id] = takes;
}

writeFileSync("web/image_ref_takes.js", "window.IMGREF_TAKES = " + JSON.stringify(takesMap, null, 2) + ";\n");
console.log("\n\n===== 已写入 web/image_ref_takes.js =====");
console.log(JSON.stringify(Object.fromEntries(Object.entries(takesMap).map(([k, v]) => [k, v.length])), null, 2));
