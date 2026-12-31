import { Link } from '@tanstack/react-router'
import { route } from '@/constants/routes'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { useState, useEffect, useCallback } from 'react'
import {
  IconAdjustmentsHorizontal,
  IconCircles,
  IconChevronDown,
  IconChevronRight,
  IconCommand,
  IconFeather,
  IconPalette,
  IconPlus,
  IconTopologyStar3,
  IconCpu,
  IconWorld,
  IconTerminal2,
  IconMessage2Cog,
  IconWorldSearch,
  IconBookmark,
  IconPaperclip,
} from '@tabler/icons-react'
import { useMatches, useNavigate } from '@tanstack/react-router'
import { cn } from '@/lib/utils'

import { useModelProvider } from '@/hooks/useModelProvider'
import { getProviderTitle, isLocalProvider } from '@/lib/utils'
import { IconLlamacpp } from '@/containers/IconLlamacpp'
import ProvidersAvatar from '@/containers/ProvidersAvatar'
import { AddProviderDialog } from '@/containers/dialogs'
import { createRemoteProvider } from '@/constants/providers'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'

const SettingsMenu = () => {
  const { t } = useTranslation()
  const [expandedProviders, setExpandedProviders] = useState(true)

  const matches = useMatches()
  const navigate = useNavigate()

  const { providers, addProvider } = useModelProvider()

  const createProvider = useCallback(
    (
      name: string,
      baseUrl: string,
      apiKey: string,
      apiType: ProviderApiType,
      icon: string,
      request?: ProviderRequestOptions
    ) => {
      if (
        providers.some((e) => e.provider.toLowerCase() === name.toLowerCase())
      ) {
        toast.error(t('provider:providerAlreadyExists', { name }))
        return
      }
      addProvider(
        createRemoteProvider(name, baseUrl, apiKey, apiType, icon, request)
      )
      setTimeout(() => {
        navigate({
          to: route.settings.providers,
          params: { providerName: name },
        })
      }, 0)
    },
    [providers, addProvider, t, navigate]
  )

  // The engine is a part of the app, and in the list above.
  const servers = providers.filter((p) => !isLocalProvider(p.provider))
  const activeServers = servers.filter((provider) => provider.active)
  const hiddenServers = servers.filter((provider) => !provider.active)

  const renderProvider = (provider: ProviderObject) => {
    const isRouteActive = matches.some(
      (match) =>
        match.routeId === '/settings/providers/$providerName' &&
        'providerName' in match.params &&
        match.params.providerName === provider.provider
    )
    return (
      <div
        key={provider.provider}
        className={cn(
          'flex px-2 items-center gap-2 cursor-pointer hover:bg-secondary/60 py-1 w-full rounded-sm',
          provider.active ? 'text-foreground' : 'text-muted-foreground',
          isRouteActive && 'bg-secondary'
        )}
        onClick={() =>
          navigate({
            to: route.settings.providers,
            params: { providerName: provider.provider },
          })
        }
      >
        <ProvidersAvatar provider={provider} />
        <div className="truncate flex-1">
          <span>{getProviderTitle(provider.provider)}</span>
        </div>
      </div>
    )
  }

  // Check if current route has a providerName parameter and expand providers submenu
  useEffect(() => {
    const hasProviderName = matches.some(
      (match) =>
        match.routeId === '/settings/providers/$providerName' &&
        'providerName' in match.params
    )
    const isProvidersRoute = matches.some(
      (match) => match.routeId === '/settings/providers/'
    )
    if (hasProviderName || isProvidersRoute) {
      setExpandedProviders(true)
    }
  }, [matches])

  const coreSettings = [
    {
      title: 'common:general',
      route: route.settings.general,
      icon: IconAdjustmentsHorizontal,
      color: 'text-slate-500 dark:text-slate-400',
    },
    // "Appearance" is implemented by the existing Interface settings route.
    {
      title: 'common:appearance',
      route: route.settings.interface,
      icon: IconPalette,
      color: 'text-pink-600 dark:text-pink-400',
    },
    {
      title: 'common:assistants',
      route: route.settings.assistant,
      icon: IconFeather,
      color: 'text-violet-600 dark:text-violet-400',
    },
    {
      title: 'common:attachments',
      route: route.settings.attachments,
      icon: IconPaperclip,
      color: 'text-cyan-600 dark:text-cyan-400',
    },
    {
      title: 'common:local_api_server',
      route: route.settings.local_api_server,
      icon: IconCircles,
      color: 'text-blue-600 dark:text-blue-400',
    },
    {
      title: 'common:https_proxy',
      route: route.settings.https_proxy,
      icon: IconWorld,
      color: 'text-teal-600 dark:text-teal-400',
    },
    {
      title: 'common:web_search',
      route: route.settings.web_search,
      icon: IconWorldSearch,
      color: 'text-indigo-600 dark:text-indigo-400',
    },
    {
      title: 'common:shell',
      route: route.settings.shell,
      icon: IconTerminal2,
      color: 'text-slate-700 dark:text-slate-300',
    },
    {
      title: 'common:prompts',
      route: route.settings.prompts,
      icon: IconMessage2Cog,
      color: 'text-yellow-600 dark:text-yellow-400',
    },
    {
      title: 'common:memories',
      route: route.settings.memories,
      icon: IconBookmark,
      color: 'text-red-600 dark:text-red-400',
    },
    {
      title: 'common:keyboardShortcuts',
      route: route.settings.shortcuts,
      icon: IconCommand,
      color: 'text-purple-600 dark:text-purple-400',
    },
    {
      title: 'common:hardware',
      route: route.settings.hardware,
      hasSubMenu: false,
      isEnabled: true,
      icon: IconCpu,
      color: 'text-green-600 dark:text-green-400',
    },
    {
      title: 'common:mcp-servers',
      route: route.settings.mcp_servers,
      icon: IconTopologyStar3,
      color: 'text-sky-600 dark:text-sky-400',
    },
    {
      title: 'Llama.cpp',
      route: route.settings.providers,
      params: { providerName: 'llamacpp' },
      // It has a color of its own.
      icon: IconLlamacpp,
    },
  ]

  return (
    <>
      <div className="h-full w-58 shrink-0 px-1.5 flex overflow-auto">
        <div className="flex flex-col gap-1 w-full font-medium">
          {/* Core settings */}
          {coreSettings.map((menu) => (
            <div key={menu.title}>
              <Link
                to={menu.route}
                params={menu.params}
                className="block px-2 gap-1.5 cursor-pointer hover:dark:bg-secondary/60 hover:bg-secondary py-1 w-full rounded-sm [&.active]:dark:bg-secondary/80 [&.active]:bg-secondary"
              >
                <div className="flex items-center gap-2">
                  <menu.icon size={18} className={cn('shrink-0', menu.color)} />
                  <span>{t(menu.title)}</span>
                </div>
              </Link>
            </div>
          ))}

          {/* Model Providers section */}
          <div className="mt-4">
            <div className="flex items-center justify-between pl-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                {t('common:onlineModelProviders')}
              </span>
              <AddProviderDialog onCreateProvider={createProvider}>
                <Button variant="ghost" size="icon-xs">
                  <IconPlus size={12} />
                </Button>
              </AddProviderDialog>
            </div>
            <div className="mt-1 flex flex-col gap-0.5">
              {activeServers.map(renderProvider)}
              {hiddenServers.length > 0 && (
                <>
                  <button
                    className="flex items-center justify-between px-2 py-1 w-full rounded-sm text-muted-foreground hover:bg-secondary/60"
                    onClick={() => setExpandedProviders(!expandedProviders)}
                  >
                    <span className="text-sm">
                      {t('common:hiddenProviders', {
                        count: hiddenServers.length,
                      })}
                    </span>
                    {expandedProviders ? (
                      <IconChevronDown size={14} />
                    ) : (
                      <IconChevronRight size={14} />
                    )}
                  </button>
                  {expandedProviders && hiddenServers.map(renderProvider)}
                </>
              )}
            </div>
            <div className="m-3" />
          </div>
        </div>
      </div>
    </>
  )
}

export default SettingsMenu
