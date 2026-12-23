# OpenLux Grok Imagine 视频测试

日期：2026-11-06；执行者：Codex。

脚本：`src/openlux-grok-video.ts`。使用项目现有 Node.js TypeScript 运行方式，无新增依赖。

## 配置

在项目 `.env` 设置 `OPENLUX_API_KEY`，与已有 OpenLux 脚本共用。可选配置：

```dotenv
OPENLUX_API_KEY=你的OpenLux密钥
OPENLUX_GROK_API_BASE=https://api.openlux.ai
OPENLUX_TIMEOUT_MS=120000
```

Base URL 不包含 `/v1`。终端已有环境变量优先于 `.env`。

## 运行示例

```bash
# 文生：默认 grok-imagine-video，4 秒，16:9，480p；自动轮询并下载
npm run openlux:grok:basic

# 自定义文生：默认只提交，加 --poll 后等待完成并下载
npm run openlux:grok:custom -- --prompt "镜头缓慢掠过清晨的湖面" --duration 4 --ratio 16:9 --resolution 480p --poll

# 图生：公开图片 URL，或者本地图片；默认只提交
npm run openlux:grok:i2v -- --image-url "https://example.com/input.png" --prompt "让水面泛起涟漪" --poll
npm run openlux:grok:i2v -- --image-file ./test.webp --prompt "镜头缓慢推进" --poll

# 编辑：默认只提交；源视频须为服务端可访问的 URL
npm run openlux:grok:edit -- --video-url "https://example.com/input.mp4" --prompt "Give the woman a silver necklace" --poll

# 按用户提供的 OpenLux 编辑示例，显式传入比例及分辨率
npm run openlux:grok:edit -- --video-url "https://example.com/input.mp4" --ratio 16:9 --resolution 480p --poll

# 查询一次；或继续轮询已有任务
npm run openlux:grok:query -- "任务ID"
npm run openlux:grok:query -- "任务ID" --poll --interval 10000 --max-retries 90

# 仅打印请求，不联网、不需要密钥
npm run openlux:grok:basic -- --dry-run
npm run openlux:grok:edit -- --video-url "https://example.com/input.mp4" --dry-run

# 帮助
npm run openlux:grok:custom -- --help
```

将示例的 `example.com` 地址替换成实际素材地址。`custom` 也接受 `--image-url`/`--image-file`；每次只能提供一张图片，二者互斥。本地 PNG/JPG/JPEG/WebP 编码为图片 data URL，实际请求字段为 `image: { url: ... }`，不使用 multipart。

生成默认提示词为 `A serene lake at sunrise with mist rolling over the water`。编辑默认提示词为 `Give the woman a silver necklace`。支持 `--model` 覆盖 Grok Imagine Video 系列模型；具体可用型号、时长、比例与分辨率以 OpenLux 账户及服务端校验为准。

## 请求与响应约定

| 模式 | 请求 |
| --- | --- |
| 文生/图生 | `POST /v1/videos/generations`，JSON |
| 编辑 | `POST /v1/videos/edits`，JSON，源视频使用 `video.url` |
| 查询 | `GET /v1/videos/{id}`，任务 ID 路径编码，无请求体 |

API 请求包含 `Authorization: Bearer ...`、`Content-Type: application/json`、`Accept: application/json`。生成正文默认如下：

```json
{
  "model": "grok-imagine-video",
  "prompt": "A serene lake at sunrise with mist rolling over the water",
  "duration": 4,
  "aspect_ratio": "16:9",
  "resolution": "480p"
}
```

用户提供的创建/编辑 `Response 200` 展示的是请求参数，未定义真实创建响应。脚本支持根级 `id`、`request_id`、`task_id`，以及 `data`/`detail` 包装中的对应字段；优先使用根级任务 ID。没有任务 ID 时保存原始响应并报错。

查询支持 OpenLux 的 `status`/`video_url` 和 xAI 原生的 `status`/`video.url`；成功状态为 `done`/`completed`/`succeeded`/`success`，失败状态为 `failed`/`error`/`expired`/`cancelled`/`canceled`/`rejected`。仅返回输出视频地址而没有状态时也可完成；有 `pending` 等状态时不会因提前出现 URL 而结束。成功状态没有视频地址会报错。脚本不会从 `detail.input` 搜索结果地址。

OpenLux 编辑示例含 `aspect_ratio`/`resolution`，而 xAI 原生编辑文档说明这两项与 `duration` 不支持。因此编辑默认省略两项，只在显式传 `--ratio`/`--resolution` 时按 OpenLux 示例透传；编辑不接受 `--duration`。用户提供的 GET 文档列出了 multipart 请求体，本脚本遵循 GET 查询语义不发送该请求体。

## 输出与失败恢复

默认保存到项目 `output/`，可用 `--output <dir>` 修改：

- `openlux_grok_<时间戳>_<UUID>_create.json`：创建响应。
- `openlux_grok_<时间戳>_<UUID>_query.json`：最近一次成功读取的查询响应，轮询时更新。
- `openlux_grok_<时间戳>_<UUID>.mp4`：成功后下载的视频；`--no-download` 可跳过。

HTTP 错误会显示状态码和原始错误正文，包括请求 ID。无效 JSON、业务错误、失败终态、缺少结果、空下载及超时均返回非零退出码。单次查询处于处理中时正常退出，可再次查询。默认每 10 秒查询一次，最多查询 90 次，首次立即查询；`--max-retries` 表示总查询次数，不是失败重试次数。轮询总时长还受每次 HTTP 请求耗时影响。

POST 不自动重试。网络中断或轮询达到上限后，若已取得任务 ID，使用 `query` 继续查询。响应 JSON 在视频下载前保存，因此下载失败也能保留结果地址。

## 本地验证与来源

```bash
node --experimental-strip-types --test src/openlux-grok-video.test.ts
npx tsc --noEmit --pretty false
```

自动测试模拟响应和下载，不创建远端视频任务。OpenLux 的真实响应、账户可用模型、图片 data URL 透传及编辑参数支持尚需真实调用验证。

- OpenLux 契约：用户在本轮对话提供的三个接口文档，Base URL 为 `https://api.openlux.ai`。
- xAI 原生图生字段：[Image-to-video](https://docs.x.ai/developers/model-capabilities/video/image-to-video)。
- xAI 异步响应：[Imagine](https://docs.x.ai/developers/model-capabilities/imagine)。
- 原生编辑限制：[Video editing](https://docs.x.ai/developers/model-capabilities/video/editing)。
- 项目模式：`src/openlux-seedance2.ts`、`src/huoshan-asr.ts`、`src/huoshan-asr.test.ts`。
