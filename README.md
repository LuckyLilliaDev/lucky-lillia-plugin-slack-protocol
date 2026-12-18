# Slack 协议

通过 Slack **Socket Mode** 将 Slack 工作区机器人接入 LuckyLillia，无需公网 IP 或 Webhook 服务器。它注册为中立层 Bot（平台 `slack`），因此：

- LuckyLillia 插件的指令与 `bot/message` 中间件无需改动即可在 Slack 频道、私密频道、群组私信和一对一私聊中使用；
- Satori 适配器会将其作为 `slack` login 暴露给外部客户端。

## 开始使用

1. 前往 [Slack Apps 控制台](https://api.slack.com/apps) 点击 **Create New App → From a manifest**。
2. 在 LuckyLillia WebUI 的「Slack」设置页展开「Slack App Manifest（一键建应用模板）」，复制 YAML 粘贴创建应用。
3. 在应用的 **Basic Information → App-Level Tokens** 生成带 `connections:write` 权限的 App-Level Token（`xapp-...`）。
4. 在 **Install App** 将应用安装到工作区，复制 **Bot User OAuth Token**（`xoxb-...`）。
5. 在 WebUI「Slack」页面填入 `Bot Token` 与 `App-Level Token`，点击「测试连接」确认无误后保存。

一个插件条目对应一个 Slack 工作区机器人；如需接入多个工作区，添加多个插件条目即可。如需网络代理，启用内置「代理」插件后 HTTP 与 WebSocket 均会自动生效。

## ID 约定

| 对象 | ID |
|---|---|
| 工作区（Guild） | Slack `team_id`（如 `T01234567`） |
| 公开/私密频道、多人私聊 | Slack `channel_id`（如 `C01234567`、`G01234567`） |
| 一对一私聊（DM） | `private:<channel_id>`（如 `private:D01234567`），`channel.type = 1` |
| 消息 / 话题回复 | Slack 消息时间戳 `ts`（如 `1710000001.000100`） |

## 能力与消息映射

- **声明特性**：`message.markdown`、`message.button`、`message.card`、`message.proactive`（不声明 `guild.plain`，工作区为 Guild，频道为 Channel）。
- **发送**：支持标准 Satori 元素与 Slack `mrkdwn`、`<markdown>`、`<card>`（Block Kit `section` + 可选图片）、`<button>`/`<button-group>`（Block Kit `actions`）、`<quote id="..."/>`（线程回复 `thread_ts`），以及基于现代 3 步外部上传接口（`files.getUploadURLExternal` → 二进制上传 → `files.completeUploadExternal`）的图片、音频、视频和文件上传。
- **接收**：解码 Slack `mrkdwn`（加粗、斜体、删除线、行内代码、代码块、链接、`<@U...>`、`<!here>`/`<!channel>`、`<#C...>`）、线程引用（`<quote id="thread_ts"/>` 置于首位）、`interactive` 按钮点击（`interaction/button` 或指令按钮触发消息）以及带鉴权下载到本地缓存目录的 `file://` 媒体文件（不泄露 Bot Token）。
- **可靠性**：所有 Socket Mode 信封立即返回 `{ envelope_id }` ACK；按 `envelope_id` / `event_id` 去重；`UpdateQueue` 顺序执行并跳过离线超过 5 分钟的旧消息（保留按钮交互）；遇到 `disconnect`（`refresh_requested` / `warning` / `link_disabled`）自动重连。
- **事件**：`message-created`、`message-updated`、`message-deleted`、`reaction-added`、`reaction-removed`、`channel-added`、`channel-updated`、`channel-deleted`、`guild-member-added`、`guild-member-removed`、`interaction/button`，以及原始 `internal`（`_type: 'slack/<type>'`）。
- **Satori 方法**：`sendMessage`、`sendPrivateMessage`、`getMessage`、`editMessage`、`deleteMessage`、`getMessageList`、`getUser`、`getGuild`、`getGuildList`、`getChannel`、`getChannelList`、`createDirectChannel`、`getGuildMember`、`getGuildMemberList`、`createReaction`、`deleteReaction`、`getReactionList`。

### `bot.internal`

支持通过分组属性（同时兼容 Satori `/v1/internal/<group>/<method>`）或通用 `call(method, data)` 调用任意 Slack Web API：

```ts
import { internalOf } from '@luckylillia-dev/plugin-sdk'
import type {} from '@luckylillia-dev/plugin-slack-protocol'

const slack = internalOf(session.bot, 'slack')
await slack?.pins.add({ channel: session.channelId, timestamp: session.messageId })
await slack?.call('chat.postEphemeral', { channel: session.channelId, user: session.userId, text: '仅你可见' })
```

## 开发

```sh
npm install
npm run check
npm test
npm run build
```

## 许可

GPL-2.0
