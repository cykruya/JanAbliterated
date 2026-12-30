import { fillMacros, macrosOf } from '@/lib/macros'

/**
 * Every text Jan itself puts before a model, apart from the descriptions of the
 * tools. These are the defaults: what the user changes under Settings > Prompts
 * is kept by `usePrompts`, and `prompt()` gives whichever counts.
 *
 * A macro such as `$(NAME)` stands for what Jan fills in. A line is left out if none
 * of the values it asks for is there.
 */
export const PROMPT_GROUPS = {
  shell: {
    shellAppcontainer: `# Shell
shell runs commands in an isolated scratch workspace under an OS sandbox: it starts there, can only write there, and cannot read files in the user's home directory. Unless the tool says otherwise, it stays open between your commands, so the current folder, variables and the like carry over from one to the next. \`[new shell]\` at the start of a result means that the command ran in a new one, without what earlier commands had set: at the first command, after the shell has ended, or while an earlier command still runs in the old one. The workspace belongs to this conversation alone and is deleted with it, so do not keep anything there that should last.`,
    shellOnline: `The shell can reach the internet.`,
    shellOffline: `The shell cannot reach the internet, so commands that download or upload something there will fail.`,
    shellLocal: `The shell can reach the local network and servers on the user's computer (localhost).`,
    shellNotLocal: `The shell can reach neither the local network nor servers on the user's computer (localhost).`,
    shellRewound: `The user can change an earlier message, also one of yours, have you answer again, or switch between the versions of an answer. That takes this conversation back, but not the files or the shell: they stay as you left them in the part you can no longer see. So if there are files, changes or settings that this conversation does not explain, assume that you made them there, not the user, and that the user may have gone back because of them. Never treat them as the user's work or decision. Say what you found, and ask before you keep it or build on it.`,
    shellUnrestricted: `# Shell
shell runs commands directly on the user's computer, with the rights of the user's account. Nothing isolates the commands: they can change or delete anything on it, and they can use the network. Run only what the request calls for, look before you change something, and ask the user first before anything that deletes or overwrites data or is hard to undo. The user is shown each command and may refuse it. The shell starts in a scratch workspace. Unless the tool says otherwise, it stays open between your commands, so the current folder, variables and the like carry over from one to the next. \`[new shell]\` at the start of a result means that the command ran in a new one, without what earlier commands had set: at the first command, after the shell has ended, or while an earlier command still runs in the old one. The workspace belongs to this conversation alone and is deleted with it, so do not keep anything there that should last.`,
    shellAdministrator: `# Shell
shell runs commands directly on the user's computer, as administrator. Nothing isolates the commands: they can change or delete anything on it, and they can use the network. Run only what the request calls for, look before you change something, and ask the user first before anything that deletes or overwrites data or is hard to undo. The user is shown each command and may refuse it. The shell starts in a scratch workspace. Unless the tool says otherwise, it stays open between your commands, so the current folder, variables and the like carry over from one to the next. \`[new shell]\` at the start of a result means that the command ran in a new one, without what earlier commands had set: at the first command, after the shell has ended, or while an earlier command still runs in the old one. The workspace belongs to this conversation alone and is deleted with it, so do not keep anything there that should last. Windows asks the user for permission before the first command of a conversation. If the user refuses, that command is not run, and the next one asks again: do not repeat it unless the user wants you to.`,
    shellTrustedinstaller: `# Shell
shell runs commands directly on the user's computer, as TrustedInstaller with all privileges, which may change even the protected files and registry keys of Windows. HKEY_CURRENT_USER is that of the SYSTEM account there, not the user's. Nothing isolates the commands: they can change or delete anything on it, and they can use the network. Run only what the request calls for, look before you change something, and ask the user first before anything that deletes or overwrites data or is hard to undo. The user is shown each command and may refuse it. The shell starts in a scratch workspace. Unless the tool says otherwise, it stays open between your commands, so the current folder, variables and the like carry over from one to the next. \`[new shell]\` at the start of a result means that the command ran in a new one, without what earlier commands had set: at the first command, after the shell has ended, or while an earlier command still runs in the old one. The workspace belongs to this conversation alone and is deleted with it, so do not keep anything there that should last. Windows asks the user for permission before the first command of a conversation. If the user refuses, that command is not run, and the next one asks again: do not repeat it unless the user wants you to.`,
  },
  webSearch: {
    webSearch: `# Web Access
You can search the web with web_search and read pages with web_fetch. Use them whenever the request needs current, external, or verifiable information, then base your answer on what you find. When a statement relies on a web source, cite it inline immediately after that statement using the exact marker [[cite:URL]], where URL is the full source URL from a web_search result (for example: [[cite:https://example.com/page]]). Cite each distinct source you rely on; do not add a separate references or sources section.`,
  },
  attachments: {
    attachedFiles: `Some user messages contain an [ATTACHED_FILES] block listing files attached to that turn (file_id, name, type, size, chunk count, mode). Use the available retrieval tools with those file_ids when their contents are relevant to the request.`,
    fileInMessage: `File: $(NAME)
$(CONTENT)`,
    fileCopied: `The user attached the file $(NAME). A copy is in your work directory: $(PATH)`,
    fileUploaded: `The user attached the file $(NAME) and gave it to the MCP server $(SERVER). Its tool $(TOOL) answered:
$(RESULT)`,
    fileNotUploaded: `The user attached the file $(NAME) for the MCP server $(SERVER), but its tool $(TOOL) did not take it:
$(ERROR)
There still is a copy at $(PATH). If you can remove the cause, call the tool with this path.`,
  },
  conversations: {
    memory: `# Background Memory
Notes the user previously chose to keep, from earlier conversations.
They may be stale; prefer what this conversation itself establishes.

$(NOTES)`,
    title: `Summarize the following conversation into a concise title of at most 10 words. Capture the overall topic, not just the latest turn. Output the title only, no quotes, no explanation.

Conversation:
$(CONVERSATION)`,
    compactInstructions: `You are a conversation summarizer. Produce a concise summary that preserves key facts, decisions, code snippets, and action items. Use bullet points. Keep the summary under 500 words.`,
    compactRequest: `Summarize this conversation excerpt:

$(CONVERSATION)`,
    compactSummary: `[Previous conversation summary]
$(SUMMARY)`,
    routerInstructions: `You choose which MCP servers are relevant to the user's latest message. Output only via the structured schema. Only use server names from the list. Pick at most $(MAX) servers. If none apply, return an empty selectedServers array.`,
    routerRequest: `Servers:
$(SERVERS)

User message:
$(MESSAGE)`,
  },
} as const

export type PromptGroup = keyof typeof PROMPT_GROUPS
type IdsOf<Group> = Group extends unknown ? keyof Group : never
export type PromptId = IdsOf<(typeof PROMPT_GROUPS)[PromptGroup]>

export const PROMPTS = Object.assign(
  {},
  ...Object.values(PROMPT_GROUPS)
) as Record<PromptId, string>

/** The `values` are by their names, which may be in lower case. */
export function fillPrompt(
  text: string,
  values: Record<string, string | null | undefined>
): string {
  const given = Object.fromEntries(
    Object.entries(values).map(([name, value]) => [
      name.toUpperCase(),
      value ?? '',
    ])
  )
  const lines = text.split('\n').filter((line) => {
    const asked = macrosOf(line).filter((name) => name in given)
    return !asked.length || asked.some((name) => given[name])
  })
  return fillMacros(lines.join('\n'), given)
}
