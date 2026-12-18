import { Schema } from '@luckylillia-dev/plugin-sdk'

export interface Config {
  botToken: string
  appToken: string
  apiBase: string
  ignoreBotMessages: boolean
  /** Max inbound media download size in bytes; 0 disables downloading */
  mediaMaxSize: number
  /** Days to keep cached inbound media files */
  mediaCacheDays: number
}

export const DEFAULT_API_BASE = 'https://slack.com/api'
export const DEFAULT_MEDIA_MAX_SIZE = 20 * 1024 * 1024

export const BOT_TOKEN_PATTERN = /^xoxb-[\w-]{10,}$/
export const APP_TOKEN_PATTERN = /^xapp-[\w-]{10,}$/

// Root Schema.object so WebUI SchemaForm renders native inputs instead of falling back to raw JSON.
export const Config: Schema<Config> = Schema.object({
  botToken: Schema.string().role('secret').default('')
    .description('Bot Token（xoxb-...）：在 Slack App 的 OAuth & Permissions 页面安装到工作区后获得'),
  appToken: Schema.string().role('secret').default('')
    .description('App-Level Token（xapp-...）：在 Slack App 的 Basic Information → App-Level Tokens 生成，需勾选 connections:write 权限'),
  apiBase: Schema.string().role('link').default(DEFAULT_API_BASE)
    .description('Slack Web API 地址：默认官方接口 https://slack.com/api，使用反向代理或兼容网关时修改'),
  ignoreBotMessages: Schema.boolean().default(true)
    .description('忽略机器人消息：开启后不处理其他机器人及本机器人发出的消息事件，避免循环回复'),
  mediaMaxSize: Schema.natural().min(0).default(DEFAULT_MEDIA_MAX_SIZE)
    .description('媒体下载上限（字节）：收到的图片、音频、视频与文件不超过此字节数时下载到本地供插件使用（默认 20 MB，即 20971520 字节；0 为不下载）'),
  mediaCacheDays: Schema.natural().min(1).default(7)
    .description('媒体缓存保留天数：下载到本地的媒体文件保留天数'),
}) as Schema<Config>
