/**
 * System prompt for a Cowork run.
 *
 * The workspace block is the load-bearing part. The agent writes into a sandbox
 * and, when a project folder is attached, works on it in place (the shared
 * folder is mounted writable on this surface) — an arrangement no model
 * assumes, so it is spelled out along with where scratch work belongs.
 */
import { prompt } from '@/hooks/usePrompts'

/** The ask card special-cases this id, which the plan mode prompt gives. */
export const PLAN_REVIEW_QUESTION_ID = 'plan_review'
export const EXECUTE_PLAN_LABEL = 'Execute plan'
export const KEEP_PLANNING_LABEL = 'Keep planning'
export const EXIT_PLAN_LABEL = 'Exit plan mode'

/** Machine facts for the `# Environment` block. Gathered by `coworkEnv.ts`;
 * a plain value here so the builder stays pure and testable. */
export type CoworkEnvironment = {
  os: string | null
  arch: string | null
  appVersion: string | null
  locale: string | null
  /** Human-readable, stamped at gather time -- a model's sense of "today" is
   * its training cutoff unless told otherwise. */
  date: string
}

export type CoworkPromptOptions = {
  /** The sandbox directory: the only writable location. */
  workspacePath: string | null
  /** An attached project folder. Despite the historical name (it is the
   * plugin's validated read root), Cowork mounts it writable and, when set, it
   * is the workspace root that relative paths resolve against (#8882). */
  readOnlyFolder: string | null
  planMode: boolean
  /** False when no OS sandbox enforces, in which case `shell` is not offered. */
  bashAvailable: boolean
  subagentNames: string[]
  /** Whether `web_search`/`web_fetch` are advertised this run. */
  webSearch: boolean
  /** Optional so the prompt still builds where nothing was gathered. */
  environment?: CoworkEnvironment | null
  /**
   * Progressive-disclosure recall: one line per note, dereferenced on demand
   * with `memory_read`. Snapshotted at the run boundary alongside the frozen
   * tool set, so the prompt prefix is stable for the run.
   */
  memoryCatalog: { name: string; summary: string }[]
}

/** Mirrors the Rust CLI's `load_memory_catalog` block, one wording for both. */
const memoryBlock = (catalog: { name: string; summary: string }[]) =>
  prompt('coworkMemories', {
    notes: catalog
      .map(({ name, summary }) => `- \`${name}\` - ${summary || 'no summary'}`)
      .join('\n'),
  })

const environmentBlock = (env: CoworkEnvironment) =>
  prompt('coworkEnvironment', {
    os: env.os && (env.arch ? `${env.os} (${env.arch})` : env.os),
    version: env.appVersion,
    date: env.date,
    locale: env.locale,
  })

/**
 * #8882: an attached folder is the working directory itself, so relative paths
 * resolve into it -- a file created by a bare name lands where the user selected
 * it, not in Jan's data folder. Real user data, so the sandbox's anything-goes
 * norms do not apply there.
 */
const workspaceBlocks = (opts: CoworkPromptOptions) => [
  opts.readOnlyFolder
    ? prompt('coworkProject', { folder: opts.readOnlyFolder })
    : prompt('coworkWorkspace', { folder: opts.workspacePath }),
  opts.bashAvailable ? '' : prompt('coworkNoShell'),
]

const joined = (blocks: string[]) =>
  blocks
    .map((block) => block.trim())
    .filter(Boolean)
    .join('\n\n')

export function buildCoworkSystemPrompt(opts: CoworkPromptOptions): string {
  return joined([
    prompt('coworkIdentity'),
    prompt('coworkGuidelines'),
    opts.environment ? environmentBlock(opts.environment) : '',
    ...workspaceBlocks(opts),
    opts.memoryCatalog.length > 0 ? memoryBlock(opts.memoryCatalog) : '',
    opts.webSearch ? prompt('coworkWeb') : '',
    opts.subagentNames.length > 0 && !opts.planMode
      ? prompt('coworkSubagents', { subagents: opts.subagentNames.join(', ') })
      : '',
    opts.planMode ? prompt('coworkPlan') : '',
  ])
}

/**
 * A child's system prompt: its own role, then the workspace facts.
 *
 * The Rust loop replaces the whole system prompt with the definition's
 * (`system_prompt_override`), which works there because the CLI's project root
 * is the shell's working directory. Here the working directory is a sandbox path
 * or an attached folder the child has no way to guess, so the workspace block
 * travels with the definition rather than replacing it.
 */
export function buildSubagentSystemPrompt(
  definitionPrompt: string,
  // No memory catalog: a child runs one stated errand, so recall is the
  // dispatching agent's job -- it reads the note and states what matters.
  opts: Omit<CoworkPromptOptions, 'planMode' | 'subagentNames' | 'memoryCatalog'>,
  // The child's own name, so it can tell it is a lone agent on one errand
  // rather than a worker that should wait on the shared queue (parity with the
  // CLI's `child_system_prompt`).
  name?: string
): string {
  return joined([
    definitionPrompt,
    opts.environment ? environmentBlock(opts.environment) : '',
    ...workspaceBlocks({
      ...opts,
      planMode: false,
      subagentNames: [],
      memoryCatalog: [],
    }),
    opts.webSearch ? prompt('coworkWeb') : '',
    prompt('subagentScope', { name }),
  ])
}
