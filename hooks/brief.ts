import type { SessionMessage } from 'claude-code'
import { renderTemplate, sectionHeadings } from './templates.ts'
import { HANDOFF_TAG, fileUrl } from './config.ts'

// Brief building.
// Files, commits, issues and the last real request come from the transcript in code;
// Haiku only writes the judgment sections. Its reply is checked, and the facts alone
// stand in when it fails.

const MAX_MESSAGES = 120
const MAX_MSG_CHARS = 2_000
const MAX_TRANSCRIPT_CHARS = 150_000

// Harness signals that arrive as user messages but are never the user's words.
const META_PREFIXES = ['Stop hook feedback', '[Automatic handoff]', HANDOFF_TAG, '[Image', '<system-reminder>', '<command-name>', '<local-command']

const EDIT_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit'])
const GIT_COMMIT_OUTPUT = /^\[[\w./-]+(?: \(root-commit\))? ([0-9a-f]{7,})\] (.+)$/m

export type Facts = {
  filesModified: string[]
  commits: string[]
  issues: string[]
  lastUserMessage?: string
  handoffTokens?: number
  threshold?: number
  /** Where the base threshold came from: the env override or the /config setting. */
  thresholdSource?: string
  seededSessionStartSize?: number
  /** Handoffs since the user last typed, this one included. */
  unattendedCount?: number
  /** Which handoff this is in its chain (1 for the first, 2 for the second, etc.). */
  depth?: number
  /** Every real user message, oldest first, each shortened to LEDGER_MSG_CHARS. Written by code, never by a model. */
  userLedger?: string[]
  /** The last assistant message, verbatim up to LAST_MSG_CHARS. */
  lastAssistantMessage?: string
  /** Paths, commands and IDs from recent messages that appear more than once: likely to matter. */
  anchors?: string[]
  /** The assistant texts before the last one, oldest first, verbatim (long ones cut in the middle). Written by code. */
  recentAssistant?: string[]
  /** Files written by Edit/Write since the user's last real message: what the user has not seen yet. */
  filesSinceUser?: string[]
}

const LEDGER_MSG_CHARS = 900
const LEDGER_TOTAL_CHARS = 12_000
export const LAST_MSG_CHARS = 6_000
// With the last message, the brief holds the last 10 assistant texts word for word. Tests on 39 real
// handoffs (2026-11-19): exact facts of the last 30 texts kept 48.5% -> 62.1%, +1,109 tokens median.
export const RECENT_MSG_COUNT = 9
const RECENT_MSG_CHARS = 1_500
const RECENT_TOTAL_CHARS = 9_000

/** Keeps the head and the tail of a long text, saying how much was cut. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text
  const head = Math.ceil(max * 0.6)
  const tail = max - head
  return `${text.slice(0, head)}\n[... ${text.length - max} chars cut ...]\n${text.slice(-tail)}`
}

/** The user's messages in order. Oldest ones go first when the total is over the cap; the first message always stays. */
export function buildUserLedger(messages: readonly SessionMessage[]): string[] {
  const out = messages.map(userText).filter((t): t is string => !!t).map(t => clip(t, LEDGER_MSG_CHARS))
  let total = out.reduce((n, t) => n + t.length, 0)
  while (out.length > 1 && total > LEDGER_TOTAL_CHARS) total -= out.splice(1, 1)[0]!.length
  return out
}

const ANCHOR_TICKS = /`([^`\n]{4,120})`/g
const ANCHOR_PATHS = /(?:[A-Za-z]:[\\/][^\s`'"<>|]{3,}|~\/[^\s`'"<>|]{3,})/g
const looksLikeAnchor = (s: string) => /[\\/._-]|\d/.test(s) && !/^\s*(true|false|null|\d{1,3})\s*$/.test(s) && !/\s{2,}/.test(s)

/** Backticked tokens and paths seen in the last 60 messages that occur in at least two of them. Repeats mean the work kept coming back to them. */
export function collectAnchors(messages: readonly SessionMessage[]): string[] {
  const count = new Map<string, number>()
  for (const m of messages.slice(-60)) {
    const hits = [...m.text.matchAll(ANCHOR_TICKS)].map(x => x[1]!.trim()).filter(looksLikeAnchor)
    hits.push(...(m.text.match(ANCHOR_PATHS) ?? []).map(p => p.replace(/[.,;:)]+$/, '')))
    for (const h of new Set(hits)) count.set(h, (count.get(h) ?? 0) + 1)
  }
  return [...count].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).map(([a]) => a).slice(0, 30)
}

