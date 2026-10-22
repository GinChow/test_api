// 为 data.js 中每条 prompt 再多生成 NEW 次，合并已有 takes，写入 web/takes.js
import { execFileSync } from "node:child_process";
import { readdirSync, statSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
global.window = {};
require("./web/data.js");
const D = window.SEEDAUDIO_DATA;

const OUT = "output", SCRIPT = "src/huoshan-tts-audio.ts", NEW = 2;

function newestCustom() {
  const files = readdirSync(OUT).filter((f) => f.startsWith("huoshan_tts_custom_") && f.endsWith(".mp3"));
  let best = null, bestT = -1;
  for (const f of files) { const t = statSync(join(OUT, f)).mtimeMs; if (t > bestT) { bestT = t; best = f; } }
  return best;
}

// 收集每条 prompt 的已有 takes + refs + text
const plan = [];
for (const cat of D.categories) for (const c of cat.cases) c.prompts.forEach((p, i) => {
  let existing;
  if (p.takes && p.takes.length) existing = [...p.takes];
  else if (p.audio) existing = [p.audio];
  else if (i === 0 && D.runResults[c.id]) existing = [D.runResults[c.id]];
  else existing = [];
  plan.push({ key: `${c.id}#${i}`, cid: c.id, idx: i, refs: p.refs || [], text: p.text, existing });
});

const takesMap = {};
for (const item of plan) {
  const all = [...item.existing];
  for (let k = 1; k <= NEW; k++) {
    const args = ["--experimental-strip-types", SCRIPT, "custom", item.text];
    for (const r of item.refs) args.push("--audio-file", `${OUT}/${r}.mp3`);
    process.stdout.write(`\n[${item.key}] 新增第${k}次 ... `);
    try {
      execFileSync("node", args, { stdio: "pipe", timeout: 180000 });
      const nf = newestCustom();
      const target = `case_${item.cid}_p${item.idx}_x${k}.mp3`;
      renameSync(join(OUT, nf), join(OUT, target));
      all.push(target);
      process.stdout.write(`✓`);
    } catch (e) { process.stdout.write(`✗`); }
  }
  takesMap[item.key] = all;
}

writeFileSync("web/takes.js", "window.SEEDAUDIO_TAKES = " + JSON.stringify(takesMap, null, 2) + ";\n");
console.log("\n\n===== 已写入 web/takes.js =====");
console.log(JSON.stringify(Object.fromEntries(Object.entries(takesMap).map(([k, v]) => [k, v.length])), null, 2));
