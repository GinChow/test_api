import { getApi } from "./common.ts";

const API_PATH = "/general/custom-voices";

async function main() {
  const voiceId = process.argv[2];
  if (!voiceId) {
    console.error("用法: node --experimental-strip-types src/query-voice.ts <voice_id>");
    process.exit(1);
  }

  console.log(`\n========== 查询自定义音色: ${voiceId} ==========`);
  await getApi(`${API_PATH}/${voiceId}`);
}

main().catch((err) => {
  console.error("执行出错:", err);
  process.exit(1);
});