const norm = (s: string) => s.toLowerCase().replaceAll('\\', '/').replace(/[*`_]/g, '')

/** Anchors that appear in none of the given texts (the brief and the facts the code adds to it). */
export function missingAnchors(anchors: readonly string[], ...texts: string[]): string[] {
  const hay = norm(texts.join('\n'))
  return anchors.filter(a => !hay.includes(norm(a))).slice(0, 15)
}

/** The user's own words, or undefined for a harness signal or a tool-result-only message. */
export function userText(m: SessionMessage): string | undefined {
  if (m.role !== 'user') return undefined
  const raw = m.text.trim()
  if (!raw) return undefined
  // A carried seed is the mod's prompt, but the part between the marks is the user's own message.
  return carriedOf(raw) ?? (isMeta(raw) ? undefined : raw)
}

// The user's message inside a carried seed (register.tsx seedFresh), between these two marks.
export const CARRIED_OPEN = '**Your message (carried over, word for word):**\n\n'
export const CARRIED_CLOSE = '\n\n<!-- carried-end -->'
/** The user's own message from a carried seed, or undefined when the text is not one. */
export function carriedOf(text: string): string | undefined {
  if (!text.includes(HANDOFF_TAG)) return undefined
  const a = text.indexOf(CARRIED_OPEN)
  if (a < 0) return undefined
  const b = text.indexOf(CARRIED_CLOSE, a)
  return text.slice(a + CARRIED_OPEN.length, b < 0 ? undefined : b).trim() || undefined
}

// Claude Code shows a mod's prompt to the model as "The <mod> plugin sent a message:\n<text>".
// The seed under that line is still the mod's own, not something the user typed.
const PLUGIN_WRAP = /^The \S+ plugin sent a message:\s*/
function isMeta(text: string): boolean {
  const own = text.replace(PLUGIN_WRAP, '')
  return META_PREFIXES.some(p => own.startsWith(p))
}

function commitSubject(command: string): string | undefined {
  if (!/\bgit\b[^\n|;&]*\bcommit\b/.test(command)) return undefined
  const heredoc = command.match(/<<\s*'?(\w+)'?\n([\s\S]*?)\n\1/)
  if (heredoc) return heredoc[2]?.trim().split('\n')[0]
  return command.match(/-m\s+(["'])(.+?)\1/)?.[2]
}

/** ignoreFiles: paths that never count as edits (auto-synced state, caches); the ignoreFiles setting. */
export function extractFacts(messages: readonly SessionMessage[], ignoreFiles?: RegExp): Facts {
  const files = new Set<string>()
  const commits: string[] = []
  const issues = new Set<string>()
  let lastUserMessage: string | undefined
  const sinceUser = new Set<string>()
  for (const m of messages) {
    const said = userText(m)
    if (said) { lastUserMessage = said; sinceUser.clear() }
    for (const n of `${said ?? (m.role === 'assistant' ? m.text : '')}`.matchAll(/(?<![\w&/])#(\d{2,5})\b/g)) issues.add(`#${n[1]}`)
    for (const t of m.toolUses) {
      const path = t.input.file_path ?? t.input.notebook_path
      if (EDIT_TOOLS.has(t.tool) && typeof path === 'string' && !t.isError && !ignoreFiles?.test(path)) { files.add(path); sinceUser.add(path) }
      if (t.tool !== 'Bash' || typeof t.input.command !== 'string' || t.isError) continue
      // git's own "[main abc1234] subject" line is the proof a commit landed; the command is the fallback
      const out = t.text?.match(GIT_COMMIT_OUTPUT)
      const subject = out ? `${out[2]} (${out[1]})` : t.text === undefined ? commitSubject(t.input.command) : undefined
      if (subject && !commits.includes(subject)) commits.push(subject)
    }
  }
  // The mod's own "[auto-handoff] ... Stopping this turn" line is not what the user was reading.
  // Walks back from the end: the last assistant text, then the ones before it while they fit the cap.
  let lastAssistant: string | undefined
  const recent: string[] = []
  let recentChars = 0
  for (let i = messages.length - 1; i >= 0 && recent.length < RECENT_MSG_COUNT; i--) {
    const m = messages[i]!
    const text = m.role === 'assistant' ? m.text.trim() : ''
    if (!text || text.startsWith(HANDOFF_TAG)) continue
    if (lastAssistant === undefined) { lastAssistant = text; continue }
    const cut = clip(text, RECENT_MSG_CHARS)
    if ((recentChars += cut.length) > RECENT_TOTAL_CHARS) break
    recent.unshift(cut)
  }
  return {
    recentAssistant: recent, filesSinceUser: [...sinceUser].slice(-20),
    filesModified: [...files].slice(-20), commits: commits.slice(-10), issues: [...issues].slice(-15), lastUserMessage,
    userLedger: buildUserLedger(messages),
    lastAssistantMessage: lastAssistant ? clip(lastAssistant, LAST_MSG_CHARS) : undefined,
    anchors: collectAnchors(messages),
  }
}

