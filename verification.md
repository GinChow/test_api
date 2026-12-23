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

## 2026-10-28 Codex：火山 ASR

本地模拟测试：7/7 通过；TypeScript 全项目检查退出 0；git diff --check 退出 0。
未进行真实远端测试：本次使用模拟响应验证协议和控制流，未验证账户权限、音频 URL 可达性或识别准确性。

## 2026-10-28 Codex：本地文件 ASR

9/9 本地模拟测试通过；全项目 TypeScript 检查及 git diff --check 通过。覆盖本地音频（中文/空格/大写扩展名）上传、URL 传递、结果保存、上传失败不提交，以及缺失/空文件/目录/非法格式拒绝。未实际调用 COS 或 ASR；对象权限和真实识别结果仍需服务端验证。

## 2026-10-28 Codex：复用 ARK_API_KEY

按用户指定优先读取 ARK_API_KEY，未设置时沿用原 ASR/OPENSPEECH 环境变量；COS 配置保持现有读取方式。rg 检索配置引用，apply_patch 更新脚本、帮助、说明及现有测试的凭证输入。本地 9/9 测试通过，tsc 与 git diff --check 通过。未读取密钥内容或调用真实服务。

## 2026-10-28 Codex：ASR 401 鉴权诊断

用户实测 COS 成功，ASR 401/45000010 Invalid X-Api-Key。web 检索官方提交文档与 APIKeyUsage，确认豆包语音控制台 Key 来源；rg 核对当前优先级。apply_patch 改为专用语音 Key 优先，保留 ARK 回退；增加明确鉴权错误及文档。新增回归验证优先级、回退和 401 提示。11/11 本地测试、tsc、git diff --check 通过。尚需有效语音 Key 才能验证真实服务；未读取密钥或重传音频。

## 2026-10-28 Codex：修复 COS 私有对象下载失败

- 证据：用户查询返回 45000006；curl -I 原对象 URL 返回 403。读取本地 COS SDK 的 GetObjectUrlParams 与实现，确认 GET/Sign/Expires/Protocol 和回调支持。
- 实现：uploadFile 增加可选签名有效期参数；ASR file 使用 SDK 生成 GET 签名 URL，有效期 max(4小时, max-wait+1小时)。其他调用方保持普通 URL 行为。加入下载失败提示和文档。
- 本地验证：12/12 测试通过（包括签名参数、签名 URL 传递、上传/签名失败不提交、下载错误）；tsc 与 git diff --check 退出 0。
- 真实验证：复用已上传对象 asr/880c3c37-9fb4-404a-a429-882ef79f4ad6.mp3，使用本地环境凭证签名；GET Range 返回 206，ASR 提交及查询均成功，任务 142b1e2a-d052-424e-aa9c-89de687f4e15。未重传音频，未打印密钥或签名 URL。
- 输出：output/huoshan_asr_1793175524432_7506af13-8ee2-43be-9959-01aff51fa535.json 和 .txt。
- 审查：通过；解决实际阻塞。后续仍需凭证拥有对象读取权限且 URL 在服务端下载时未过期。

## 2026-10-28 Codex：讯飞 suntone

本地 6/6 测试通过，覆盖官方签名向量、语言路由、帧状态及音频重组、gzip/中文解码、CLI 保存、错误/超时/断连、参数及帮助。tsc、git diff --check、真实本地文件 dry-run 通过。详见 .codex/testing.md。没有调用真实讯飞服务：尚未指定用于评测的音频及匹配文本，线上权限和真实评分仍待验证。

## 2026-10-28 Codex：suntone 握手失败诊断

- 请求：诊断已配置密钥但连接失败。sequential-thinking 等工具仍不可用，使用直接协议探测、官方文档与本地验证。
- exec_command 读取脚本和 git 状态；web 复核官方协议；Node 仅输出凭证存在性/长度/空白/来源（无值），确认 .env 三项正常读取，无 shell 覆盖。
- https WebSocket upgrade 探测返回 HTTP 401，响应 HMAC signature cannot be verified: apikey not found。根因是当前 APIKey 未被服务端识别，不能断言具体复制来源。
- ffprobe 确认源音频 44100Hz 双声道；ffmpeg 生成 output/suntone_aar_26cb1c45788c4639ad2ec9a4ec24b9a4_16k_mono.mp3，复查 16000Hz 单声道。
- apply_patch 添加握手失败后 5 秒诊断及错误分类，不发送音频；新增回归测试与文档。
- 本地 7/7 测试、tsc、git diff --check 通过；真实 CLI 使用用户文本与转换音频确认能显示 HTTP 401 和 apikey not found，尚未通过鉴权，未完成评分。
- 审查：通过；仍需用户在讯飞控制台确认有效的 suntone APIKey/APISecret，脚本无法代替账号侧配置。

