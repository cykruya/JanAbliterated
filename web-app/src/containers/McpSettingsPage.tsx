import { useEffect, useMemo, useRef, useState } from 'react'
import { getServiceHub } from '@/hooks/useServiceHub'
import { useTheme } from '@/hooks/useTheme'
import { useTranslation } from '@/i18n/react-i18next-compat'
import {
  hostStyles,
  localeOf,
  PROTOCOL_VERSION,
  SETTINGS_CHANGED,
  SETTINGS_KEY,
  withChanges,
  type McpSettings,
} from '@/lib/mcpSettingsPage'

type McpSettingsPageProps = {
  /** Its path under the `mcp-ui://` scheme. */
  page: string
  title: string
  settings: McpSettings
  onChange: (settings: McpSettings) => void
}

/** The settings page an MCP server brings along. See `core/mcp/details.rs`. */
export function McpSettingsPage({
  page,
  title,
  settings,
  onChange,
}: McpSettingsPageProps) {
  const { i18n } = useTranslation()
  const isDark = useTheme((state) => state.isDark)
  const frame = useRef<HTMLIFrameElement>(null)
  const [height, setHeight] = useState(160)
  const src = useMemo(
    () => getServiceHub().core().convertFileSrc(page, 'mcp-ui'),
    [page]
  )

  const context = () => ({
    theme: isDark ? 'dark' : 'light',
    locale: localeOf(i18n.language),
    styles: { variables: hostStyles() },
    platform: 'desktop',
  })
  // What the listener needs, without a new listener for every key pressed.
  const latest = useRef({ settings, onChange, context })
  latest.current = { settings, onChange, context }

  const send = (message: object) =>
    // `*`, as the origin of a sandboxed page is opaque. Where the frame may go
    // at all, `frame-src` in tauri.conf.json says.
    frame.current?.contentWindow?.postMessage({ jsonrpc: '2.0', ...message }, '*')

  useEffect(() => {
    const receive = ({ source, data }: MessageEvent) => {
      if (!source || source !== frame.current?.contentWindow) return
      if (data?.jsonrpc !== '2.0') return
      const now = latest.current
      switch (data.method) {
        case 'ui/initialize':
          return send({
            id: data.id,
            result: {
              protocolVersion: PROTOCOL_VERSION,
              hostInfo: { name: 'JanAbliterated', version: VERSION },
              hostCapabilities: {},
              hostContext: { ...now.context(), [SETTINGS_KEY]: now.settings },
            },
          })
        case 'ui/notifications/size-changed':
          if (data.params?.height > 0) setHeight(data.params.height)
          return
        case SETTINGS_CHANGED: {
          const settings = withChanges(now.settings, data.params)
          // Several may come before the next render.
          latest.current = { ...now, settings }
          return now.onChange(settings)
        }
        default:
          if (data.method && data.id !== undefined) {
            send({
              id: data.id,
              error: { code: -32601, message: 'Method not found' },
            })
          }
      }
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [])

  useEffect(() => {
    // The class that the colours depend on is set in an effect as well.
    const timer = setTimeout(() =>
      send({
        method: 'ui/notifications/host-context-changed',
        params: latest.current.context(),
      })
    )
    return () => clearTimeout(timer)
  }, [isDark, i18n.language])

  return (
    <iframe
      ref={frame}
      title={title}
      src={src}
      sandbox="allow-scripts allow-forms"
      referrerPolicy="no-referrer"
      data-testid="mcp-settings-page"
      className="w-full border-0 bg-transparent"
      style={{ height, colorScheme: isDark ? 'dark' : 'light' }}
    />
  )
}