/** The transcript as Haiku reads it. Harness signals are labelled so they are not taken for the user. */
export function renderTranscript(messages: readonly SessionMessage[]): string {
  const lines = messages.slice(-MAX_MESSAGES).map(m => {
    const role = m.role === 'user' && m.text.trim() && !userText(m) ? 'system signal (not the user)' : m.role
    const text = m.text.length > MAX_MSG_CHARS ? m.text.slice(0, MAX_MSG_CHARS) + ' [truncated]' : m.text
    const tools = m.toolUses.map(t => `  [tool ${t.tool}${t.isError ? ' ERROR' : ''}] ${JSON.stringify(t.input).slice(0, 300)}`)
    return [`### ${role}`, text, ...tools].filter(Boolean).join('\n')
  })
  const joined = lines.join('\n\n')
  return joined.length > MAX_TRANSCRIPT_CHARS ? joined.slice(-MAX_TRANSCRIPT_CHARS) : joined
}

function list(items: string[], empty: string): string {
  return items.length ? items.map(i => `- ${i}`).join('\n') : empty
}

// The only token figures the brief may use. Haiku once wrote "burned its 200k budget" for a
// session at 93k because the prompt held no numbers at all.
function handoffNumbersBlock(f: Facts): string {
  const lines = []
  if (f.depth !== undefined) lines.push(`- **Handoff depth:** ${f.depth}`)
  if (f.handoffTokens !== undefined) lines.push(`- **Tokens at handoff:** ${f.handoffTokens} (${k(f.handoffTokens)})`)
  if (f.threshold !== undefined) lines.push(`- **Threshold:** ${f.threshold} (${k(f.threshold)})${f.thresholdSource ? `, from ${f.thresholdSource}` : ''}`)
  if (f.seededSessionStartSize !== undefined) lines.push(`- **This session's starting size (seeded from a handoff):** ${f.seededSessionStartSize} (${k(f.seededSessionStartSize)})`)
  if (f.unattendedCount !== undefined) lines.push(`- **Handoffs in a row with no user message:** ${f.unattendedCount}`)
  return lines.length ? `## Handoff Numbers\n${lines.join('\n')}\n` : ''
}

const k = (n: number) => `${Math.round(n / 1000)}k`

export function factsBlock(f: Facts, withLastMessage = true): string {
  const numbers = handoffNumbersBlock(f)
  const files = `## Files Modified (from Edit/Write calls)
${list(f.filesModified, 'None.')}

## Commits This Session
${list(f.commits, 'None.')}

## GitHub Issues Mentioned
${f.issues.length ? f.issues.join(', ') : 'None.'}`
  const all = [numbers, files].filter(Boolean).join('\n')
  return withLastMessage ? `${all}\n\n## Last Real User Message (verbatim)\n${f.lastUserMessage ?? 'None found.'}` : all
}

/** Added to the brief prompt when the brief is written while the chat sits idle and may go cold. */
export const COLD_NOTE = "This brief is written while the chat sits idle. The chat may go cold and be picked up much later by a fresh session that has none of this context. Make the brief self-contained: state exactly where the work stopped, what is DONE and what is not, the next concrete step, and every decision and approval in the user's own words. Name the files and commands to re-check first. Do not rely on anything only this chat remembers."