## 2026-10-28 Codex：截图核对并完成真实评测

用户截图证明 SUNTONE 服务已开通。exec_command 本地比较仅输出相等性，确认 APPID 一致、APIKey 与 APISecret 对调；使用 Python 仅交换 .env 两项，未记录密钥。沿用已转换 16kHz 单声道音频及用户原文执行 para 评测成功，sid=ase000ec4db@hu1a181c6541e05c4882。输出：output/xfyun_suntone_1793178621817_72413ac5-1bdb-42d1-95e8-ef974f90eb4b.json 及同名 .txt。没有修改脚本代码，无需重跑已有代码测试。根因已确认并修复；真实调用成功。

## 2026-10-28 Codex：补全段落词级评分

读取历史结果确认仅 sentences 无 details；web 复核官方 paragraph_need_word_score 默认 0。apply_patch 对 para 自动发送 1，其他模式不传；补充回归测试和说明。8/8 本地测试、tsc、git diff --check 通过。使用相同音频与历史 refText 真实重跑成功，新结果 output/xfyun_suntone_1793178891699_cf82e9b4-475d-4e7a-8e14-a808019a23ff.json；确认 result.result.sentences[].details[] 共 93 项（16 句），含 word、overall、overall_pron、tone 等。保留原结果。审查通过。

## 2026-11-06 Codex：OpenLux Grok Imagine

- 已完成：`src/openlux-grok-video.ts`、15 项 `node:test` 测试、5 个 npm 命令与 `docs/openlux-grok-video.md`。
- 功能测试：`node --experimental-strip-types --test src/openlux-grok-video.test.ts`，15/15 通过。覆盖文生/图生/编辑/查询、原生与代理响应、HTTP 400/401、非 JSON、请求和响应体超时、轮询上限、失败终态、完整下载及失败恢复。
- 冒烟：5 个 npm 入口 dry-run、帮助及本地 `test.webp` data URL 构造通过；GET 任务 ID 正确编码且无请求体。
- 静态检查：`npx tsc --noEmit --pretty false`、`git diff --check` 均退出 0。
- 完整输出见项目 [.codex/testing.md](.codex/testing.md) 和 [.codex/grok-tests.log](.codex/grok-tests.log)，包含测试和各 npm 预演的实际输出；无失败测试。
- 真实 API 未执行：本次依据文档实现并本地模拟验证，未创建付费视频任务。OpenLux 真实响应、模型权限、data URL 透传及显式编辑比例/分辨率是否受支持仍未验证，已在使用说明列明。

## 2026-11-21 Claude：OpenLux Gemini 图片生成

- 新增 `src/openlux-gemini-image.ts`（basic / base64 / pro / edit / custom）、9 项 `node:test` 测试、5 个 `openlux:gemini-image:*` npm 命令。
- 单元测试：`node --experimental-strip-types --test src/openlux-gemini-image.test.ts` 9/9 通过；`npx tsc --noEmit` 通过；4 个预设 dry-run 请求体正确。
- 真实调用：`basic -m gemini-2.5-flash-image` 成功（HTTP 200，34.9s），`response_format=url` 时图片位于 `parts[].fileData.fileUri`，已下载 PNG。`gemini-2.5-flash-image-preview` 返回 404 No available channel，默认模型已改为正式版。base64 / pro / edit 未真实调用。
- 2026-11-21 追加：`MODELS` 加入 `gemini-3-pro-image`、`gemini-3.1-flash-image`，3.1 专属比例/512 判断改为前缀匹配。真实调用均 HTTP 200：`gemini-3-pro-image`（url，3:4/2K）→ 1792×2400 JPG，41.7s；`gemini-3.1-flash-image`（默认 base64，1:4/512）→ 256×1024 JPG，35.1s，图片在 `inlineData`。9/9 测试、tsc 通过。
- 2026-11-21 追加：pro / edit 预设默认模型改为正式版 `gemini-3-pro-image` / `gemini-3.1-flash-image`。`edit` 真实调用 HTTP 200（15.8s，1MB 参考图 inlineData 上传正常）→ 1024×1024 JPG。

