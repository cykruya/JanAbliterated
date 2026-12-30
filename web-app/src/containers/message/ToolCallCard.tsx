import { memo } from 'react'
import {
  Tool,
  ToolApprovalActions,
  ToolContent,
  ToolHeader,
  ToolInput,
  ToolOutput,
} from '@/components/ai-elements/tool'
import { ToolProgressRow } from '@/components/ai-elements/tool-runtime'
import { SystemNote } from '@/containers/SystemNote'
import { splitPing } from '@/hooks/useCallReports'
import { useToolOrigin } from '@/hooks/useToolOrigin'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { describeNativeToolCall } from '@/lib/toolPresentation'
import { isToolPart, type MessagePartLike } from './types'
import { RagToolWidget } from './RagToolWidget'
import { WebToolWidget } from './WebToolWidget'
import { TerminalWidget } from './TerminalWidget'

const identityResolver = (input: string) => Promise.resolve(input)

export type ToolCallCardProps = {
  part: MessagePartLike
  messageId: string
  /** Citation count from earlier tool calls in this turn, for continuous numbering. */
  citationOffset?: number
  className?: string
}

export const ToolCallCard = memo(
  ({ part, messageId, citationOffset = 0, className }: ToolCallCardProps) => {
    const { t } = useTranslation()
    const toolName = part.type.split('-').slice(1).join('-')
    const origin = useToolOrigin(toolName)
    if (!isToolPart(part)) return null

    const isError = part.state === 'output-error'
    // Native families get a fixed label; web search and MCP name their source.
    const originLabel =
      origin === undefined
        ? undefined
        : origin.kind === 'web-fetch'
          ? t('tools:toolCall.originWeb')
          : origin.kind === 'rag'
            ? t('tools:toolCall.originDocuments')
            : origin.kind === 'agent'
              ? t('tools:toolCall.originWorkspace')
              : origin.detail

    // What Jan has told the model along with the result is not the tool's.
    const { output: said, ping } = splitPing(
      isError
        ? part.error || part.errorText || t('tools:toolCall.executionFailed')
        : part.output
    )
    const errorText = isError ? (said as string) : undefined
    const output = isError ? undefined : said

    // Native tools present as an input bar that fills in as the arguments
    // stream, so it stays visible instead of hiding behind the collapsible;
    // the raw payload is still one click away in the header.
    const bar = describeNativeToolCall(origin, toolName, part.input)

    const card = (
      <Tool
        state={part.state}
        toolCallId={part.toolCallId}
        messageId={messageId}
        className={className}
      >
        <ToolHeader
          title={toolName}
          type={`tool-${toolName}` as `tool-${string}`}
          state={part.state}
          origin={originLabel}
          // The widget's bar already shows the arguments; previewing them in
          // the header too prints the same text twice, one line apart.
          input={bar ? undefined : part.input}
        />
        <ToolProgressRow toolCallId={part.toolCallId} />
        {bar && (
          <div className="mt-2">
            {bar.variant === 'documents' ? (
              <RagToolWidget
                bar={bar}
                state={part.state}
                output={output}
                errorText={errorText}
                messageId={messageId}
                citationOffset={citationOffset}
              />
            ) : bar.variant === 'terminal' ? (
              <TerminalWidget
                bar={bar}
                state={part.state}
                output={output}
                errorText={errorText}
              />
            ) : (
              <WebToolWidget
                bar={bar}
                state={part.state}
                output={output}
                errorText={errorText}
              />
            )}
          </div>
        )}
        <ToolContent title={toolName}>
          {Boolean(part.input) && <ToolInput input={part.input} />}
          <ToolApprovalActions />
          {/* The widget already presents the result for native tools. */}
          {!bar &&
            (isError ? (
              <ToolOutput
                output={undefined}
                errorText={errorText}
                resolver={identityResolver}
              />
            ) : (
              Boolean(output) && (
                <ToolOutput
                  output={output}
                  errorText={undefined}
                  resolver={identityResolver}
                  citationOffset={citationOffset}
                />
              )
            ))}
        </ToolContent>
      </Tool>
    )
    if (!ping) return card
    return (
      <>
        {card}
        <SystemNote text={ping} />
      </>
    )
  }
)

ToolCallCard.displayName = 'ToolCallCard'