export function briefPrompt(messages: readonly SessionMessage[], facts: Facts, template: string, extra = ''): string {
  // Data first, instructions last.
  return `## Extracted Facts\n${factsBlock(facts)}\n\n## Conversation\n${renderTranscript(messages)}\n\n---\n\n${template.trim()}${extra ? `\n\n${extra}` : ''}`
}

/** For a fork of the session: the conversation is already the context, so only facts and the template go in. */
export function forkBriefPrompt(facts: Facts, template: string, extra = ''): string {
  return `The conversation above is the session being handed off. Do not continue its work and make no tool calls. Write only the handoff brief.\n\n## Extracted Facts\n${factsBlock(facts)}\n\n---\n\n${template.trim()}${extra ? `\n\n${extra}` : ''}`
}

/** A reply that holds none of the template's sections is a dialogue fragment, not a brief. */
export function isValidBrief(text: string, template: string): boolean {
  return sectionHeadings(template).some(h => text.includes(h))
}

// Whether the brief's last-request section
// says the request is not (fully) answered. A chain with no user message is not a real request.
export function hasUnansweredLastRequest(text: string): boolean {
  const heading = /##\s*Last Request from the User/i.exec(text)
  if (!heading) return false
  const rest = text.slice(heading.index + heading[0].length)
  const next = /^#{1,6}\s/m.exec(rest)
  const section = next ? rest.slice(0, next.index) : rest
  if (/No user message found|^\s*\[auto-handoff\]/i.test(section)) return false
  return /\bStatus[\s*_`]*:[\s*_`"]*(Not (?:yet |fully )?answered|Partially answered|Unanswered)/i.test(section)
}

export type BriefContext = {
  sessionId: string
  /** The session's transcript file. */
  transcript: string
  /** The instructions template, rendered at the top of the brief. */
  instructions: string
}

export function assembleBrief(ctx: BriefContext, facts: Facts, haiku: string | undefined): string {
  const header = `${renderTemplate(ctx.instructions, { priority: haiku ? hasUnansweredLastRequest(haiku) : false })}

## Session Handoff Brief

- **Previous Session:** ${ctx.sessionId}
- **Transcript:** \`${ctx.transcript}\`

## How to Use This Brief
${haiku ? 'A model wrote the judgment sections. Code wrote the user messages, the last assistant message, the facts and the numbers.' : 'The writer model did not return a usable brief, so this holds only facts extracted in code. Read the transcript for the rest.'} Treat every line as a starting point, not a fact. Before acting on a line, check it yourself with one read: git status, gh pr view, or Read the file. If a fact is missing, grep the transcript before asking the user.`
  // A valid Haiku brief already quotes the last request in its own section.
  return [header, haiku?.trim(), codeSections(facts, haiku), factsBlock(facts, !haiku)].filter(Boolean).join('\n\n')
}

/** Sections the code writes from the transcript, so no model has to copy them (cheaper, and exact). */
export function codeSections(f: Facts, writerText: string | undefined): string {
  const parts: string[] = []
  if (f.userLedger?.length) parts.push(`## User Messages (verbatim, written by code)\nOldest first. This is the record of what the user said and approved. An action is approved only if their words are here.\n\n${f.userLedger.map((t, i) => `${i + 1}. ${t.replaceAll('\n', '\n   ')}`).join('\n')}`)
  if (f.recentAssistant?.length) parts.push(`## Earlier Assistant Messages (verbatim, written by code)\nThe ${f.recentAssistant.length} assistant texts before the last one, oldest first. Long ones are cut in the middle.\n\n${f.recentAssistant.join('\n\n---\n\n')}`)
  if (f.lastAssistantMessage) parts.push(`## Last Assistant Message (verbatim, written by code)\nThis is what the user was reading when the handoff fired.\n\n${f.lastAssistantMessage}`)
  const dropped = missingAnchors(f.anchors ?? [], writerText ?? '', ...(f.userLedger ?? []), ...(f.recentAssistant ?? []), f.lastAssistantMessage ?? '')
  if (dropped.length) parts.push(`## Items the writer left out (added by code, unchecked)\nThese paths, commands and names came up more than once in recent messages and are not in the brief above.\n${dropped.map(d => `- \`${d}\``).join('\n')}`)
  return parts.join('\n\n')
}

/**
 * What the seed row shows the user under the handoff line: the last message, which they often had
 * no time to read (28 of 39 handoffs fired under a second after it, 2026-11-19), and the files
 * written since they last typed. Copied by code, so nothing is reworded and no model tokens are spent.
 */
export function seedTail(f: Facts): string {
  const parts: string[] = []
  if (f.lastAssistantMessage) parts.push(`**My last message in the old chat (copied by code, word for word):**\n\n${f.lastAssistantMessage}`)
  if (f.filesSinceUser?.length) parts.push(`**Files written since your last message:**\n${f.filesSinceUser.map(p => `- [${p.split(/[\\/]/).pop()}](${fileUrl(p)}) \`${p}\``).join('\n')}`)
  return parts.join('\n\n')
}

// Move on the next message. The brief was written before the user typed, so at the move the code
// adds three things: a note at the top of the Instructions (the turn is the user's, not the
// system's), the transcript entries that landed after the brief, and the held message itself.
export const CARRIED_NOTE = `**CARRIED MESSAGE. The user sent a message in the old chat. The mod held it, moved the chat here and sent it as this turn's prompt, word for word. It is under "Carried Message from the User" at the end of this brief. This wins over every line below that says the turn was triggered by the system, and over any PRIORITY line.**
- After the opening block, answer the carried message first. Continue earlier work only if the message asks for it.
- The carried message is the user's own. It counts as one of the "User Messages (verbatim)".
- A bare "yes", "go" or "do it" approves only what the last assistant message named ("Last Assistant Message" below, also shown in the seed row). It approves nothing else. If that message named no action, ask what the yes is for.
- The user read your last message before they typed. In the opening block, "Waiting on you" lists only what the carried message leaves open.
- "After the Brief", when present, is newer than every section above it.`
// A move at the end of a turn that an event started (a task notification, another session's message,
// a wake-up). No user message comes with it, so nothing here may read as the user's words.
export const EVENT_NOTE = `**MOVED AT A TURN END. The old chat moved here after a turn that an automated event started (a task notification, a message from another session, a wake-up), not the user. No user message came with this move, and the event grants no approval.**
- "After the Brief", when present, is newer than every section above it. Continue the work from where it ends.`
const CARRIED_MARK = '<!-- carried-start -->'
const AFTER_BRIEF_CHARS = 20_000

/**
 * The brief as the fresh chat reads it after a move: the carried note, what landed after the brief
 * was written (count: the number of transcript entries the brief saw), and the user's held message.
 * Running it again on its own output replaces the earlier additions (a move cut by a restart runs twice).
 */
// message undefined: a move at the end of an event's turn. The event note replaces the carried note,
// and there is no "Carried Message from the User" section.
export function carryBrief(body: string, message: string | undefined, messages: readonly SessionMessage[], count: number): string {
  const atTurnEnd = message === undefined
  const cut = body.indexOf(`\n\n${CARRIED_MARK}`)
  let base = cut < 0 ? body : body.slice(0, cut)
  for (const n of [CARRIED_NOTE, EVENT_NOTE]) base = base.replace(`${n}\n\n`, '')
  base = base.trimEnd()
  const note = atTurnEnd ? EVENT_NOTE : CARRIED_NOTE
  const nl = base.indexOf('\n')
  const noted = base.startsWith('## Instructions') && nl > 0
    ? `${base.slice(0, nl)}\n\n${note}\n\n${base.slice(nl).trimStart()}`
    : `## Instructions\n\n${note}\n\n${base}`
  const newer = count >= 0 && count < messages.length ? messages.slice(count) : []
  const after = renderTranscript(newer)
  const parts = [noted, CARRIED_MARK]
  if (after) parts.push(`## After the Brief (written by code)\nThese ${newer.length} transcript entries are newer than the brief: work that landed while the chat waited${atTurnEnd ? '' : ' for the user'}.${after.length > AFTER_BRIEF_CHARS ? ' The oldest part is cut.' : ''}\n\n${after.slice(-AFTER_BRIEF_CHARS)}`)
  if (!atTurnEnd) parts.push(`## Carried Message from the User (verbatim, written by code)\nThe user typed this after everything above. It is this turn's request.\n\n${message}`)
  return parts.join('\n\n')
}

