// 给音效 增/删/改 各生成 N 次，输出 case_<id>_<take>.mp3
import { execFileSync } from "node:child_process";
import { readdirSync, statSync, renameSync } from "node:fs";
import { join } from "node:path";

const OUT = "output";
const SCRIPT = "src/huoshan-tts-audio.ts";
const TAKES = 3;
const DUR = "整段音效总时长控制在6秒左右，与参考音频时长一致。";

const EDITS = [
  { id: "sfx-add",    text: `在@音频1这段音效的基础上，保持原有的鸟鸣声和那声犬吠都不变，额外叠加进一声汽车喇叭的鸣笛声。${DUR}` },
  { id: "sfx-remove", text: `在@音频1这段音效中，去除那声犬吠，只保留背景持续的鸟鸣声，其它保持不变。${DUR}` },
  { id: "sfx-modify", text: `在@音频1这段音效中，把那声犬吠替换成一声猫叫，背景的鸟鸣声保持不变。${DUR}` },
];

function newestCustom() {
  const files = readdirSync(OUT).filter((f) => f.startsWith("huoshan_tts_custom_") && f.endsWith(".mp3"));
  let best = null, bestT = -1;
  for (const f of files) { const t = statSync(join(OUT, f)).mtimeMs; if (t > bestT) { bestT = t; best = f; } }
  return best;
}

const results = {};
for (const e of EDITS) {
  results[e.id] = [];
  for (let k = 1; k <= TAKES; k++) {
    const args = ["--experimental-strip-types", SCRIPT, "custom", e.text, "--audio-file", `${OUT}/seed_sfx.mp3`];
    process.stdout.write(`\n[${e.id}] 第${k}次 ... `);
    try {
      execFileSync("node", args, { stdio: "pipe", timeout: 180000 });
      const nf = newestCustom();
      const target = `case_${e.id}_${k}.mp3`;
      renameSync(join(OUT, nf), join(OUT, target));
      results[e.id].push(target);
      process.stdout.write(`✓ ${target}`);
    } catch (err) {
      process.stdout.write(`✗ 失败`);
    }
  }
}
console.log("\n\n===== takes 映射 =====");
console.log(JSON.stringify(results, null, 2));
