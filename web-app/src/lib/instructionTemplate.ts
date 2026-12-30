import { fillMacros } from '@/lib/macros'
import { formatDate } from '@/utils/formatDate'

/** How the date was written in earlier versions, and still is in many assistants. */
const OLD_DATE = /\{\{\s*current_date\s*\}\}/gi

/**
 * Render assistant instructions by replacing the macros there are for them:
 * - $(CURRENTDATE): Inserts today’s date (UTC, long month), e.g., August 16, 2025.
 */
export function renderInstructions(instructions: string): string
export function renderInstructions(
  instructions?: string
): string | undefined
export function renderInstructions(
  instructions?: string
): string | undefined {
  if (!instructions) return instructions

  return fillMacros(instructions.replace(OLD_DATE, '$(CURRENTDATE)'), {
    CURRENTDATE: formatDate(new Date(), { includeTime: false }),
  })
}