## 2026-11-23 Claude：OpenLux VEO 视频

- 新增 `src/openlux-veo-video.ts`（basic / frames / components / custom / query）、10 项 `node:test` 测试、5 个 `openlux:veo:*` npm 命令。
- 单元测试 10/10 通过；`npx tsc --noEmit` 通过；frames dry-run 请求体正确。
- 真实调用：文档中的 `veo3.1-fast` 返回 404 model_not_found；`/v1/models` 显示当前 token 只有 `veo_3_1`、`veo_3_1-fast`、`veo_3_1-components`，默认模型已改用这些。
- `basic`（veo_3_1-fast）HTTP 200，任务 `task_rKUKIgso9LLG8mmzHsGQCEc6uODq1wNc`，状态流转 queued → in_progress → completed，耗时约 81s；结果在顶层 `video_url`，已下载 1280×720 MP4（4.5MB）。响应为 OpenAI videos 风格（object/progress/task_id），与文档示例不同，脚本已兼容。
- 2026-11-23 追加：本地图片改为上传腾讯云 COS 换 URL（复用 `cos-upload.ts`，去掉 data URL 方式）。实测存储桶私有读，公开 URL 匿名访问 403，改用 1 小时签名 URL（GET 200）。`frames --image test.webp` 真实调用 HTTP 200，105s 完成，已下载 MP4（1.6MB）。用未签名 URL 提交时 OpenLux 返回 503 "model service is temporarily unavailable"，与图片拉不到有关的可能性较大，但未单独证实。11/11 测试、tsc 通过。
- 2026-11-23 追加：`basic --model veo_3_1` 真实调用 HTTP 200，任务 task_PJAN12r4Tss1YBv3Fg2QOsIfsnVflsv9，服务端耗时 82s（脚本计 103s），1280×720 / 7.93s / h264+aac MP4（4.7MB）。
- 未真实调用：components、首尾帧双图。

## 2026-11-23 Claude：OpenLux 万相（Wan）视频

- 新增 `src/openlux-wan-video.ts`（basic / custom / query）、9 项 `node:test` 测试、3 个 `openlux:wan:*` npm 命令。
- 单元测试 9/9 通过；`npx tsc --noEmit` 通过；basic dry-run 请求体与文档示例结构一致。
- `/v1/models` 可用 wan 模型：wan2.5-i2v-preview、wan2.6-i2v、wan3.0-video（另有 happyhorse-* 系列未接入）。
- 真实调用 `basic`（wan2.5-i2v-preview，文档示例图，480P，audio=true）：HTTP 200，任务 63dc8820-c316-422b-819f-e1b88e4222f9，PENDING → RUNNING → SUCCEEDED，68s；响应与 DashScope 原生一致，视频在 `output.video_url`（阿里云 OSS 签名链接），usage `{SR:480,duration:5}`，已下载 MP4（1.66MB）。
- 未真实调用：wan2.6-i2v、wan3.0-video、本地图片 COS 上传路径。

## 2026-11-30 Claude：Mureka 生成配乐

- 来源：platform.mureka.ai 文档站内嵌 OpenAPI（InstrumentalGenerateReq / InstrumentalTask），`POST /v1/instrumental/generate` + `GET /v1/instrumental/query/{task_id}`。
- 新增 `src/mureka-instrumental.ts`（basic/custom/query）与 `src/mureka-instrumental.test.ts`。
- 本地模拟测试 9/9 通过；`npx tsc --noEmit` 无新增错误；`git diff --check` 通过；dry-run 请求体符合文档示例。
- 未执行真实接口调用：会消耗 Mureka 额度（按生成数量计费）。
- 真实测试（同日，用户授权）：`npm run mureka:instrumental:basic` 成功，任务 174674730287105，auto 实际解析为 mureka-9.5，约 62s 完成，下载 mp3 5.7MB / 177.9s。实际返回的 choices 不带 `index`，脚本按数组下标命名文件。
