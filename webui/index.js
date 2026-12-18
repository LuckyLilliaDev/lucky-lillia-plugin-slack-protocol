// Plain ES module, no build step: React and the SDK come from the WebUI's import map.
import { createElement as h, useEffect, useMemo, useState } from 'react'
import {
  Icon,
  SchemaForm,
  useBots,
  usePluginConfig,
  usePluginContext,
  usePlugins,
  usePluginStatus,
} from '@luckylillia-dev/plugin-sdk/webui'

export const name = '@luckylillia-dev/plugin-slack-protocol'

const LINKS = [
  { label: 'Slack Apps 控制台', href: 'https://api.slack.com/apps' },
  { label: '使用说明', href: 'https://github.com/LuckyLilliaDev/lucky-lillia-plugin-slack-protocol#readme' },
]

const ADVANCED_FIELDS = ['apiBase', 'ignoreBotMessages', 'mediaMaxSize', 'mediaCacheDays']

export const SLACK_MANIFEST_YAML = `display_information:
  name: LuckyLillia Bot
  description: LuckyLillia Slack Socket Mode 机器人
  background_color: "#4A154B"
features:
  bot_user:
    display_name: LuckyLillia
    always_online: true
oauth_config:
  scopes:
    bot:
      - app_mentions:read
      - channels:history
      - channels:read
      - chat:write
      - files:read
      - files:write
      - groups:history
      - groups:read
      - im:history
      - im:read
      - im:write
      - mpim:history
      - mpim:read
      - reactions:read
      - reactions:write
      - team:read
      - users:read
settings:
  event_subscriptions:
    bot_events:
      - app_mention
      - channel_created
      - channel_deleted
      - channel_rename
      - member_joined_channel
      - member_left_channel
      - message.channels
      - message.groups
      - message.im
      - message.mpim
      - reaction_added
      - reaction_removed
      - team_join
  interactivity:
    is_enabled: true
  org_deploy_enabled: false
  socket_mode_enabled: true
  token_rotation_enabled: false`

const stack = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 16, minWidth: 0 }
const sectionStack = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 14, minWidth: 0 }
const cardPadding = 'clamp(14px, 4vw, 24px)'
const subCardPadding = 'clamp(14px, 4vw, 20px)'
const accordionHeaderPadding = '12px clamp(12px, 3.5vw, 18px)'
const accordionBodyPadding = '16px clamp(12px, 3.5vw, 20px)'
const mutedStyle = { fontSize: 12, lineHeight: 1.6, margin: 0, overflowWrap: 'anywhere', minWidth: 0 }
const errorStyle = { fontSize: 12, lineHeight: 1.6, margin: 0, color: 'rgb(239 68 68)', overflowWrap: 'anywhere', minWidth: 0 }
const actionBtnStyle = { whiteSpace: 'nowrap', flexShrink: 0, maxWidth: '100%' }
const iconBtnStyle = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 8,
  whiteSpace: 'nowrap',
  flexShrink: 0,
  maxWidth: '100%',
}
const preStyle = {
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  fontSize: 12,
  lineHeight: 1.55,
  margin: 0,
  padding: '12px 14px',
  borderRadius: 10,
  overflowX: 'auto',
  whiteSpace: 'pre',
  maxWidth: '100%',
  minWidth: 0,
  boxSizing: 'border-box',
}

const BADGE_STYLE = {
  green: { color: 'rgb(22 163 74)', background: 'rgba(34, 197, 94, 0.14)' },
  blue: { color: 'rgb(2 132 199)', background: 'rgba(14, 165, 233, 0.14)' },
  amber: { color: 'rgb(217 119 6)', background: 'rgba(245, 158, 11, 0.14)' },
  red: { color: 'rgb(220 38 38)', background: 'rgba(239, 68, 68, 0.14)' },
}

