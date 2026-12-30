import { memo, useMemo } from 'react'
import type { ToolUIPart } from 'ai'
import { IconAlertTriangle, IconLock, IconTerminal2 } from '@tabler/icons-react'
import { useTranslation } from '@/i18n/react-i18next-compat'
import {
  isToolRunning,
  parseBashOutput,
  type ToolCallBar,
} from '@/lib/toolPresentation'
import { cn } from '@/lib/utils'
import { Caret } from './ToolBar'

const asText = (output: unknown): string =>
  typeof output === 'string'
    ? output
    : typeof (output as { content?: unknown })?.content === 'string'
      ? (output as { content: string }).content
      : ''

export type TerminalWidgetProps = {
  bar: Extract<ToolCallBar, { variant: 'terminal' }>
  state: ToolUIPart['state']
  output?: ToolUIPart['output']
  errorText?: string
}

/**
 * `shell` rendered as a terminal: the command streams in after a prompt, then its
 * output fills the scrollback below. The trailing `[exit N]` marker becomes a
 * status chip rather than staying in the text.
 *
 * The command streams; the output does not. `execute_tool` is one round trip, so
 * stdout arrives whole when the run finishes. Incremental output would need the
 * Rust side to emit events per chunk.
 */
export const TerminalWidget = memo(
  ({ bar, state, output, errorText }: TerminalWidgetProps) => {
    const { t } = useTranslation()
    const running = isToolRunning(state)
    const result = useMemo(
      () => (output ? parseBashOutput(output) : undefined),
      [output]
    )
    // A non-zero exit is reported in-band, so the body is the failure detail and
    // the chip is the failure signal; there is no separate error banner to show.
    const failed = errorText !== undefined || (result?.exit ?? 0) !== 0
    const body = result?.text || (errorText ? asText(errorText) : '')

    return (
      <div className="overflow-hidden rounded-md border bg-card/60">
        <div className="flex items-center gap-1.5 border-b px-2 py-1 text-xs text-muted-foreground">
          <IconTerminal2 size={14} className="shrink-0" />
          <span className="font-medium">{t('tools:toolCall.terminal')}</span>
          {result?.exit !== undefined && (
            <span
              className={cn(
                'ml-auto shrink-0 rounded px-1.5 py-0.5 font-mono',
                // Success is neutral rather than `primary`: the default accent
                // is an orange-red that read as a failure next to `exit 0`.
                failed
                  ? 'bg-destructive/10 text-destructive'
                  : 'bg-muted text-muted-foreground'
              )}
            >
              {t('tools:toolCall.exitCode', { code: result.exit })}
            </span>
          )}
          {result?.signaled && (
            <span className="ml-auto shrink-0 rounded bg-destructive/10 px-1.5 py-0.5 text-destructive">
              {t('tools:toolCall.terminated')}
            </span>
          )}
        </div>
        <div className="px-2 py-1.5 font-mono text-xs">
          <div className="flex gap-1.5">
            <span className="shrink-0 select-none text-muted-foreground/70">
              $
            </span>
            <span className="min-w-0 flex-1 whitespace-pre-wrap wrap-break-word text-foreground">
              {bar.command}
              {running && <Caret />}
            </span>
          </div>
          {!running && body && (
            <pre className="mt-1 max-h-56 overflow-auto whitespace-pre-wrap wrap-break-word text-muted-foreground">
              {body}
            </pre>
          )}
          {result?.truncated && (
            <p className="mt-1 text-muted-foreground/70">
              {t('tools:toolCall.outputTruncated')}
            </p>
          )}
          {/* Surfaced rather than dropped: when the sandbox is what failed the
              command, the limits are the actual explanation for the exit code. */}
          {result?.sandboxNote && (
            <p className="mt-1 flex items-start gap-1.5 text-muted-foreground/70">
              <IconLock size={13} className="mt-0.5 shrink-0" />
              <span>{result.sandboxNote}</span>
            </p>
          )}
          {/* A stale hook matcher no longer guards this very call, so the user
              hears it here rather than only through the model. */}
          {result?.configNotes.map((note) => (
            <p
              key={note}
              className="mt-1 flex items-start gap-1.5 text-muted-foreground/70"
            >
              <IconAlertTriangle size={13} className="mt-0.5 shrink-0" />
              <span>{note}</span>
            </p>
          ))}
        </div>
      </div>
    )
  }
)

TerminalWidget.displayName = 'TerminalWidget'

