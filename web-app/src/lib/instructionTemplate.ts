import { fillMacros } from '@/lib/macros'
import { formatDate } from '@/utils/formatDate'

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

  return fillMacros(instructions, {
    CURRENTDATE: formatDate(new Date(), { includeTime: false }),
  })
}