const STATUS_INFO = {
  1: { label: '在线', ...BADGE_STYLE.green },
  2: { label: '连接中', ...BADGE_STYLE.blue },
  3: { label: '断开中', ...BADGE_STYLE.amber },
  4: { label: '重连中', ...BADGE_STYLE.amber },
  0: { label: '离线', ...BADGE_STYLE.red },
}

function statusOf(status) {
  return STATUS_INFO[status] ?? STATUS_INFO[0]
}

function pill(label, palette) {
  return h('span', {
    style: {
      fontSize: 12,
      fontWeight: 500,
      padding: '3px 10px',
      borderRadius: 9999,
      flexShrink: 0,
      whiteSpace: 'nowrap',
      maxWidth: '100%',
      color: palette.color,
      background: palette.background,
    },
  }, label)
}

function Chevron({ open }) {
  return h('svg', {
    xmlns: 'http://www.w3.org/2000/svg',
    viewBox: '0 0 24 24',
    width: 18,
    height: 18,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    style: {
      flexShrink: 0,
      transform: open ? 'rotate(180deg)' : 'rotate(0deg)',
      transition: 'transform 0.18s ease',
    },
  }, h('path', { d: 'm6 9 6 6 6-6' }))
}

function formatBotIdentity(data) {
  const handle = data.user ? `@${data.user}` : data.botUserId
  const details = []
  if (data.team) details.push(`工作区 ${data.team}`)
  if (data.botUserId) details.push(`ID ${data.botUserId}`)
  if (data.socketModeOk) details.push('Socket Mode 可用')
  if (typeof data.latency === 'number') details.push(`耗时 ${data.latency} ms`)
  return `${handle}（${details.join('，')}）`
}

function describeProxyPlugin(plugins) {
  if (!plugins) {
    return {
      key: 'loading',
      badge: '检测中',
      palette: BADGE_STYLE.blue,
      text: '正在检测内置「代理」插件状态…',
      action: '',
    }
  }
  const entry = plugins.find(item => item.name === 'builtin:proxy')
  if (!entry || entry.disabled) {
    return {
      key: 'disabled',
      badge: '未启用',
      palette: BADGE_STYLE.amber,
      text: '未启用内置「代理」插件（当前为直连）。如所在网络访问 Slack 不稳定，可启用并配置「代理」插件。',
      action: '去启用代理',
    }
  }
  if (entry.notice) {
    return {
      key: `notice:${entry.notice}`,
      badge: '待配置',
      palette: BADGE_STYLE.amber,
      text: `「代理」插件已启用，但尚未完成配置：${entry.notice}`,
      action: '去配置代理',
    }
  }
  if (entry.state === 'failed') {
    return {
      key: `failed:${entry.error ?? ''}`,
      badge: '异常',
      palette: BADGE_STYLE.red,
      text: `「代理」插件启动失败${entry.error ? `：${entry.error}` : ''}，请前往插件页检查。`,
      action: '去查看',
    }
  }
  if (entry.state !== 'active') {
    return {
      key: `state:${entry.state}`,
      badge: '启动中',
      palette: BADGE_STYLE.blue,
      text: '「代理」插件正在准备中，就绪后会自动接管 Slack HTTP 与 Socket Mode 请求。',
      action: '查看插件',
    }
  }
  return {
    key: 'active',
    badge: '已启用',
    palette: BADGE_STYLE.green,
    text: '已启用内置「代理」插件，Slack Web API、Socket Mode WebSocket 与媒体下载均自动通过它连接。',
    action: '代理设置',
  }
}

