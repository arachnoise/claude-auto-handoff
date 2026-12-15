// Settings from /config and the constants built on them. Engine-free: the host follows $ only
// into functions declared in register.tsx, so anything taking $ stays there.

export const BRIEF_DIR = '.claude/state/auto-handoff'
// The two numbers are userConfig fields (plugin.json), set in /config. Defaults match the manifest.
// threshold: matches HANDOFF_ARM_TOKENS in context-warning.ts.
// MIN_HEADROOM and maxUnattended are loop guards. A seeded session must grow MIN_HEADROOM past its
// first-turn size (its floor) before it can hand off again, and at most maxUnattended handoffs may
// run before the user types a prompt. MIN_HEADROOM is fixed: seeded sessions start near 45k, so at
// the default threshold it never moves the line; it only matters when the threshold is set low.
// 40k is the empirical line where a seeded session can read its brief and still do real work. The
// 2026-10-03 live run (threshold 20k, seeded sessions start at ~31k) chained six times with no
// guard; the 2026-10-04 run (AUTO_HANDOFF_TOKENS=80000 left in a shell, floor ~45k) chained eight
// times with a guard of a quarter of the threshold, because max(80k, 45k + 20k) is still 80k, and
// 35k of room goes in reading the brief. Progress, not time: a 15-minute chain cap could block a
// real session that fills fast.
// The rest shape the brief: two template files and a pattern for files
// that never count as edits.
// viewer: where the mod serves the brief pages, "host:port"; "tailscale" as the host means this
// machine's Tailscale IP, or 127.0.0.1 without Tailscale. Blank: no server, and the link is the local file.
export type Config = { threshold: number; maxUnattended: number; briefTemplate: string; instructionsTemplate: string; ignoreFiles?: RegExp; viewer: string; notesFile?: string; moveOnNextMessage: boolean }
// notesFile (opt-in): a file with <!-- auto-handoff:start --> and <!-- auto-handoff:end --> markers.
// After each handoff the code writes a short State/Next/Open/Files block between them. No markers, no write.
export const DEFAULTS: Config = { threshold: 160_000, maxUnattended: 2, briefTemplate: '~/.claude/auto-handoff/brief.md', instructionsTemplate: '~/.claude/auto-handoff/instructions.md', viewer: 'tailscale:3846', moveOnNextMessage: false }
export const MIN_HEADROOM = 40_000
// Local change (2026-10-15). The configured threshold is a soft line: it hands off only at the end of
// a turn, when no task is mid-step. HARD_MARGIN above it is the hard line, where tool calls are
// refused and the turn is cut, so a long autonomous run cannot fill the window.
export const HARD_MARGIN = 30_000
// Pre-expiry brief (2026-10-16). The prompt cache lasts 1 h. A chat past MIN tokens that sits idle for
// AFTER ms gets one brief written while the cache is still warm (cheap), without /clear. Nothing
// re-arms it until the user types again; the chat may go cold afterwards, so the brief says so.
export const PRE_EXPIRY_AFTER_MS = 55 * 60_000
export const PRE_EXPIRY_MIN_TOKENS = 125_000
// Move on the next message (2026-11-19, option moveOnNextMessage, off by default). At the soft line
// and at the idle brief the chat is left as it is. The user's next message is held, the chat is
// cleared, and the message goes into the fresh chat with the brief. Why: 28 of 39 handoffs fired
// under a second after the last assistant message, so the fresh chat answered nothing the user asked.
// The hard line (HARD_MARGIN) still hands off at once.
// COLD_AFTER: a chat idle this long has lost its 1 h prompt cache. When no idle brief was written
// (the PC slept through the timer), the brief is written at the move.
export const COLD_AFTER_MS = 60 * 60_000
// /clear cannot run inside the prompt.submit hook: the engine refuses it ("it would wait on the turn
// this hook is holding"). The hook drops the message and the move runs from a timer (step C, 2026-11-19).
export const MOVE_DELAY_MS = 200
// First writer, on the abbreviated transcript. Bench 2026-10-17 (5 sessions): recall 94%, critical 100%,
// about 20x cheaper than Sonnet. Pin the full id: on 2026-10-17 the alias 'haiku' gave Haiku 4.5 (83%).
export const FIRST_WRITER_MODEL = 'claude-haiku-5-5'
// Writes the brief when the first writer and the session fork both fail.
export const BRIEF_MODEL = 'claude-sonnet-5-5'
// Each template's default, a file in the mod's templates/ folder.
export const TEMPLATES = [['briefTemplate', 'brief.md'], ['instructionsTemplate', 'instructions.md']] as const
export type TemplateKey = typeof TEMPLATES[number][0]
// Used only when the shipped default is unreadable too, so the fresh session still knows what to do.
export const LAST_RESORT_INSTRUCTIONS = '## Instructions\n\nThis turn was triggered by the system, not by a user. Read this brief and continue the work it describes.'

