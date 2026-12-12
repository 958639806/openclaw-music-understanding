# OpenClaw 音乐理解

一个 OpenClaw Skill 和 QQ 点评插件。用户可以发录音说「听听我这段唱得怎么样」，也可以在发歌后追问「副歌为什么听起来更有劲」。同一任务可以比较最多三份录音，也可以只分析指定时间段。

启用 QQ 插件后，主会话提交任务并回复任务号。独立的 Python 进程在后台取音频、提取音乐证据，插件将结果发回原 QQ 会话。分析期间用户可以继续聊天。单纯分享歌曲时，按普通聊天处理。

## 本地分析

需要 Python 3.11 或更新版本。在仓库根目录执行：

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python scripts/analyze.py --file /path/to/recording.wav --start 4 --end 24
```

Windows PowerShell：

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe scripts\analyze.py --file .\recording.wav --start 4 --end 24
```

脚本输出 JSON，包含分析范围、节拍与调性估计、能量和频带分布等证据。默认最多分析每份录音的前五分钟。文件可直接分析，`--url` 可处理受 yt-dlp 支持的公开链接，`--netease` 和 `--title` 通过自行配置的网易云桥接获取音频。网易云同名录音有歧义时会返回候选。

公开平台的取源能力取决于站点、网络和 yt-dlp。部分 YouTube 音轨还需要 yt-dlp 支持的 JavaScript 运行时。单个公开源有 120 MiB 下载上限，已知时长时有 15 分钟上限。

## 在 OpenClaw 的 QQ 会话使用

将本仓库检出到目标 Agent 的 `<workspace>/skills/music-understanding`，并按上节安装 Python 依赖。插件 1.0.2 适配 OpenClaw 2026.12.3，在 Gateway 宿主上调用 Python。安装时批准插件声明的会话读取权限，用于把点评请求绑定到发出请求的 QQ 消息。升级时请同时更新技能目录中的 Python 脚本和插件安装包。

```bash
python3 scripts/build_plugin.py /tmp/openclaw-music-review.tgz
openclaw plugins install /tmp/openclaw-music-review.tgz
openclaw skills info music-understanding
```

已有可收发消息的 QQ 渠道时，配置并启用 `music-review` 插件。将下列配置合并到现有 `openclaw.json`，并按实际路径修改 `skillDir`。若使用 `plugins.allow`，将 `music-review` 加入现有列表。

```json
{
  "plugins": {
    "entries": {
      "music-review": {
        "enabled": true,
        "config": {
          "skillDir": "/path/to/workspace/skills/music-understanding"
        }
      }
    }
  }
}
```

用 `openclaw plugins inspect music-review --runtime --json` 检查注册。QQ 回传依赖渠道提供可匹配的消息和运行标识，以及文本发送适配器。QQ 语音需先经渠道转写，口述点评请求和文字请求使用同一套触发规则。需要点评语音里实际唱的或弹的声音时，渠道还需提供可读的录音文件。可发一条带点评要求的录音，然后立即发另一个问题，检查任务回执、后续聊天与同会话回传。

群聊和私聊都可以先发一条网易云单曲链接，再追问「点评前 12 秒」。插件只从同一账号、同一会话、同一发送者最近 20 分钟的分享中选择来源。中间夹了一条视频时，追问上一首歌会优先选音频。渠道若重复检查同一次调用，只有消息、身份和参数一致才能沿用原绑定，执行后绑定即失效。

问「这首好听吗」时，点评会参考音量变化和节奏疏密，注明实际分析的时间段。问响度、调性或 BPM 时，会优先给出对应的测量值或估计。片段太短或证据不足时会说明限制。

后台队列默认保存在 `~/.local/share/openclaw-music-jobs`。可用 `MUSIC_UNDERSTANDING_JOB_STORE` 指定持久化目录。队列包含问题、音频引用、会话投递信息和分析结果，应放在只有 Gateway 服务账号可访问的位置。完成七天后，程序会在队列维护时清空任务请求和结果，保留路由与去重元数据。

建议将队列配置到空间充足的磁盘并使用绝对路径。后台下载和解码的临时文件也放在这个目录中，任务结束后清理。插件空闲时每 15 秒检查一次，有任务时每 2.5 秒检查一次。支持文件通知的系统还可在任务完成时提前检查。回传队列每页扫描 8 条，较早的消息暂时无法发送时，后续结果仍可投递。

## 可选的网易云桥接

公开版需要部署者提供有权获取对应音频的兼容服务。获取本地文件和其他公开平台音频可以独立使用。

| 环境变量 | 用途 |
| --- | --- |
| `MUSIC_UNDERSTANDING_NCM_BASE_URL` | HTTPS 桥接基址，例如 `https://music-bridge.example.com/ncm`。 |
| `MUSIC_UNDERSTANDING_NCM_TOKEN` | 桥接访问凭据，通过服务环境注入。 |
| `MUSIC_UNDERSTANDING_NCM_TOKEN_FILE` | 也可提供受限凭据文件，内容是一行令牌。 |
| `MUSIC_UNDERSTANDING_NCM_CACHE_DIR` | 可选缓存目录，包含按歌曲 ID 命名的子目录。 |

桥接应支持 `POST <base>/v1/source?id=<id>&quality=standard&use=download&relay=1`，使用 Bearer 验证。对允许完整下载的歌曲，返回包含 `provider: "netease"`、`trial: false`、`format`（`mp3` 或 `flac`）、`bytes`（文件字节数）和 `url`（`https://m<数字>.music.126.net/...`）的 JSON。可选的 `relayUrl` 格式为 `<base>/v1/relay/<32 位小写十六进制标识>/audio.<format>`。下载时优先使用中转地址。Bearer 凭据仅用于源查询。

如已持有授权音频，也可直接配置缓存。每个歌曲 ID 目录包含 `source.mp3` 或 `source.flac`，以及 `source.json`。清单字段为 `song_id`、`provider: "netease"`、`quality: "standard"`、`trial: false`、`format`、`bytes` 和小写十六进制 `sha256`。

## 本机测试

在仓库根目录用已安装依赖的 Python 和 Node.js 运行以下命令。

```bash
python -B -m unittest discover -s tests -p 'test_*.py'
node --test tests/*.test.mjs
```

默认测试使用合成数据。设置 `MUSIC_REVIEW_SDK_DIR`、`MUSIC_REVIEW_PLUGIN_DIR` 和 `MUSIC_REVIEW_VENV_DIR` 后，还会运行原生消息分发测试。这三个变量分别指向本机的 OpenClaw 包、可导入该 SDK 的已安装插件和技能 Python 虚拟环境。测试使用合成音频和模拟 QQ 发送器。

## 许可与上游

本仓库代码以 MIT 许可发布，见 [LICENSE](LICENSE)。音频证据由 [Music Evidence Engine v0.1.6](https://github.com/ALittleLov/music-evidence-engine/releases/tag/v0.1.6) 提供，该项目也是 [dsh-soundcheck](https://github.com/ALittleLov/dsh-soundcheck) 使用的分析引擎。引擎源码使用 MIT 许可，其他依赖按各自许可分发。