function ProxyStatusBanner({ proxyStatus }) {
  return h('div', {
    className: 'bg-theme-item rounded-xl',
    style: {
      display: 'grid',
      gridTemplateColumns: 'minmax(0, 1fr)',
      gap: 6,
      padding: '12px 14px',
      minWidth: 0,
    },
  },
  h('div', {
    style: {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: '6px 10px',
      flexWrap: 'wrap',
      minWidth: 0,
    },
  },
  h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 } },
    h('span', { className: 'text-sm font-medium text-theme', style: { whiteSpace: 'nowrap', flexShrink: 0 } }, '网络代理'),
    pill(proxyStatus.badge, proxyStatus.palette),
  ),
  proxyStatus.action && h('a', {
    href: '#plugins',
    className: 'text-xs text-pink-500 hover:underline',
    style: { flexShrink: 0, fontWeight: 500, whiteSpace: 'nowrap' },
  }, proxyStatus.action)),
  h('p', { className: 'text-theme-secondary', style: mutedStyle }, proxyStatus.text))
}

function SlackLogo({ size = 48 }) {
  return h('svg', {
    xmlns: 'http://www.w3.org/2000/svg',
    viewBox: '0 0 512 512',
    width: size,
    height: size,
    style: { display: 'block', flexShrink: 0 },
    'aria-hidden': 'true',
  },
  h('g', { transform: 'translate(48.7 48.7) scale(1.625)' },
    h('path', {
      fill: '#E01E5A',
      d: 'M53.841 161.32c0 14.832-11.987 26.82-26.819 26.82S.203 176.152.203 161.32c0-14.831 11.987-26.818 26.82-26.818H53.84zm13.41 0c0-14.831 11.987-26.818 26.819-26.818s26.819 11.987 26.819 26.819v67.047c0 14.832-11.987 26.82-26.82 26.82c-14.83 0-26.818-11.988-26.818-26.82z',
    }),
    h('path', {
      fill: '#36C5F0',
      d: 'M94.07 53.638c-14.832 0-26.82-11.987-26.82-26.819S79.239 0 94.07 0s26.819 11.987 26.819 26.819v26.82zm0 13.613c14.832 0 26.819 11.987 26.819 26.819s-11.987 26.819-26.82 26.819H26.82C11.987 120.889 0 108.902 0 94.069c0-14.83 11.987-26.818 26.819-26.818z',
    }),
    h('path', {
      fill: '#2EB67D',
      d: 'M201.55 94.07c0-14.832 11.987-26.82 26.818-26.82s26.82 11.988 26.82 26.82s-11.988 26.819-26.82 26.819H201.55zm-13.41 0c0 14.832-11.988 26.819-26.82 26.819c-14.831 0-26.818-11.987-26.818-26.82V26.82C134.502 11.987 146.489 0 161.32 0s26.819 11.987 26.819 26.819z',
    }),
    h('path', {
      fill: '#ECB22E',
      d: 'M161.32 201.55c14.832 0 26.82 11.987 26.82 26.818s-11.988 26.82-26.82 26.82c-14.831 0-26.818-11.988-26.818-26.82V201.55zm0-13.41c-14.831 0-26.818-11.988-26.818-26.82c0-14.831 11.987-26.818 26.819-26.818h67.25c14.832 0 26.82 11.987 26.82 26.819s-11.988 26.819-26.82 26.819z',
    }),
  ))
}

function BotStatusCard({ bots }) {
  if (!bots.length) return null
  return h('div', { className: 'card', style: { padding: subCardPadding, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, minWidth: 0 } },
    h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' } },
      h('span', { className: 'text-sm font-semibold text-theme' }, '连接状态'),
      bots.length > 1 && h('span', { className: 'text-theme-muted', style: { ...mutedStyle, whiteSpace: 'nowrap' } }, `${bots.length} 个机器人`),
    ),
    h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 10, minWidth: 0 } },
      bots.map((bot) => {
        const badge = statusOf(bot.status)
        const displayName = bot.name && bot.name !== bot.selfId ? bot.name : `Slack 机器人 ${bot.selfId}`
        return h('div', {
          key: bot.sid,
          className: 'bg-theme-item rounded-xl',
          style: { display: 'flex', alignItems: 'center', gap: 12, padding: '12px 14px', minWidth: 0 },
        },
        bot.avatar
          ? h('img', {
            src: bot.avatar,
            alt: displayName,
            style: { width: 40, height: 40, borderRadius: '9999px', objectFit: 'cover', flexShrink: 0 },
          })
          : h(SlackLogo, { size: 40 }),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', {
            className: 'text-sm font-medium text-theme',
            style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
          }, displayName),
          h('div', { className: 'text-xs text-theme-muted', style: { marginTop: 2, overflowWrap: 'anywhere', minWidth: 0 } }, `User ID: ${bot.selfId}`),
        ),
        pill(badge.label, badge))
      }),
    ),
    bots.length > 1 && h('p', { className: 'text-theme-muted', style: mutedStyle },
      '当前运行了多个 Slack 机器人条目；下方配置对应第一个条目，其余条目请在「插件」页管理。'),
  )
}