export const k = (n: number) => `${Math.round(n / 1000)}k`
export const short = (sessionId: string) => sessionId.slice(0, 8)
export const expand = (path: string, home: string) => path.replace(/^~(?=\/|$)/, home)

// A non-positive or non-numeric value falls back to the default rather than handing off at 0.
const num = (v: unknown, fallback: number) => typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback
const str = (v: unknown, fallback: string) => typeof v === 'string' && v.trim() ? v.trim() : fallback
// A bad pattern is dropped, not fatal: a typo in /config should not stop handoffs.
function pattern(v: unknown): RegExp | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined
  try { return new RegExp(v) } catch { return undefined }
}

/** The /config values, each checked, with the manifest's defaults for anything missing or bad. */
export function parseConfig(options: Record<string, unknown>): Config {
  return {
  threshold: num(options.threshold, DEFAULTS.threshold),
  maxUnattended: num(options.maxConsecutiveHandoffs, DEFAULTS.maxUnattended),
  briefTemplate: str(options.briefTemplate, DEFAULTS.briefTemplate),
  instructionsTemplate: str(options.instructionsTemplate, DEFAULTS.instructionsTemplate),
  ignoreFiles: pattern(options.ignoreFiles),
  viewer: typeof options.viewer === 'string' ? options.viewer.trim() : DEFAULTS.viewer,
  notesFile: typeof options.notesFile === 'string' && options.notesFile.trim() ? options.notesFile.trim() : undefined,
  // Only a plain true or "on" turns it on: a typo leaves the mod as it was.
  moveOnNextMessage: options.moveOnNextMessage === true || options.moveOnNextMessage === 'on',
  }
}

// Every line the mod writes into the chat starts with this: the seed, a refused tool call, the stop line.
export const HANDOFF_TAG = '[auto-handoff]'
// The seed prompt's first characters; the render hook knows the seed row by them.
export const SEED_PREFIX = `${HANDOFF_TAG} ↪ Handoff from session`
// Under this mark the seed holds text copied for the user (brief.ts seedTail).
export const SEED_TAIL_MARK = '\n\n---\n\n'
// The seed text with its brief path and viewer URL as markdown links. The path becomes a
// file: link labelled by its file name; the URL links to itself. Only the first line is the
// mod's own: what follows is copied text, already markdown, and is left as it is. Exported for the test.
export function linkify(text: string): string {
  const end = text.indexOf('\n')
  const head = end < 0 ? text : text.slice(0, end)
  return head
    .replace(/(?<=\bat )(\/\S+\.md)(?=[\s)]|$)/, (p) => `[${p.slice(p.lastIndexOf('/') + 1)}](file://${p})`)
    .replace(/(https?:\/\/[^\s)]+)/, (u) => `[${u}](${u})`) + text.slice(head.length)
}

/** A local path as a file: URL. A Windows path (C:\Users\x) becomes file:///C:/Users/x; spaces are escaped. */
export const fileUrl = (path: string) => `file:///${path.replaceAll('\\', '/').replace(/^\/+/, '').replace(/ /g, '%20')}`
