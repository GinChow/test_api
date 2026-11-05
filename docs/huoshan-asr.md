# 火山引擎 ASR 测试脚本

日期：2026-10-28；执行者：Codex。

使用项目现有 Node.js + TypeScript 运行方式，无新增依赖。建议使用 Node.js 22.6+（本地验证为 25.2.1）。

在项目根目录 `.env` 添加：

```dotenv
HUOSHAN_ASR_API_KEY=你的豆包语音APIKey
# 可省略，默认模型 2.0
HUOSHAN_ASR_RESOURCE_ID=volc.seedasr.auc
```

优先读取 `HUOSHAN_ASR_API_KEY`，其次 `OPENSPEECH_API_KEY`，最后回退到 `ARK_API_KEY`。进程环境变量优先于 `.env`；已有 COS 配置无需重复添加。该值通过 `X-Api-Key` 发送给语音接口。

若返回 `401 / 45000010 / Invalid X-Api-Key`，当前密钥被语音服务拒绝。请到[豆包语音 API Key 管理](https://console.volcengine.com/speech/new/setting/apikeys?projectName=default)获取有效 Key，写入 `HUOSHAN_ASR_API_KEY`，无需更改其他业务使用的 `ARK_API_KEY`。仅更改环境变量名称不能让无效 Key 生效。鉴权失败后可以使用 `basic <已上传的COS音频URL>` 重新提交，无需重新上传文件。

```bash
# 官方样例音频：提交后自动轮询
npm run huoshan:asr:basic

# 自己的音频：必须是服务端能访问的 HTTP(S) URL
npm run huoshan:asr:basic -- 'https://example.com/audio.mp3'

# 本地音频：自动上传 COS、提交识别、轮询并保存结果
npm run huoshan:asr:file -- './voiceover_1.mp3'
npm run huoshan:asr:file -- './会议 录音.wav' --speaker

# 无扩展名链接需显式传格式；请求返回分句，可开启说话人分离
npm run huoshan:asr:basic -- 'https://example.com/download?id=123' --format wav --language zh-CN --speaker

# 仅提交，记录控制台输出的任务 ID
npm run huoshan:asr:submit -- 'https://example.com/audio.mp3'

# 查询一次；追加 --wait 则持续轮询
npm run huoshan:asr:query -- '任务ID'
npm run huoshan:asr:query -- '任务ID' --wait

# 自定义等待上限与输出位置，时间单位均为毫秒
npm run huoshan:asr:basic -- 'https://example.com/audio.mp3' --interval 5000 --max-wait 600000 --timeout 30000 --output ./output/asr

npm run huoshan:asr:basic -- --help
```

`basic` 未指定 URL 时使用官方文档样例。`file` 从本地扩展名推断格式，也可传 `--format`；上传前检查文件存在、非空、不超过 512 MB。默认提交 `model_name=bigmodel`，开启标点、ITN 和分句信息。资源 ID 可通过 `--resource-id` 切换到 `volc.bigasr.auc`；查询时需使用与提交相同的资源 ID。

本地文件模式还需在 `.env` 配置腾讯云 COS：

```dotenv
COS_SECRET_ID=你的SecretId
COS_SECRET_KEY=你的SecretKey
COS_BUCKET=你的存储桶名称-AppId
COS_REGION=ap-shanghai
```

复用 `src/cos-upload.ts`，对象路径为 `asr/<UUID>.<格式>`。本地 ASR 模式自动生成 HTTPS GET 签名 URL，支持私有桶；COS 凭证需具有上传和读取对象权限。链接有效期至少 4 小时，若 `--max-wait` 超过 3 小时，则按等待上限加 1 小时设置。上传后对象保留在 COS 中，不自动删除；上传或签名失败时不会提交 ASR。其他调用方不传签名有效期时仍返回原有普通 URL。无需配置 `KLING_API_KEY`。`COS_BUCKET`/`COS_REGION` 未设置时沿用现有上传脚本默认值 `tmp-media-1256938913`/`ap-shanghai`，建议明确填写自己的存储桶。

若查询返回 `45000006`，表示服务端下载音频失败。私有对象的无签名 URL 常返回 403；请使用本地文件模式生成签名 URL，或给 `basic` 传入有效的签名下载 URL。签名过期或 COS 凭证没有读取权限也可能导致失败。

提交使用 UUID 和 `X-Api-Sequence: -1`；查询使用返回的 `task_id`（响应未带 ID 时沿用提交 UUID），发送空 JSON 请求体。以响应头 `X-Api-Status-Code` 判断结果：`20000000` 成功，`20000001`/`20000002` 继续等待，其他状态（包括静音 `20000003`）作为异常报告。HTTP 错误、无状态头、非法 JSON 均以非零退出码结束。

成功后在 `output/` 保存完整响应 JSON（含任务 ID、状态和 logid）及 `.txt` 转写文本。默认每 5 秒查询，最长等待 3 小时；单次 HTTP 超时 30 秒。单次查询显示排队/处理中后正常退出；`--wait` 超时或请求异常以非零退出码结束。任务仍可用已打印的 ID 继续查询；脚本不会自动重新提交。

本地验证（模拟请求，不消耗服务额度）：

```bash
node --experimental-strip-types --test src/huoshan-asr.test.ts
npx tsc --noEmit --pretty false
```

接口依据：[任务提交](https://docs.volcengine.com/docs/doubao-voice/task-submission-http-1?lang=zh)、[结果查询](https://docs.volcengine.com/docs/doubao-voice/result-query-http-1?lang=zh)、[错误码](https://docs.volcengine.com/docs/doubao-voice/error-code-query?lang=zh)。
