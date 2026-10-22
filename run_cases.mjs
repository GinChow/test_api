// 批量运行各 case 的代表性 prompt，产出 output/case_<id>.mp3
import { execFileSync } from "node:child_process";
import { readdirSync, statSync, renameSync, existsSync } from "node:fs";
import { join } from "node:path";

const OUT = "output";
const SCRIPT = "src/huoshan-tts-audio.ts";

// 每个 case 的代表性 prompt（取 data.js 中每个 case 的第 1 条）
const CASES = [
  { id: "v-clone",     ref: "seed_female",  text: "参考@音频1的音色。女声（温柔知性，中年女性，标准普通话）以平缓、娓娓道来的旁白语气朗读：“夜色像一块浸了墨的绸缎，缓缓盖住整座小城。她合上书页，听见窗外最后一班电车驶过，铃声清脆得像谁在轻轻叹息。”" },
  { id: "v-emotion",   ref: "seed_male",    text: "参考@音频1的音色。男声（中青年男性）用愤怒、压抑到爆发的语气质问：“你到底还要瞒我到什么时候？这些事，你以为我一直都不知道吗！”" },
  { id: "v-accent",    ref: "seed_male",    text: "参考@音频1的音色，改用地道粤语口音、轻松自然的语气说：“今晚得闲唔得闲啊？一齐去食个宵夜，我知道有间车仔面好正嘅。”" },
  { id: "v-dubbing",   ref: "seed_female",  text: "参考@音频1的音色，用自然的美式英语、专业解说的语气朗读：Welcome back to the channel. Today we're diving into three tips that will completely change the way you edit your videos." },
  { id: "v-style",     ref: "seed_female",  text: "参考@音频1的音色，从严肃的新闻联播播报风格，切换为亲切、贴近生活的短视频口播风格说：“家人们，今天教大家一个厨房小妙招，一分钟搞定，学会的扣个1。”" },
  { id: "v-whisper",   ref: "seed_female",  text: "参考@音频1的音色，用极轻的耳语、气声、贴近耳朵的语气缓缓说：“别紧张……闭上眼睛，深呼吸，跟着我的声音，慢慢放松下来。”" },
  { id: "v-dialogue",  ref: null,          text: "一段轻松的播客对谈，背景有极轻的氛围音乐。主播（青年女性，声音明亮亲切）笑着说：“最近好多人问我，AI 配音到底能不能替代真人？”嘉宾（中年男性，声音沉稳，略带磁性）不紧不慢地回应：“我觉得吧，与其说替代，不如说它把创作的门槛，一下子拉低了。”" },
  { id: "s-acapella",  ref: "seed_female",  text: "参考@音频1的音色进行歌唱（不是朗读）。请以清唱、无任何伴奏乐器的方式，用抒情、深情的唱腔演唱这几句歌词：“如果时间能倒流，我愿意回到那个夏天，重新牵起你的手。”注意：是唱出来，带旋律和节奏，不要念白。" },
  { id: "s-accomp",    ref: "seed_female",  text: "参考@音频1的音色进行歌唱。以轻快的流行曲风，配钢琴、原声吉他和轻鼓点的伴奏，用温暖治愈的唱腔演唱：“清晨的风，吹散了昨夜的梦，我背上行囊，去追逐属于自己的天空。”人声与伴奏需全程同时存在，人声出现时伴奏不要中断。" },
  { id: "sfx-add-gen", ref: null,          text: "一个雨夜的城市街头场景：先是持续的淅淅沥沥的雨声打在雨伞上，远处传来一声闷雷。接着是汽车驶过积水的哗啦声。一位中年男性（低沉、疲惫的语气）自言自语：“又是这样的夜晚啊。”随后是一声出租车鸣笛，脚步声踩过水洼渐渐远去。" },
  { id: "sfx-add-ref", ref: "seed_ambient", text: "在@音频1这段已有音频的基础上，保持原有内容不变，在结尾处增加一声清晰的木门关闭的“砰”音效和随后的门锁咔哒声。" },
  { id: "sfx-remove",  ref: "seed_ambient", text: "请去除@音频1中的背景环境噪音和杂音，只保留干净清晰的主体人声，输出降噪后的音频。" },
  { id: "sfx-modify",  ref: null,          text: "生成一段立体声音效：一辆救护车鸣笛声从听者的左侧由远及近驶来，经过正前方，再向右侧由近及远驶去，声像需要有明显的从左到右移动的空间感。" },
];

function newestCustom() {
  const files = readdirSync(OUT).filter((f) => f.startsWith("huoshan_tts_custom_") && f.endsWith(".mp3"));
  let best = null, bestT = -1;
  for (const f of files) {
    const t = statSync(join(OUT, f)).mtimeMs;
    if (t > bestT) { bestT = t; best = f; }
  }
  return best;
}

const results = {};
for (const c of CASES) {
  const args = ["--experimental-strip-types", SCRIPT, "custom", c.text];
  if (c.ref) args.push("--audio-file", `${OUT}/${c.ref}.mp3`);
  process.stdout.write(`\n===== [${c.id}] 生成中 (${c.ref ?? "无参考"}) ... `);
  try {
    execFileSync("node", args, { stdio: "pipe", timeout: 180000 });
    const nf = newestCustom();
    if (nf) {
      const target = `case_${c.id}.mp3`;
      renameSync(join(OUT, nf), join(OUT, target));
      results[c.id] = target;
      process.stdout.write(`✓ -> ${target}`);
    } else {
      results[c.id] = null;
      process.stdout.write(`✗ 无输出文件`);
    }
  } catch (e) {
    results[c.id] = null;
    const msg = (e.stdout?.toString() || "") + (e.stderr?.toString() || e.message);
    const m = msg.match(/"message":\s*"([^"]+)"/) || msg.match(/(HTTP \d+[^\n]*)/);
    process.stdout.write(`✗ 失败: ${m ? m[1] : "见日志"}`);
  }
}
console.log("\n\n===== 结果映射 =====");
console.log(JSON.stringify(results, null, 2));