/** The four-line notes block the writer was asked for, or undefined. */
export function extractNotesBlock(text: string): string | undefined {
  const at = text.search(/^## Notes Block\s*$/m)
  if (at < 0) return undefined
  const rest = text.slice(at).split('\n').slice(1)
  const end = rest.findIndex(l => l.startsWith('## '))
  const lines = (end < 0 ? rest : rest.slice(0, end)).map(l => l.trim()).filter(l => /^(State|Next|Open|Files):/.test(l))
  return lines.length >= 3 ? lines.join('\n') : undefined
}

const NOTES_START = '<!-- auto-handoff:start -->'
const NOTES_END = '<!-- auto-handoff:end -->'

/** Puts one dated line block between the markers in a notes file. Text outside the markers is never touched. Returns undefined when the file has no markers. */
export function replaceNotesBlock(file: string, date: string, block: string): string | undefined {
  const a = file.indexOf(NOTES_START)
  const b = file.indexOf(NOTES_END)
  if (a < 0 || b < a) return undefined
  const body = block.split('\n').map(l => `- ${l}`).join('\n')
  return `${file.slice(0, a + NOTES_START.length)}\n(auto, ${date})\n${body}\n${file.slice(b)}`
}

// A token figure: "93k", "93.1k", "93,105 tokens", "93105 tokens".
const TOKEN_FIGURE = /\b(\d{1,4}(?:\.\d+)?)k\b|\b(\d{1,3}(?:,\d{3})+|\d{4,7})(?= tokens\b)/gi

const figureValue = (k?: string, whole?: string) => k !== undefined ? Number(k) * 1000 : Number(whole!.replace(/,/g, ''))

/**
 * Marks every token figure in Haiku's text that the Handoff Numbers block does not hold, within
 * rounding to the nearest thousand. The template asks Haiku to copy those numbers; this makes it a
 * rule. Figures are marked, not removed, so the next session sees what was claimed and that it is
 * unchecked. With no numbers block, every figure is marked.
 */
export function markUnverifiedFigures(text: string, f: Facts): { text: string; flagged: string[] } {
  const block = handoffNumbersBlock(f)
  const allowed = [
    ...[...block.matchAll(/\b(\d{1,4}(?:\.\d+)?)k\b/g)].map(m => figureValue(m[1])),
    ...[...block.matchAll(/\b\d{4,7}\b/g)].map(m => Number(m[0])),
  ]
  const flagged: string[] = []
  const marked = text.replace(TOKEN_FIGURE, (match: string, k?: string, whole?: string) => {
    const value = figureValue(k, whole)
    if (allowed.some(a => Math.abs(a - value) < 1000)) return match
    flagged.push(match)
    return `${match} [unverified: not in Handoff Numbers]`
  })
  return { text: marked, flagged }
}

// Secrets a user pasted into the chat reach the brief through the transcript, and the brief is a
// file on disk plus a served page. Masked before writing; each pattern keeps a short prefix so the
// reader still sees which kind of key it was.
const SECRET_PATTERNS: [RegExp, string][] = [
  [/\b(sk-or-v1-|sk-ant-[a-z0-9]+-|sk-proj-|sk-)[A-Za-z0-9_-]{20,}/g, '$1[REDACTED]'],
  [/\b(hf_|ghp_|gho_|ghs_|github_pat_|xox[abp]-|tskey-[a-z]+-)[A-Za-z0-9_-]{16,}/g, '$1[REDACTED]'],
  [/\b(AKIA)[A-Z0-9]{16}\b/g, '$1[REDACTED]'],
  [/(PVEAPIToken=[^=\s]+=)[0-9a-f-]{36}/gi, '$1[REDACTED]'],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/-]{24,}=*/g, '$1[REDACTED]'],
]

/** Masks API keys and tokens in text that will be written to disk. */
export function redactSecrets(text: string): string {
  return SECRET_PATTERNS.reduce((t, [re, to]) => t.replace(re, to), text)
}
