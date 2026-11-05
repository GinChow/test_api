# 讯飞 suntone 语音评测测试

日期：2026-10-28；执行者：Codex。

依据[官方 API 文档](https://www.xfyun.cn/doc/voiceservice/suntone/API.html)及其 Python demo 实现。使用项目现有 TypeScript 运行方式、Node 原生 WebSocket，无新增依赖。建议 Node 22.6+，本地验证版本为 25.2.1。

在项目 `.env` 中添加从讯飞控制台 **suntone 服务**获取的凭证：

```dotenv
XFYUN_APP_ID=你的应用ID
XFYUN_API_KEY=你的APIKey
XFYUN_API_SECRET=你的APISecret
```

准备一段音频和实际朗读的参考文本：

```bash
npm run xfyun:suntone -- --audio ./sample.mp3 --text "您好，欢迎来到科大讯飞。"
npm run xfyun:suntone -- --audio ./english.mp3 --text "Hello world." --lang en --core sent
npm run xfyun:suntone -- --audio ./sample.mp3 --text-file ./reference.txt --core para
```

仅支持 MP3（接口编码 `lame`）、标准开源 Speex（`--encoding speex` 或 `speex-wb`）；单声道，采样率 16000/8000，位深 16/8。默认声明 16000Hz/16bit，不会检测或转换编码，参数必须匹配音频。WAV/PCM 不能直接上传。若已安装 FFmpeg，可转换：

```bash
ffmpeg -i input.wav -ac 1 -ar 16000 -c:a libmp3lame sample.mp3
```

参考文本为 1～4096 字符；脚本限制完整音频 base64 不超过 10MiB。支持 `cn/en/jp/kr/fr/de/ru/sp`，自动选择中英文或其他语种地址；账号仍需开通对应服务。评测类型为 `word/sent/para`，默认 `sent`。

默认一次上传（status=2，与官方 demo 的一次发送模式一致）。分帧示例：

2026-10-28 Codex：`--core para` 自动发送 `parameter.st.paragraph_need_word_score=1`，请求段落内的词级评分；服务端该参数默认关闭。历史输出不会自动补全，需要重新评测。此开关与 `core=word` 不同，后者是单字/词评测任务类型。

```bash
npm run xfyun:suntone -- --audio ./sample.mp3 --text "您好，欢迎来到科大讯飞。" --chunk-size 122 --interval 40
```

分帧大小单位为字节，间隔单位为毫秒；应按压缩码率、音频长度调整，并保证总超时覆盖上传和评测时间。默认总超时 120000ms，可通过 `--timeout` 修改。小于一帧的文件直接以 status=2 发送。

使用 `--dry-run` 检查输入、路由和帧数，不读取凭证、不联网；这不会验证实际音频编码或账号权限。使用 `--help` 查看全部参数。

成功后打印解码结果并保存 `output/xfyun_suntone_*.json` 和 `.txt`，可用 `--output` 更换目录。JSON 包含 sid、原始响应和解码结果；文本保留解码内容。异常返回非零退出码，涵盖业务错误、断连、无结果和超时。不会自动重试计费请求。

本地验证：

```bash
node --experimental-strip-types --test src/xfyun-suntone.test.ts
npx tsc --noEmit
```

自动测试使用模拟音频及模拟 WebSocket，不能替代真实音频、对应文本和有效凭证下的线上评测。

## 握手失败诊断（2026-10-28 Codex）

原生 WebSocket 不返回 HTTP 错误体，脚本在握手失败时追加一次仅握手诊断（5 秒上限，不发送音频），显示真实 HTTP 状态和服务端消息。`401 / apikey not found` 表示网关找不到当前 APIKey；请在讯飞控制台对应应用的 suntone 服务复制 APIKey、APISecret 和 APPID，确认服务已开通。`signature does not match` 需核对密钥配对。已有 shell 环境变量优先于 `.env`。