function ManifestTemplate() {
  const ctx = usePluginContext()
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState(false)

  const copyManifest = async () => {
    try {
      await globalThis.navigator?.clipboard?.writeText(SLACK_MANIFEST_YAML)
      setCopied(true)
      ctx?.toast?.('已复制 Slack App Manifest YAML')
      setTimeout(() => setCopied(false), 2000)
    } catch {
      ctx?.toast?.('复制失败，请手动选中下方 YAML 文本复制', 'error')
    }
  }

  return h('section', {
    className: 'rounded-xl border border-theme-divider',
    style: { overflow: 'hidden', minWidth: 0 },
  },
  h('button', {
    type: 'button',
    'aria-expanded': open,
    onClick: () => setOpen(prev => !prev),
    className: 'text-theme hover:bg-theme-item',
    style: {
      width: '100%',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      padding: accordionHeaderPadding,
      background: 'transparent',
      border: 0,
      cursor: 'pointer',
      textAlign: 'left',
    },
  },
  h('div', { style: { display: 'flex', alignItems: 'center', gap: '2px 10px', flexWrap: 'wrap', flex: 1, minWidth: 0 } },
    h('span', { className: 'text-sm font-semibold text-theme', style: { overflowWrap: 'anywhere' } }, 'Slack App Manifest（一键建应用模板）'),
    h('span', { className: 'text-theme-muted', style: mutedStyle }, '已包含 Socket Mode、事件订阅与推荐 Bot 权限'),
  ),
  h('span', { className: 'text-theme-muted', style: { display: 'inline-flex', alignItems: 'center', flexShrink: 0 } },
    h(Chevron, { open }))),
  open && h('div', {
    className: 'border-t border-theme-divider',
    style: { padding: accordionBodyPadding, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, minWidth: 0 },
  },
  h('div', { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', minWidth: 0 } },
    h('p', { className: 'text-theme-secondary', style: { ...mutedStyle, flex: '1 1 240px', minWidth: 0 } },
      '在 Slack Apps 控制台选择「Create New App → From a manifest」，粘贴下方 YAML 创建应用；随后生成带 connections:write 权限的 App-Level Token（xapp-...）并安装到工作区获取 Bot Token（xoxb-...）。'),
    h('button', {
      type: 'button',
      onClick: copyManifest,
      className: 'btn-glass',
      style: { flexShrink: 0, whiteSpace: 'nowrap', maxWidth: '100%', fontSize: 12, padding: '6px 12px' },
    }, copied ? '已复制' : '复制 Manifest YAML'),
  ),
  h('pre', { className: 'bg-theme-item text-theme', style: preStyle }, SLACK_MANIFEST_YAML)))
}

function useConnectionTest(value, proxyKey) {
  const ctx = usePluginContext()
  const plugin = usePluginStatus()
  const available = !!plugin && !plugin.disabled && plugin.state === 'active'
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState(null)

  const botToken = value?.botToken ?? ''
  const appToken = value?.appToken ?? ''
  const apiBase = value?.apiBase ?? ''

  useEffect(() => {
    setResult(null)
  }, [botToken, appToken, apiBase, proxyKey])

  const testConnection = async () => {
    if (!value || testing || !available) return
    setTesting(true)
    setResult(null)
    try {
      const data = await ctx.api('/api/slack/test', { method: 'POST', body: { config: value } })
      setResult({ ok: true, data })
      ctx.toast(`连接成功：${data.user ? `@${data.user}` : data.botUserId}`)
    } catch (e) {
      const message = e instanceof Error ? e.message : '连接测试失败'
      setResult({ ok: false, message })
      ctx.toast(message, 'error')
    } finally {
      setTesting(false)
    }
  }

  return { available, testing, result, testConnection }
}

function TestResultNotice({ result }) {
  if (!result) return null
  if (!result.ok) return h('p', { role: 'alert', style: errorStyle }, result.message)
  return h('div', {
    role: 'status',
    'aria-live': 'polite',
    className: 'bg-theme-item rounded-xl',
    style: { padding: '10px 14px', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 4, minWidth: 0 },
  },
  h('p', { style: { ...mutedStyle, color: 'rgb(22 163 74)', fontWeight: 500 } },
    `连接成功：${formatBotIdentity(result.data)}`))
}

function AdvancedSettings({ proxyStatus, formProps, hasAdvancedError }) {
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (hasAdvancedError) setOpen(true)
  }, [hasAdvancedError])

  return h('section', {
    className: 'rounded-xl border border-theme-divider',
    style: { overflow: 'hidden', minWidth: 0 },
  },
  h('button', {
    type: 'button',
    'aria-expanded': open,
    onClick: () => setOpen(prev => !prev),
    className: 'text-theme hover:bg-theme-item',
    style: {
      width: '100%',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      padding: accordionHeaderPadding,
      background: 'transparent',
      border: 0,
      cursor: 'pointer',
      textAlign: 'left',
    },
  },
  h('div', { style: { display: 'flex', alignItems: 'center', gap: '2px 10px', flexWrap: 'wrap', flex: 1, minWidth: 0 } },
    h('span', { className: 'text-sm font-semibold text-theme' }, '高级设置'),
    h('span', { className: 'text-theme-muted', style: mutedStyle }, '网络代理、Web API 地址、机器人消息过滤与媒体缓存'),
  ),
  h('span', { className: 'text-theme-muted', style: { display: 'inline-flex', alignItems: 'center', flexShrink: 0 } },
    h(Chevron, { open }))),
  open && h('div', {
    className: 'border-t border-theme-divider',
    style: { padding: accordionBodyPadding, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 20, minWidth: 0 },
  },
  h('div', { style: sectionStack },
    h('h5', { className: 'text-xs font-semibold text-theme-secondary', style: { margin: 0 } }, '网络'),
    h(ProxyStatusBanner, { proxyStatus }),
    h(SchemaForm, formProps(['apiBase'])),
  ),
  h('div', {
    className: 'border-t border-theme-divider',
    style: { paddingTop: 18, ...sectionStack },
  },
  h('h5', { className: 'text-xs font-semibold text-theme-secondary', style: { margin: 0 } }, '消息与媒体'),
  h(SchemaForm, formProps(['ignoreBotMessages', 'mediaMaxSize', 'mediaCacheDays'])))))
}

