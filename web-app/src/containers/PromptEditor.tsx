import { useId, useState, type ReactNode } from 'react'
import { IconChevronRight, IconRestore } from '@tabler/icons-react'
import { Button } from '@/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import { Textarea } from '@/components/ui/textarea'
import { Card } from '@/containers/Card'
import { usePrompts } from '@/hooks/usePrompts'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { cn } from '@/lib/utils'
import { NOTE_GROUPS, NOTES, type NoteGroup, type NoteId } from '@/lib/notes'
import { macrosOf } from '@/lib/macros'
import { PROMPTS, type PromptId } from '@/lib/prompts'
import { parametersOf } from '@/lib/toolTexts'

type PromptTextProps = {
  label: string
  /** The user's own text, if there is one. */
  text: string | undefined
  /** What counts without one. */
  original: string
  /** What Jan fills in, if the text itself does not say. */
  values?: string[]
  /** `undefined` for the default. */
  onChange: (text: string | undefined) => void
}

/** A text for the model, and the button that takes it back to its default. */
function PromptText({
  label,
  text,
  original,
  values,
  onChange,
}: PromptTextProps) {
  const { t } = useTranslation()
  const names = (values ?? macrosOf(original)).map((name) => `$(${name})`)
  return (
    <div className="space-y-1">
      <div className="flex items-start gap-2">
        <Textarea
          aria-label={label}
          value={text ?? original}
          onChange={(e) =>
            onChange(e.target.value === original ? undefined : e.target.value)
          }
          minRows={1}
          maxRows={20}
          spellCheck={false}
          className="min-h-9"
        />
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="mt-0.5"
          disabled={text === undefined}
          title={t('settings:prompts.reset')}
          aria-label={`${t('settings:prompts.reset')}: ${label}`}
          onClick={() => onChange(undefined)}
        >
          <IconRestore size={18} className="text-muted-foreground" />
        </Button>
      </div>
      {names.length > 0 && (
        <p className="text-xs text-muted-foreground">
          {t('settings:prompts.filledIn', {
            names: names.join(', '),
          })}
        </p>
      )}
    </div>
  )
}

/** A row that opens; what is in it is only drawn then. */
function Row({
  title,
  changed,
  testId,
  children,
}: {
  title: string
  changed: boolean
  testId: string
  children: ReactNode
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      data-testid={testId}
      className="border-b border-border last:border-0"
    >
      <CollapsibleTrigger className="flex w-full items-center gap-2 py-2 text-left cursor-pointer">
        <IconChevronRight
          size={16}
          className={cn(
            'shrink-0 text-muted-foreground transition-transform',
            open && 'rotate-90'
          )}
        />
        <span className="font-medium text-foreground break-all">{title}</span>
        {changed && (
          <span className="shrink-0 rounded-sm bg-secondary px-1.5 text-xs text-muted-foreground">
            {t('settings:prompts.changed')}
          </span>
        )}
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-3 pb-3 pl-6">
        {children}
      </CollapsibleContent>
    </Collapsible>
  )
}

/** One of Jan's own texts. */
export function PromptEditor({ id, title }: { id: PromptId; title: string }) {
  const text = usePrompts((state) => state.texts[id])
  const setPrompt = usePrompts((state) => state.setPrompt)
  return (
    <Row title={title} changed={text !== undefined} testId={`prompt-${id}`}>
      <PromptText
        label={title}
        text={text}
        original={PROMPTS[id]}
        onChange={(next) => setPrompt(id, next)}
      />
    </Row>
  )
}

/** One of the notes in the results of tools. It speaks for itself. */
function NoteEditor({ id }: { id: NoteId }) {
  const text = usePrompts((state) => state.texts[id])
  const setPrompt = usePrompts((state) => state.setPrompt)
  const { text: original, values, name } = NOTES[id]
  const title = name ?? original.trim().replace(/\s+/g, ' ')
  return (
    <Row
      title={title.length > 80 ? `${title.slice(0, 79)}…` : title}
      changed={text !== undefined}
      testId={`note-${id}`}
    >
      <PromptText
        label={title}
        text={text}
        original={original}
        values={values ?? []}
        onChange={(next) => setPrompt(id, next)}
      />
    </Row>
  )
}

/** What Jan adds to the results of tools. */
export function NotesCard({ groups }: { groups: NoteGroup[] }) {
  const { t } = useTranslation()
  return (
    <Card title={t('settings:prompts.notes')}>
      <p className="mb-2 text-sm text-muted-foreground">
        {t('settings:prompts.notesDescription')}
      </p>
      {groups.flatMap((group) =>
        (Object.keys(NOTE_GROUPS[group]) as NoteId[]).map((id) => (
          <NoteEditor key={id} id={id} />
        ))
      )}
    </Card>
  )
}

type ToolEditorProps = {
  scope: string
  /** As it comes, without what the user has changed. */
  tool: { name: string; description?: string; inputSchema: unknown }
  title?: string
}

/** What the model is told of a tool, and of everything the tool takes. */
export function ToolEditor({ scope, tool, title }: ToolEditorProps) {
  const id = useId()
  const texts = usePrompts((state) => state.tools[scope]?.[tool.name])
  const setToolText = usePrompts((state) => state.setToolText)
  return (
    <Row
      title={title ?? tool.name}
      changed={!!texts}
      testId={`tool-${tool.name}`}
    >
      <PromptText
        label={title ?? tool.name}
        text={texts?.['']}
        original={tool.description ?? ''}
        values={[]}
        onChange={(text) => setToolText(scope, tool.name, '', text)}
      />
      {parametersOf(tool.inputSchema).map(({ path, description }) => (
        <div key={path} role="group" aria-labelledby={`${id}-${path}`}>
          <p id={`${id}-${path}`} className="mb-1 font-mono text-xs break-all">
            {path}
          </p>
          <PromptText
            label={`${tool.name} ${path}`}
            text={texts?.[path]}
            original={description}
            values={[]}
            onChange={(text) => setToolText(scope, tool.name, path, text)}
          />
        </div>
      ))}
    </Row>
  )
}
