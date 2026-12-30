import { useState } from 'react'
import { IconExternalLink } from '@tabler/icons-react'
import { Button } from '@/components/ui/button'
import { useTheme } from '@/hooks/useTheme'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { openExternalUrl } from '@/lib/externalLink'
import { isOnThisComputer, withLook } from '@/lib/mcpSettingsPage'

type McpSettingsPageProps = {
  url: string
  title: string
}

/**
 * The website of an MCP server for its settings. See `core/mcp/details.rs`. One on
 * another computer may need the user to log in, and opens in the browser.
 */
export function McpSettingsPage({ url, title }: McpSettingsPageProps) {
  const { t, i18n } = useTranslation()
  const isDark = useTheme((state) => state.isDark)
  // As it is now: another address would load the page again, without what is typed in.
  const [page] = useState(() => withLook(url, isDark, i18n.language))

  if (!isOnThisComputer(page)) {
    return (
      <Button variant="outline" size="sm" onClick={() => openExternalUrl(page)}>
        <IconExternalLink size={16} />
        {t('mcp-servers:serverSettings.openPage')}
      </Button>
    )
  }
  return (
    <iframe
      title={title}
      src={page}
      // It is a website of its own, so it may be itself, and still cannot reach Jan.
      sandbox="allow-scripts allow-forms allow-same-origin allow-modals"
      referrerPolicy="no-referrer"
      data-testid="mcp-settings-page"
      className="block w-full border-0 bg-transparent"
      style={{ height: '60vh', colorScheme: isDark ? 'dark' : 'light' }}
    />
  )
}
