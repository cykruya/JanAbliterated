import { useState } from 'react'
import { IconBellRinging, IconChevronRight } from '@tabler/icons-react'
import { PING_CLOSE, PING_OPEN } from '@/lib/coworkPing'
import { cn } from '@/lib/utils'

/**
 * Something Jan has told the model by itself. It is on screen because it is what the
 * model replies to: a turn that reacts to a command having ended reads as a non sequitur
 * without it. More than a line opens with a click.
 */
export function SystemNote({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  const note = text
    .split(PING_OPEN)
    .join('')
    .split(PING_CLOSE)
    .join('')
    .trim()
  const more = note.includes('\n')
  const first = note.split('\n')[0]
  const pill =
    'inline-flex w-fit max-w-full items-center gap-2 rounded-full border border-border/50 bg-main-view-fg/2 px-2.5 py-1 text-xs text-muted-foreground'
  const line = (
    <>
      <IconBellRinging size={14} className="shrink-0" />
      <span className="min-w-0 truncate">{first}</span>
    </>
  )
  return (
    <div data-testid="system-note" className="mb-4 max-w-full self-start">
      {more ? (
        <button
          type="button"
          aria-expanded={open}
          className={cn(pill, 'cursor-pointer hover:text-foreground')}
          onClick={() => setOpen(!open)}
        >
          {line}
          <IconChevronRight
            size={14}
            className={cn('shrink-0 transition-transform', open && 'rotate-90')}
          />
        </button>
      ) : (
        <div className={pill}>{line}</div>
      )}
      {more && open && (
        <pre className="mt-1.5 max-h-56 overflow-auto whitespace-pre-wrap wrap-break-word rounded-md border bg-card/40 px-2 py-1.5 font-mono text-xs text-muted-foreground">
          {note.slice(first.length).trim()}
        </pre>
      )}
    </div>
  )
}
