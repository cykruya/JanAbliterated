import { useEffect, useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import { route } from '@/constants/routes'
import { Card } from '@/containers/Card'
import HeaderPage from '@/containers/HeaderPage'
import { NotesCard, PromptEditor, ToolEditor } from '@/containers/PromptEditor'
import SettingsMenu from '@/containers/SettingsMenu'
import { chatTerminal, SHELL_MODES } from '@/hooks/useChatShell'
import { CHAT_TOOLS, COWORK_TOOLS } from '@/hooks/usePrompts'
import { useServiceHub } from '@/hooks/useServiceHub'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { CHAT_AGENT_TOOL_NAMES, getAgentToolSchemas } from '@/lib/agentTools'
import { describedCoworkTools } from '@/lib/coworkTools'
import type { NoteGroup } from '@/lib/notes'
import { PROMPT_GROUPS, type PromptGroup, type PromptId } from '@/lib/prompts'
import { isCoworkEnabled } from '@/lib/version'
import { WEB_TOOLS } from '@/lib/webSearchTool'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const Route = createFileRoute(route.settings.prompts as any)({
  component: PromptsContent,
})

type Tool = { name: string; description?: string; inputSchema: unknown }

/** Those that already have a name elsewhere in Jan. */
const TITLES: Partial<Record<PromptId, string>> = {
  shellAppcontainer: SHELL_MODES.appcontainer,
  shellUnrestricted: SHELL_MODES.unrestricted,
  shellAdministrator: SHELL_MODES.administrator,
  shellTrustedinstaller: SHELL_MODES.trustedinstaller,
}
const SAME_AS: Partial<Record<PromptId, PromptId>> = {
  coworkMemories: 'memory',
  coworkWeb: 'webSearch',
}

function PromptsContent() {
  const { t } = useTranslation()
  const serviceHub = useServiceHub()
  const [tools, setTools] = useState<Partial<Record<PromptGroup, Tool[]>>>({
    webSearch: [...WEB_TOOLS],
  })

  useEffect(() => {
    let current = true
    const load = (group: PromptGroup, tools: Promise<Tool[]>) =>
      tools
        .then((tools) => current && setTools((all) => ({ ...all, [group]: tools })))
        .catch((e) => console.error(`No tools for the prompts of ${group}:`, e))
    void load(
      'shell',
      getAgentToolSchemas(true, chatTerminal()).then((schemas) =>
        schemas
          .map(({ function: { name, description, parameters } }) => ({
            name,
            description,
            inputSchema: parameters,
          }))
          .filter(({ name }) => CHAT_AGENT_TOOL_NAMES.has(name))
      )
    )
    void load('attachments', serviceHub.rag().getTools())
    if (isCoworkEnabled()) {
      void load(
        'cowork',
        describedCoworkTools().then((tools) =>
          tools.filter(({ scope }) => scope === COWORK_TOOLS)
        )
      )
    }
    return () => {
      current = false
    }
  }, [serviceHub])

  const groups: [PromptGroup, string][] = [
    ['shell', t('common:shell')],
    ['webSearch', t('common:web_search')],
    ['attachments', t('common:attachments')],
    ['conversations', t('common:chats')],
  ]
  // Those of MCP are on the page of the MCP servers.
  const notes: NoteGroup[] = ['calls', 'shell', 'webSearch', 'attachments']
  if (isCoworkEnabled()) {
    groups.push(['cowork', t('common:cowork')])
    notes.push('cowork')
  }

  return (
    <div className="flex flex-col h-svh w-full">
      <HeaderPage>
        <div className="flex items-center gap-2 w-full">
          <span className="font-medium text-base font-studio">
            {t('common:settings')}
          </span>
        </div>
      </HeaderPage>
      <div className="flex h-[calc(100%-60px)]">
        <SettingsMenu />
        <div className="p-4 pt-0 w-full overflow-y-auto">
          <div className="flex flex-col justify-between gap-4 gap-y-3 w-full">
            <p className="text-sm text-muted-foreground">
              {t('settings:prompts.description')}
            </p>
            {groups.map(([group, title]) => (
              <Card key={group} title={title}>
                {(Object.keys(PROMPT_GROUPS[group]) as PromptId[]).map((id) => (
                  <PromptEditor
                    key={id}
                    id={id}
                    title={
                      TITLES[id] ??
                      t(`settings:prompts.titles.${SAME_AS[id] ?? id}`)
                    }
                  />
                ))}
                {tools[group]?.map((tool) => (
                  <ToolEditor
                    key={tool.name}
                    scope={group === 'cowork' ? COWORK_TOOLS : CHAT_TOOLS}
                    tool={tool}
                    title={t('settings:prompts.tool', { name: tool.name })}
                  />
                ))}
              </Card>
            ))}
            <NotesCard groups={notes} />
          </div>
        </div>
      </div>
    </div>
  )
}
