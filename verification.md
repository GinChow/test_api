# Verification

- Date: 2026-04-25
- Executor: Codex

## Result

- TypeScript validation passed with `npx tsc --noEmit`.
- New Yunwu `gpt-image-2` script local validation paths passed and prevented invalid requests before network/API usage.
- Response parsing now supports both standard image `data[]` payloads and Yunwu chat-completion style `choices[].message.content` payloads.
- New Yunwu `gpt-image-2-all` script passed type checking and local negative validations for unsupported size and more than 5 input images.
- New Yunwu `gpt-image-2` edit script passed type checking and local negative validations for missing image and unsupported size.
- `gpt-image-2` edit custom mode now supports `--prompt-file <path>` for long prompts and was locally validated without making an API request.
- `gpt-image-2` edit custom mode now accepts provider extended sizes such as `3840x2160`; validated locally without making an API request.
- Added Yunwu Nano Banana Pro script for `gemini-3-pro-image-preview`; type checking and local negative validations passed without making an API request.
- Generalized Yunwu Gemini image script supports `gemini-2.5-flash-image`, `gemini-2.5-flash-image-preview`, `gemini-3-pro-image-preview`, and `gemini-3.1-flash-image-preview`; type checking and unsupported-model validation passed.
- Added direct Google Gemini API Nano Banana REST script using `GOOGLE_API_KEY`; type checking and local negative validations passed without making an API request.

## Deferred

- Live image generation/editing was not run because it may consume paid provider quota. Run `npm run yunwu:gpt-image-2:basic`, `npm run yunwu:gpt-image-2-all:basic`, or `npm run yunwu:gpt-image-2:edit` when ready to execute the real provider smoke test.

## 2026-04-30 Codex - Yunwu MJ Imagine 测试脚本

- `npx tsc --noEmit --pretty false`：通过。
- `node --experimental-strip-types src/yunwu-mj-imagine.ts unknown`：通过，未知测试名按预期失败。
- `node --experimental-strip-types src/yunwu-mj-imagine.ts custom`：通过，缺少 prompt 时按预期输出用法。
- `node --experimental-strip-types src/yunwu-mj-imagine.ts custom Cat --botType BAD`：通过，非法 botType 按预期失败。
- 未执行真实接口提交：会请求 `https://yunwu.ai/mj/submit/imagine` 并可能消耗账号额度。
- `--prompt-file` 增强验证：`npx tsc --noEmit --pretty false` 通过；不存在文件按预期失败；存在文件可被读取，并在后续非法 botType 校验处失败，未触发真实网络请求。
- 参考图 base64 格式修正：`base64Array` 现在提交完整 `data:image/<type>;base64,<data>`；`npx tsc --noEmit --pretty false` 通过；完整 data URL 可解析；非法 base64 会在本地提前失败。
- Python 调用脚本对齐：补齐提交摘要、响应文本 JSON 解析、网络异常包装和成功任务 ID 提示；`npx tsc --noEmit --pretty false` 通过，本地参数错误路径通过。
- MJ 异步查询：新增 `query <taskId>` 与提交后 `--wait` 轮询；`npx tsc --noEmit --pretty false` 通过；本地用法和参数解析路径通过。真实查询未执行，避免依赖远端任务 ID。