function SlackFormBody({ schema, value, onChange, errors, onClearSecret, proxyStatus }) {
  const hasAdvancedError = Boolean(errors && ADVANCED_FIELDS.some(field => errors[field]))

  const formProps = fields => ({
    schema,
    value,
    onChange,
    errors,
    fields,
    ...(onClearSecret ? { onClearSecret } : {}),
  })

  return h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 18, minWidth: 0 } },
    h('div', { style: sectionStack },
      h(SchemaForm, formProps(['botToken', 'appToken'])),
    ),
    h(ManifestTemplate),
    h(AdvancedSettings, { proxyStatus, formProps, hasAdvancedError }),
  )
}

function SlackConfigEditor({ value, onChange, schema, errors }) {
  const plugins = usePlugins()
  const proxyStatus = useMemo(() => describeProxyPlugin(plugins), [plugins])
  return h(SlackFormBody, { schema, value, onChange, errors, proxyStatus })
}

function SlackSettings() {
  const config = usePluginConfig()
  const bots = useBots()
  const plugins = usePlugins()
  const proxyStatus = useMemo(() => describeProxyPlugin(plugins), [plugins])
  const slackBots = (bots ?? []).filter(bot => bot.platform === 'slack')
  const test = useConnectionTest(config.value, proxyStatus.key)

  const onSubmit = (event) => {
    event.preventDefault()
    if (!config.value || config.saving) return
    void config.save()
  }

  return h('div', { style: stack },
    h(BotStatusCard, { bots: slackBots }),
    h('form', { className: 'card', style: { padding: cardPadding, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 20, minWidth: 0 }, onSubmit },
      h('div', {
        style: {
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: '10px 16px',
          flexWrap: 'wrap',
          minWidth: 0,
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: 12, flex: '1 1 280px', minWidth: 0 } },
        h(SlackLogo, { size: 44 }),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('h3', { className: 'text-lg font-semibold text-theme', style: { margin: 0, overflowWrap: 'anywhere' } }, 'Slack'),
          h('p', { className: 'text-sm text-theme-secondary', style: { margin: '4px 0 0', overflowWrap: 'anywhere' } },
            '通过 Socket Mode 接入 Slack 机器人，无需公网地址，插件和 Satori 客户端可在频道、话题和私聊里收发消息'),
        ),
      ),
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px 14px', flexWrap: 'wrap', maxWidth: '100%', paddingTop: 2 } },
        LINKS.map(link => h('a', {
          key: link.href,
          href: link.href,
          target: '_blank',
          rel: 'noopener noreferrer',
          className: 'text-sm text-pink-500 hover:underline',
          style: { display: 'inline-flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' },
        }, link.label)),
      )),
      config.error
        ? h('p', { role: 'alert', style: errorStyle }, `加载配置失败：${config.error}`)
        : !config.value
          ? h('p', { className: 'text-sm text-theme-muted', style: { margin: '12px 0' } }, '正在加载配置…')
          : h(SlackFormBody, {
            schema: config.schema,
            value: config.value,
            onChange: config.setValue,
            errors: config.errors,
            onClearSecret: config.clearSecret,
            proxyStatus,
          }),
      h(TestResultNotice, { result: test.result }),
      config.errors?.[''] && h('p', { role: 'alert', style: errorStyle }, config.errors['']),
      config.value && !config.error && h('div', {
        style: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 10, flexWrap: 'wrap' },
      },
      h('button', {
        type: 'button',
        onClick: test.testConnection,
        disabled: test.testing || config.saving || !test.available,
        title: test.available
          ? '同时校验 Bot Token 与 Socket Mode 连接（自动跟随全局「代理」插件），无需先保存'
          : '启用并加载本插件后可测试连接',
        className: 'btn-glass',
        style: iconBtnStyle,
      },
      h(Icon, { name: 'network', size: 16 }),
      test.testing ? '正在测试连接…' : '测试连接'),
      h('button', {
        type: 'submit',
        disabled: config.saving,
        className: 'btn-primary',
        style: actionBtnStyle,
      }, config.saving ? '保存中…' : '保存设置')),
    ),
  )
}

/** @type {import('@luckylillia-dev/plugin-sdk/webui').WebUIPlugin} */
export default function apply(ctx) {
  ctx.config(SlackConfigEditor)
  ctx.page({
    id: 'slack',
    title: 'Slack',
    icon: 'network',
    component: SlackSettings,
    order: 15,
    settings: true,
  })
}
