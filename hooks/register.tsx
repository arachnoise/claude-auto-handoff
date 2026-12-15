import type { EngineInterface, Register, SessionMessage, Timer } from 'claude-code'
import { CARRIED_CLOSE, CARRIED_OPEN, COLD_NOTE, assembleBrief, briefPrompt, carryBrief, extractFacts, extractNotesBlock, forkBriefPrompt, isValidBrief, markUnverifiedFigures, missingAnchors, redactSecrets, replaceNotesBlock, seedTail } from './brief.ts'
import { chainOf, parseBrief, renderPage, viewerLink, withHeader } from './viewer.ts'
import type { Entry } from './viewer.ts'
import { LAUNCH_JS, SERVER_JS, parseAddress } from './server.ts'
import { isSpinning, panelTree } from './panel.tsx'
import type { Line, Panel } from './panel.tsx'
import { BRIEF_DIR, BRIEF_MODEL, COLD_AFTER_MS, DEFAULTS, FIRST_WRITER_MODEL, HANDOFF_TAG, HARD_MARGIN, LAST_RESORT_INSTRUCTIONS, MIN_HEADROOM, MOVE_DELAY_MS, PRE_EXPIRY_AFTER_MS, PRE_EXPIRY_MIN_TOKENS, SEED_PREFIX, SEED_TAIL_MARK, TEMPLATES, expand, k, linkify, parseConfig, short } from './config.ts'
import type { Config, TemplateKey } from './config.ts'

// At the token threshold, Haiku writes a handoff brief, the mod runs /clear, then seeds the
// fresh session with a pointer to the brief. Interactive terminal sessions only: where a
// wrapper pipes the session and owns the context limit (DISABLE_AUTO_COMPACT), the mod only logs.

let cfg: Config = DEFAULTS
// Origins the engine stamps on a prompt the person sent; the seed arrives as { kind: 'plugin' }.
const USER_ORIGINS = new Set(['composer', 'bridge'])
// Rough chars-per-token for tool output, used to project the next request's size.
const CHARS_PER_TOKEN = 4
// The panel above the prompt (panel.tsx) is the whole UI. No status entry: the host draws one
// as "⚠ auto-handoff:", which reads as an error.
const LOG = `~/${BRIEF_DIR}/auto-handoff.log`

// problem: why the brief is facts only, when Haiku's summary was unusable.
// tail: the last assistant message and the files since the user's last message, shown in the seed row.
// carried: the user's message that started the move (moveOnNextMessage); the seed then holds it.
// event: a move at the end of a turn an automated event started. newer: the entries after the brief, what
// carryBrief needs if a typed message joins before the seed, when /clear has already emptied the transcript.
type Pending = { oldSession: string; briefPath: string; tokens: number; chain: string; link: string; problem?: string; tail?: string; carried?: string; event?: { newer: readonly SessionMessage[] } }
// Move on the next message. 'clear': brief, /clear, seed (the hard line, or the option off).
// 'cold': the pre-expiry brief. 'wait': the soft-line brief with the option on. The last two leave the chat as it is.
type Mode = 'clear' | 'cold' | 'wait'
// Kept in the store as wait:<session>, so a restart does not lose it: the brief is written and the
// user's next message moves the chat. count: transcript entries the brief saw; newer ones are added at the move.
type Wait = { briefPath: string; tokens: number; chain: string; problem?: string; count: number; at: number }



// Module variables survive /clear; $.state does not.
let pending: Pending | undefined
// 'quiet': a brief is being written for a chat that stays as it is (wait, cold). No /clear follows,
// so the tool gate must not tell the model that a handoff is under way (see busy).
let inFlight: false | 'brief' | 'quiet' = false
let seededSession: string | undefined
let floor: number | undefined
let unattended = 0 // handoffs since the user last typed a prompt
let pausedSession: string | undefined
// The handoff the fresh session came from, until its first request is measured and shown on the panel.
let handedFrom: { session: string; tokens: number; link: string; problem?: string } | undefined
// The seeded session's place in its chain of handoffs, for its own brief's header. Also kept in
// the store as lineage:<session>, because a hot reload resets module variables: a session seeded
// before a reload would otherwise start a new chain when it hands off.
type Lineage = { from: string; chain: string; depth?: number }
let lineage: Lineage | undefined
// Tokens added since the last response measured the context: tool results and the
// response's own output. turn.complete alone missed a turn whose reads jumped from 63k
// straight past the window, because the request that would have measured it failed.
let unmeasured = 0
// The session whose tool call the gate refused. The refusal tells the model a handoff is coming,
// so one must follow even when the next response measures under the threshold: the gate counts
// tool output at CHARS_PER_TOKEN, which ran high in a live test (projected 83.7k, measured 72.5k)
// and left a session that stopped working with no handoff.
let gated: string | undefined
// Set once the startup chores ran, on the first prompt. The mod has no classic.SessionStart hook:
// cc-plugin-sec-default skips it for installed mods (from 2026-10-10) and prints a notice each session.
let startedUp = false
// The message being moved, from the drop to the seed. Its text is also in the store as held:<session>,
// written before anything else: a restart between the drop and the seed must not lose what the user typed.
// No text: a move at the end of an event's turn (moveAtTurnEnd). A message typed during it joins as text.
let moving: { sessionId: string; text?: string; tokens: number } | undefined
// The session whose current turn an automated event started (task notification, another session's
// message, a wake-up) while its brief waited. At that turn's end the chat moves (moveAtTurnEnd).
let eventTurn: string | undefined
// A session whose move at a turn end failed: no second try; the hard line is its backstop.
let eventMoveFailed: string | undefined
// The session whose skipped move (loop guard paused) is already in the log.
let eventPauseLogged: string | undefined
// The soft-line brief while it is being written with the option on. A message typed meanwhile waits for it.
let waitBrief: Promise<void> | undefined
const busy = () => inFlight === 'brief' || !!pending

// Windows sets USERPROFILE, not HOME. With HOME unset, every path built on it began with
// "undefined/", which $.fs resolves under the session's working directory: briefs, templates
// and pages landed inside the user's project.
async function homeDir($: EngineInterface): Promise<string | undefined> {
  return (await $.env.get('HOME')) || (await $.env.get('USERPROFILE'))
}

// Opt-in (config notesFile). Writes the writer's Notes Block between the file's markers. A missing
// file, missing markers or a short block change nothing. Text outside the markers is never touched.
async function writeNotes($: EngineInterface, notesFile: string | undefined, writerText: string | undefined, sessionId: string) {
  if (!notesFile || !writerText) return
  try {
    const block = extractNotesBlock(writerText)
    if (!block) { await log($, `notes block missing in brief session=${sessionId}`); return }
    const home = (await homeDir($)) ?? ''
    const cwd = await $.session.cwd()
    const path = notesFile.startsWith('~') ? expand(notesFile, home) : /^([a-zA-Z]:)?[\\/]/.test(notesFile) ? notesFile : `${cwd}/${notesFile}`
    const file = await $.fs.read(path) as string
    const next = replaceNotesBlock(file, new Date().toISOString().slice(0, 10), block)
    if (next === undefined) { await log($, `notes file has no markers, left alone: ${path}`); return }
    await $.fs.write(path, next)
    await log($, `notes block written to ${path} session=${sessionId}`)
  } catch (err) {
    await log($, `notes write failed ${String(err)}`)
  }
}

// On Windows the log's `sh -c` append must not run at all. Where `sh` is missing they fail, but on some
// machines the command text reaches cmd instead, whose `mkdir` makes a folder of every word:
// `$1`, `if`, `then`, `nohup` and a file named `$5`, left in the session's working folder (#4).
// Asked once: the platform does not change within a process.
let windows: boolean | undefined
async function isWindows($: EngineInterface): Promise<boolean> {
  if (windows === undefined) {
    try { windows = (await $.session.info()).platform === 'windows' } catch { return false }
  }
  return windows
}

async function log($: EngineInterface, line: string) {
  try {
    const path = `${await homeDir($)}/${BRIEF_DIR}/auto-handoff.log`
    const stamped = `${new Date().toISOString()} ${line}`
    // Where there is a `sh`, append: an append is atomic, so concurrent sessions and the viewer
    // server (which appends its own output here) never drop each other's lines.
    if (!await isWindows($)) try {
      const { exitCode } = await $.process.run(['sh', '-c', 'mkdir -p "$(dirname "$2")" && printf "%s\\n" "$1" >> "$2"', 'sh', stamped, path])
      if (exitCode === 0) return
    } catch {}
    // Windows has no `sh`. $.fs has no append, so the log is read and rewritten: two lines logged
    // at the same instant can lose one. It keeps the last ~500 KB, cut at a line, so a read never
    // hits $.fs's 4 MiB cap.
    const old = await $.fs.read(path).catch(() => '')
    const kept = typeof old !== 'string' ? '' : old.length > 1_000_000 ? old.slice(old.indexOf('\n', old.length - 500_000) + 1) : old
    await $.fs.write(path, `${kept}${stamped}\n`)
  } catch {}
}


const readText = async ($: EngineInterface, path: string) => {
  try {
    const text = await $.fs.read(path)
    if (typeof text === 'string' && text.trim()) return text
  } catch {}
  return undefined
}
// The brief text with the carried (or event) note and what is newer than it: see carryBrief.
const withCarried = (raw: string, text: string | undefined, messages: readonly SessionMessage[], count: number) => {
  const { header, body } = parseBrief(raw)
  return withHeader(header, redactSecrets(carryBrief(body, text, messages, count)))
}
const shipped =($: EngineInterface, key: TemplateKey) => `${$.plugin.root}/templates/${TEMPLATES.find(t => t[0] === key)![1]}`

// The template file at its configured path, else the default the mod ships, else ''.
async function template($: EngineInterface, key: TemplateKey): Promise<string> {
  return await readText($, expand(cfg[key], await homeDir($) ?? '')) ?? await readText($, shipped($, key)) ?? ''
}

// A new session writes each template to its path if nothing is there yet, so the files exist
// to be edited. A file the user wrote is never touched.
async function writeMissingTemplates($: EngineInterface) {
  const home = await homeDir($) ?? ''
  for (const [key] of TEMPLATES) {
    const path = expand(cfg[key], home)
    try { await $.fs.read(path); continue } catch {}
    const text = await readText($, shipped($, key))
    if (!text) { await log($, `template default unreadable ${shipped($, key)}`); continue }
    try { await $.fs.write(path, text) } catch (err) { await log($, `template write failed ${path} ${String(err)}`) }
  }
}

// The viewer server's address: the Tailscale host resolved to this machine's IPv4, or localhost
// when Tailscale is missing, logged out or has no address, so the link still opens on this machine.
async function serveAddress($: EngineInterface): Promise<{ host: string; port: string } | undefined> {
  const addr = cfg.viewer ? parseAddress(cfg.viewer) : undefined
  if (!addr || addr.host !== 'tailscale') return addr
  const local = { host: '127.0.0.1', port: addr.port }
  try {
    const { exitCode, stdout } = await $.process.run(['tailscale', 'ip', '-4'])
    const ip = stdout.trim().split('\n')[0]?.trim()
    return exitCode === 0 && ip ? { host: ip, port: addr.port } : local
  } catch {
    return local
  }
}

let lastServeTry = 0
// Writes `text` to `path` unless it is already there, so a running server's file is left alone.
async function writeIfChanged($: EngineInterface, path: string, text: string) {
  if (await $.fs.read(path).catch(() => undefined) !== text) await $.fs.write(path, text)
}

// Starts the server detached through LAUNCH_JS, so the pages stay served after this session
// exits: a brief's link is opened later, often from a phone, long after the handoff. When a
// server already holds the port, the new child exits at once, so a launch is safe to repeat.
// Its output goes to the mod's log. Both scripts run from files: a script passed as an argument
// could meet cmd on Windows, where `node` can be a .cmd shim. Answers whether the launch ran;
// when `node` is missing it did not, and the link falls back to the local file.
async function launchServer($: EngineInterface, pagesDir: string, addr: { host: string; port: string }): Promise<boolean> {
  try {
    const dir = `${await homeDir($)}/${BRIEF_DIR}`
    await writeIfChanged($, `${dir}/server.js`, SERVER_JS)
    await writeIfChanged($, `${dir}/launch.js`, LAUNCH_JS)
    const { exitCode, stderr } = await $.process.run(['node', `${dir}/launch.js`, `${dir}/server.js`, pagesDir, addr.host, addr.port, `${dir}/auto-handoff.log`])
    if (exitCode === 0) return true
    await log($, `viewer server failed exit=${exitCode} ${stderr.trim().slice(0, 300)}`)
  } catch (err) {
    await log($, `viewer server failed ${String(err)}`)
  }
  return false
}

// Brings the server back if it died (a reboot, a crash). Called on startup and after each turn,
// at most once in five minutes. Sessions with the kill switches set serve too: the switches stop
// handoffs, and serving old briefs is not one.
async function startup($: EngineInterface) {
  startedUp = true
  await writeMissingTemplates($)
  await keepServing($)
}

async function keepServing($: EngineInterface) {
  if (Date.now() - lastServeTry < 300_000) return
  lastServeTry = Date.now()
  const addr = await serveAddress($)
  const home = await homeDir($)
  if (addr && home) await launchServer($, `${home}/${BRIEF_DIR}/pages`, addr)
}

/** Writes the page of every brief in sessionId's chain, so each page lists the whole chain. */
async function writeChainPages($: EngineInterface, briefDir: string, pagesDir: string, sessionId: string): Promise<void> {
  const own = await $.fs.read(`${briefDir}/${sessionId}.md`)
  if (typeof own !== 'string') return
  const all: Entry[] = []
  for (const f of await $.fs.list(briefDir)) {
    if (f.kind !== 'file' || !f.name.endsWith('.md')) continue
    const id = f.name.slice(0, -3)
    try {
      const text = await $.fs.read(`${briefDir}/${f.name}`)
      if (typeof text !== 'string') continue
      const { header, body } = parseBrief(text)
      all.push({ id, header, body })
    } catch {}
  }
  const chain = chainOf(all, sessionId)
  for (const e of chain) await $.fs.write(`${pagesDir}/${e.id}.html`, renderPage(e, chain))
}

// Writes the pages for sessionId's chain and makes sure the server is up. Returns the page's
// link, or '' when the pages could not be written. Never throws: the viewer is not the handoff.
async function viewer($: EngineInterface, briefDir: string, pagesDir: string, sessionId: string): Promise<string> {
  try {
    // $.fs.write creates pagesDir, so no `mkdir`: a subprocess Windows can't run.
    await writeChainPages($, briefDir, pagesDir, sessionId)
    const addr = await serveAddress($)
    const served = addr && await launchServer($, pagesDir, addr)
    return viewerLink(served ? addr : undefined, pagesDir, sessionId)
  } catch (err) {
    await log($, `viewer error session=${sessionId} ${String(err)}`)
    return ''
  }
}

async function storedLineage($: EngineInterface, sessionId: string): Promise<Lineage | undefined> {
  try {
    const v = await $.store.get(`lineage:${sessionId}`) as Partial<Lineage> | undefined
    return typeof v?.from === 'string' && typeof v.chain === 'string' ? { from: v.from, chain: v.chain, depth: typeof v.depth === 'number' ? v.depth : undefined } : undefined
  } catch {
    return undefined
  }
}

// cold: the pre-expiry brief. Same brief, written for a chat that may go cold; no /clear, no seed.
async function handoff($: EngineInterface, sessionId: string, tokens: number, threshold: number, mode: Mode = 'clear', noFork = false) {
  try {
    // A chat that stays as it is may be picked up much later: the brief must stand alone.
    const note = mode === 'clear' ? '' : COLD_NOTE
    const own = sessionId === seededSession && lineage ? lineage : await storedLineage($, sessionId)
    const messages = await $.session.messages()
    const facts = extractFacts(messages, cfg.ignoreFiles)
    const { base, source } = await configured($)
    facts.handoffTokens = tokens
    facts.threshold = threshold
    facts.thresholdSource = threshold > base ? `${source} (${k(base)}), raised to leave ${k(MIN_HEADROOM)} above the starting size` : source
    if (sessionId === seededSession && floor !== undefined) facts.seededSessionStartSize = floor
    facts.unattendedCount = unattended
    // A session with no lineage starts its chain. One seeded before depth existed stays unknown.
    const depth = own ? own.depth : 1
    if (depth !== undefined) facts.depth = depth
    const briefTemplate = await template($, 'briefTemplate')
    // Order: Haiku 5.5 on the abbreviated transcript (about $0.02). Then a fork of this session, which
    // reads the full transcript from the prompt cache (about $0.14 while warm). Then a Sonnet call on
    // the abbreviated transcript. Last resort: the facts alone.
    type Reply = { isAnswered: boolean; text?: string; reason?: string }
    const usable = (r: Reply) => r.isAnswered && !!r.text?.trim() && isValidBrief(r.text, briefTemplate)
    // First of all: a small, cheap model on the abbreviated transcript.
    let result: Reply = { isAnswered: false, reason: 'first-writer-not-run' }
    let writer = FIRST_WRITER_MODEL
    try {
      result = await $.model.complete({
        model: FIRST_WRITER_MODEL,
        system: 'You summarize coding sessions into precise handoff briefs.',
        prompt: briefPrompt(messages, facts, briefTemplate, note),
        maxTokens: 12_000,
        timeoutMs: 150_000,
      })
    } catch (err) {
      result = { isAnswered: false, reason: `first-writer-threw ${String(err)}` }
    }
    // noFork: a fork re-reads the whole chat, which costs a full cache write when the chat is cold.
    if (!usable(result) && !noFork) {
      await log($, `${FIRST_WRITER_MODEL} brief unusable session=${sessionId} reason=${result.reason ?? (result.isAnswered ? 'no-sections' : 'unknown')}; trying fork`)
      writer = 'fork'
      try {
        result = await $.model.fork({ prompt: forkBriefPrompt(facts, briefTemplate, note) })
      } catch (err) {
        result = { isAnswered: false, reason: `fork-threw ${String(err)}` }
      }
    }
    if (!usable(result)) {
      await log($, `fork brief unusable session=${sessionId} reason=${result.reason ?? (result.isAnswered ? 'no-sections' : 'unknown')}; trying ${BRIEF_MODEL}`)
      writer = BRIEF_MODEL
      result = await $.model.complete({
        model: BRIEF_MODEL,
        system: 'You summarize coding sessions into precise handoff briefs.',
        prompt: briefPrompt(messages, facts, briefTemplate, note),
        maxTokens: 12_000,
        timeoutMs: 90_000,
      })
    }
    // A failed, empty or sectionless reply falls back to the facts.
    const text = result.isAnswered ? (result.text ?? '') : ''
    const problem = !result.isAnswered ? (result.reason ?? 'unknown') : !text.trim() ? 'empty' : !isValidBrief(text, briefTemplate) ? 'no-sections' : undefined
    await log($, `brief writer=${writer} session=${sessionId} ${problem ? `unusable reason=${problem}` : `ok chars=${text.length}`}`)
    if (problem) await log($, `brief unusable session=${sessionId} reason=${problem}; using facts-only brief`)
    const checked = markUnverifiedFigures(text, facts)
    if (!problem && checked.flagged.length) await log($, `brief figures not in Handoff Numbers session=${sessionId}: ${checked.flagged.join(', ')}`)
    const home = await homeDir($)
    const cwd = await $.session.cwd()
    const brief = assembleBrief({
      sessionId,
      // Claude Code keeps transcripts under the cwd with every non-alphanumeric character as '-'.
      transcript: `~/.claude/projects/${cwd.replace(/[^a-zA-Z0-9]/g, '-')}/${sessionId}.jsonl`,
      instructions: await template($, 'instructionsTemplate') || LAST_RESORT_INSTRUCTIONS,
    }, facts, problem ? undefined : checked.text)
    const briefDir = `${home}/${BRIEF_DIR}`
    const briefPath = `${briefDir}/${sessionId}.md`
    const pagesDir = `${briefDir}/pages`
    const chain = own?.chain ?? sessionId
    const header = { from: own?.from, chain, depth: depth !== undefined ? String(depth) : undefined, tokens: String(tokens), at: new Date().toISOString(), cwd }
    await $.fs.write(briefPath, withHeader(header, redactSecrets(brief)))
    const dropped = missingAnchors(facts.anchors ?? [], text, ...(facts.userLedger ?? []), facts.lastAssistantMessage ?? '')
    if (dropped.length) await log($, `brief writer left out ${dropped.length} anchors session=${sessionId}: ${dropped.slice(0, 10).join(', ')}`)
    await writeNotes($, cfg.notesFile, problem ? undefined : text, sessionId)
    if (mode !== 'clear') {
      // Pointer for the cold-cache guard hook (~/.claude/hooks/cold-cache-guard.js).
      await $.fs.write(`${briefDir}/ready-${sessionId}.txt`, briefPath)
      if (cfg.moveOnNextMessage) {
        const wait: Wait = { briefPath, tokens, chain, problem, count: messages.length, at: Date.now() }
        await $.store.set(`wait:${sessionId}`, wait)
      }
    }
    if (mode === 'cold') {
      await log($, `pre-expiry brief written ${briefPath} (${brief.length} chars) session=${sessionId}; chat left as it is`)
      $.ui.toast(`pre-expiry brief ready: ${briefPath}`)
      return
    }
    const link = await viewer($, briefDir, pagesDir, sessionId)
    if (mode === 'wait') {
      await $.store.set(`fired:${sessionId}`, 'waiting')
      await log($, `brief written ${briefPath} (${brief.length} chars) session=${sessionId}; waiting for the user's next message`)
      // A move that had no brief writes one through here; its own panel is already up.
      if (!moving) showPanel($, { header: { mark: 'done', text: `brief ready · ${k(tokens)}` }, steps: [...(problem ? [briefStep(problem)] : []), { mark: 'done', text: 'this chat moves to a fresh one when you send your next message' }], link: link || undefined, sticky: true },
        `brief ready at ${k(tokens)}: this chat moves to a fresh one when you send your next message`)
      return
    }
    pending = { oldSession: sessionId, briefPath, tokens, chain, link, problem, tail: redactSecrets(seedTail(facts)) }
    steps($, [briefStep(problem), { mark: 'spin', text: 'clearing' }])
    await $.store.set(`fired:${sessionId}`, problem ? `clearing-facts-only:${problem}` : 'clearing')
    await log($, `brief written ${briefPath} (${brief.length} chars); queueing /clear`)
    $.command.run({ command: 'clear' }).then(async () => {
      await log($, `clear finished pending=${pending ? 'yes' : 'no'}`)
      // Grace period: the host binds the new session id before the seed goes in.
      $.clock.after(3_000, () => { seedFresh($).catch(async (err: unknown) => { await log($, `seed fallback error ${String(err)}`) }) })
    }).catch(async (err: unknown) => {
      pending = undefined
      // A rejected /clear is final: this session carries on as it is. The marker says so, because a
      // bare 'clearing' with nothing pending now means the clear never finished (see tryHandoff).
      await $.store.set(`fired:${sessionId}`, 'clear-rejected').catch(() => {})
      failed($, '/clear was rejected', `this session keeps going; the brief is at ${briefPath}`)
      await log($, `clear rejected ${String(err)}`)
    })
  } catch (err) {
    pending = undefined
    // fired stays 'briefing', which tryHandoff treats as an orphan: the next turn tries again.
    failed($, 'no brief written', 'this session keeps going and tries again after the next turn')
    await log($, `handoff error session=${sessionId} ${String(err)}; no clear`)
  }
}

const MAX_CLEAR_RETRIES = 2
const isStaleClearing = (fired: unknown) => typeof fired === 'string' && fired.startsWith('clearing') && !pending && !inFlight
const clearRetries = async ($: EngineInterface, sessionId: string) => Number(await $.store.get(`retries:${sessionId}`)) || 0

// Shared by turn.complete and turn.step: the fired, kill-switch and loop-guard checks, then
// the handoff itself. Returns true when a handoff started.
// wait: the soft line with moveOnNextMessage on. The brief is written and the chat stays until the user types.
async function tryHandoff($: EngineInterface, sessionId: string, tokens: number, threshold: number, via: string, wait = false): Promise<boolean> {
  const fired = await $.store.get(`fired:${sessionId}`)
  // What a go-ahead does first. It waits for the kill-switch and loop-guard checks: a paused session
  // crosses the hard line on every step, and must not spend a /clear retry or drop its waiting brief
  // each time (seen live 2026-12-12: the user's next message was then not moved).
  let first: (() => Promise<void>) | undefined
  // Every caller checks inFlight first, so a 'briefing' marker seen here is an orphan: the
  // module reloaded mid-handoff and the brief never landed. Retry instead of going quiet.
  if (fired === 'briefing') first = () => log($, `stale briefing marker session=${sessionId} (mod reloaded mid-handoff); retrying`)
  else if (isStaleClearing(fired)) {
    // Every caller checks pending first, so 'clearing' with nothing pending is an orphan: the app quit,
    // the PC rebooted or the mod reloaded between the brief and the end of /clear. Before 2026-11-19
    // such a session never handed off again and grew into the engine's own compaction.
    const tries = await clearRetries($, sessionId)
    if (tries >= MAX_CLEAR_RETRIES) return false
    first = async () => {
      await $.store.set(`retries:${sessionId}`, tries + 1)
      await log($, `stale clearing marker session=${sessionId} (/clear never finished: restart or reload); retry ${tries + 1} of ${MAX_CLEAR_RETRIES}`)
    }
  }
  else if (fired === 'waiting') {
    // The brief is written and the chat waits for the user. Only the hard line goes on from here.
    if (wait) return false
    first = async () => {
      await $.store.delete(`wait:${sessionId}`).catch(() => {})
      await log($, `waiting session=${sessionId} crossed the hard line; handing off now`)
    }
  }
  else if (fired) return false

  const pane = await paneVar($)
  if (pane) {
    await $.store.set(`fired:${sessionId}`, 'skipped-pane')
    await log($, `skip session=${sessionId} tokens=${tokens} reason=${pane} set`)
    return false
  }

  // Not marked fired: once the user types, the next turn can hand off.
  // The loop guard counts handoffs that clear with no user message. A waiting brief clears nothing
  // until the user types, so it cannot chain.
  if (!wait && isPaused()) {
    if (pausedSession !== sessionId) {
      pausedSession = sessionId
      await log($, `loop guard session=${sessionId}: ${unattended} handoffs with no user prompt; paused until one`)
      showPanel($, { header: { mark: 'warn', text: `auto-handoff paused after ${unattended} handoffs in a row` }, steps: [{ mark: 'warn', text: 'send a message to resume' }], sticky: true },
        `paused after ${unattended} handoffs in a row: send a message to resume`)
    }
    return false
  }
  await first?.()
  if (!wait) unattended++

  inFlight = wait ? 'quiet' : 'brief'
  gated = undefined
  await $.store.set(`fired:${sessionId}`, 'briefing')
  await log($, `threshold session=${sessionId} tokens=${tokens} threshold=${threshold} via=${via}${wait ? ' (the chat waits for the next message)' : ''}`)
  showPanel($, { header: { mark: 'spin', text: `auto-handoff · ${k(tokens)} / ${k(threshold)}` }, steps: [{ mark: 'spin', text: 'writing brief' }] },
    wait ? `context ${k(tokens)} is past ${k(threshold)}: writing the brief` : `context ${k(tokens)} is past ${k(threshold)}: handing off`)
  // Not awaited: the brief can take a while and /clear only runs once the session is idle.
  const run = handoff($, sessionId, tokens, threshold, wait ? 'wait' : 'clear').finally(() => { inFlight = false; waitBrief = undefined })
  if (wait) waitBrief = run
  return true
}

// Pre-expiry brief. One timer, reset by any activity. When it fires on an idle chat, write one brief
// (no /clear) while the cache is still warm. coldBriefed blocks a second one until the user types.
let idleTimer: Timer | undefined
let coldBriefed = false
function cancelIdle() { idleTimer?.cancel(); idleTimer = undefined }
function armIdle($: EngineInterface, sessionId: string, tokens: number) {
  cancelIdle()
  if (coldBriefed || tokens < PRE_EXPIRY_MIN_TOKENS) return
  idleTimer = $.clock.after(PRE_EXPIRY_AFTER_MS, () => {
    idleTimer = undefined
    preExpiry($, sessionId).catch(async (err: unknown) => { await log($, `pre-expiry error ${String(err)}`) })
  })
}
async function preExpiry($: EngineInterface, sessionId: string) {
  if (coldBriefed || inFlight || pending || await paneVar($)) return
  if (await $.session.id() !== sessionId) return
  const tokens = (await $.session.usage()).context.tokens
  if (tokens === undefined || tokens < PRE_EXPIRY_MIN_TOKENS) return
  coldBriefed = true
  inFlight = 'quiet'
  await log($, `pre-expiry session=${sessionId} tokens=${tokens}: idle ${Math.round(PRE_EXPIRY_AFTER_MS / 60000)} min, writing cold-safe brief`)
  try { await handoff($, sessionId, tokens, 0, 'cold') } finally { inFlight = false }
}

// Kill switches. AUTO_HANDOFF_DISABLE turns the mod off for one session. DISABLE_AUTO_COMPACT
// means something else owns the context limit (a wrapper that pipes the session, where /clear
// would break the pipe), so the mod stays out of its way too.
async function paneVar($: EngineInterface): Promise<string | undefined> {
  // Literal names: the host lists the variables a module reads.
  if (await $.env.get('AUTO_HANDOFF_DISABLE')) return 'AUTO_HANDOFF_DISABLE'
  if (await $.env.get('DISABLE_AUTO_COMPACT')) return 'DISABLE_AUTO_COMPACT'
  return undefined
}

// The loop guard: maxConsecutiveHandoffs handoffs ran with no typed prompt, so none runs until one.
const isPaused = () => unattended >= cfg.maxUnattended

// Whether tryHandoff would go ahead for this session: 'go'; 'paused', where it would but the loop
// guard holds it until the user types; or 'no'. The tool gate refuses calls past the hard line on
// 'go' and on 'paused', so a session the mod will not hand off (kill switch, already fired) is never
// blocked, and a paused one still cannot grow past the hard line (seen live 2026-12-12: 256k).
async function handOffState($: EngineInterface, sessionId: string): Promise<'go' | 'paused' | 'no'> {
  if (await paneVar($)) return 'no'
  const fired = await $.store.get(`fired:${sessionId}`)
  const open = isStaleClearing(fired) ? await clearRetries($, sessionId) < MAX_CLEAR_RETRIES : !fired || fired === 'briefing' || fired === 'waiting'
  return !open ? 'no' : isPaused() ? 'paused' : 'go'
}

// The paused refusal. The model ends its turn with the line below, on a line of its own: the
// Homebot Stop hook (~/.claude/scripts/homebot-notify.py) pings the phone on a line that starts
// with "HANDOFF READY:" and does not read like "none" or "no".
const pausedDeny = (projected: number, threshold: number) => {
  const n = `${unattended} handoff${unattended === 1 ? '' : 's'} in a row`
  return `${HANDOFF_TAG} Not run: the context is past the hard line (${k(projected)} ≥ ${k(threshold)}) and auto-handoff is paused: ${n} ran with no message from the user, so no handoff comes until the user replies. Make no more tool calls. End this turn now with a short status, and make this its last line, on a line of its own:\nHANDOFF READY: auto-handoff paused at ${k(projected)} after ${n}; reply in this chat to go on.`
}

// The panel above the prompt. A module variable rather than $.state: $.state does not survive
// /clear, and the panel carries the handoff across it.
const FRAME_MS = 100 // the host redraws the band ten times a second at most
const DONE_MS = 10_000
let shown: Panel | undefined
let frame = 0
let spin: Timer | undefined
let collapse: Timer | undefined

// The band above the prompt is drawn on the terminal and desktop only. On the mobile app or in
// VS Code nothing shows it, so the moments that matter go out as a toast there too: the
// threshold tripping, the result, and anything that stays up until dismissed. Never per step.
const BAND_SURFACES = new Set(['terminal', 'desktop'])
async function toastOffBand($: EngineInterface, text: string) {
  try {
    if ((await $.session.surfaces()).some((s) => !BAND_SURFACES.has(s))) $.ui.toast(text, { timeoutMs: 30_000 })
  } catch (err) {
    await log($, `surfaces error ${String(err)}`)
  }
}

function showPanel($: EngineInterface, p: Panel, toast?: string) {
  if (toast) void toastOffBand($, toast)
  shown = p
  collapse?.cancel()
  collapse = undefined
  if (isSpinning(p)) {
    spin ??= $.clock.every(FRAME_MS, () => {
      frame++
      $.ui.invalidate('ui.render')
    })
  } else {
    spin?.cancel()
    spin = undefined
    if (!p.sticky) collapse = $.clock.after(DONE_MS, () => hidePanel($))
  }
  $.ui.invalidate('ui.render')
}

function hidePanel($: EngineInterface) {
  shown = undefined
  spin?.cancel()
  collapse?.cancel()
  spin = collapse = undefined
  $.ui.invalidate('ui.render')
}

// The steps under the panel's current header; a panel lost to a reload gets a plain one.
function steps($: EngineInterface, lines: Line[]) {
  showPanel($, { header: shown?.header ?? { mark: 'spin', text: 'auto-handoff' }, steps: lines })
}

// Adds a step to the panel on screen, or opens one under `header` when nothing is showing.
function addStep($: EngineInterface, step: Line, header: Line, sticky = false) {
  const p = shown ?? { header, steps: [] }
  showPanel($, { ...p, steps: [...p.steps, step], sticky: p.sticky || sticky }, step.mark === 'spin' || step.mark === 'done' ? undefined : step.text)
}

// A facts-only brief is the one quiet failure: the handoff works, but the brief is thin.
const briefStep = (problem?: string): Line => problem
  ? { mark: 'warn', text: `brief is facts only: the summary failed (${problem})` }
  : { mark: 'done', text: 'brief written' }

function failed($: EngineInterface, what: string, next: string) {
  showPanel($, { header: { mark: 'fail', text: `handoff failed: ${what}` }, steps: [{ mark: 'fail', text: next }, { mark: 'fail', text: `log: ${LOG}` }], sticky: true },
    `handoff failed: ${what}. ${next}`)
}

// The fresh session's first measurement: the panel's last step, which says the handoff worked.
// It stays until dismissed, so the brief link is not lost.
function showHandedOff($: EngineInterface, fresh: number) {
  if (!handedFrom) return
  const { tokens, link, problem } = handedFrom
  showPanel($, { header: { mark: 'done', text: `handed off · ${k(tokens)} → ${k(fresh)}` }, steps: problem ? [briefStep(problem)] : [], link: link || undefined, sticky: true },
    `↪ handed off · ${k(tokens)} → ${k(fresh)}${problem ? ' · the brief is facts only' : ''}`)
  handedFrom = undefined
}

// The configured threshold and where it came from. The env var wins so a test run needs no
// /config change; it also outlives the test in that shell, which is why the headroom warning names it.
async function configured($: EngineInterface): Promise<{ base: number; source: string }> {
  const env = Number(await $.env.get('AUTO_HANDOFF_TOKENS'))
  return env > 0 ? { base: env, source: 'AUTO_HANDOFF_TOKENS' } : { base: cfg.threshold, source: 'threshold in /config' }
}

// A seeded session hands off no sooner than MIN_HEADROOM past its floor, whatever the threshold says.
async function thresholdFor($: EngineInterface, sessionId: string): Promise<number> {
  const { base } = await configured($)
  return sessionId === seededSession ? Math.max(base, (floor ?? 0) + MIN_HEADROOM) : base
}

// The hard line, HARD_MARGIN above the soft one. Only here are tool calls refused and a turn cut.
async function hardFor($: EngineInterface, sessionId: string): Promise<number> {
  return (await thresholdFor($, sessionId)) + HARD_MARGIN
}

// Once per seeded session, as its floor lands: when the configured threshold leaves less than
// MIN_HEADROOM above the floor, say so, with the number, the source, and where the line moved to.
// Without this the 2026-10-04 chain looked like a guard bug; nobody had run `env | grep AUTO_HANDOFF`.
let warnedSession: string | undefined
async function warnTightThreshold($: EngineInterface, sessionId: string) {
  if (floor === undefined || warnedSession === sessionId) return
  warnedSession = sessionId
  const { base, source } = await configured($)
  const headroom = base - floor
  if (headroom >= MIN_HEADROOM) return
  await log($, `tight threshold session=${sessionId} threshold=${base} source=${source} floor=${floor} headroom=${headroom} effective=${floor + MIN_HEADROOM}`)
  const left = headroom > 0 ? `leaves ${k(headroom)}` : 'is below'
  addStep($, { mark: 'warn', text: `threshold ${k(base)} (${source}) ${left} this session's ${k(floor)} start: handing off at ${k(floor + MIN_HEADROOM)} instead` }, { mark: 'warn', text: 'auto-handoff' }, true)
}


export const register: Register = (on, options) => {
  cfg = parseConfig(options)
  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    try {
      if (!e.agentId) await keepServing($)
      if (e.agentId || inFlight || pending) return r // subagent turns fire turn.complete too
      const tokens = (await $.session.usage()).context.tokens
      if (tokens === undefined) return r
      const sessionId = await $.session.id()
      if (eventTurn === sessionId) {
        eventTurn = undefined
        if (await moveAtTurnEnd($, sessionId)) return r
      }
      if (sessionId === seededSession && floor === undefined) {
        // Fallback only: turn.step sets the floor from the seed turn's first response. Reached
        // when that response carried no usage.
        floor = tokens
        await log($, `floor set at turn end session=${sessionId} tokens=${tokens} (first response carried no usage)`)
        showHandedOff($, tokens)
        await warnTightThreshold($, sessionId)
        return r
      }
      const threshold = await thresholdFor($, sessionId)
      if (tokens < threshold && gated !== sessionId) {
        armIdle($, sessionId, tokens)
        // When the chat was last busy, kept across a restart: a cold return with no idle brief
        // (the PC slept through the timer) is known by it.
        if (cfg.moveOnNextMessage && tokens >= PRE_EXPIRY_MIN_TOKENS) await $.store.set(`seen:${sessionId}`, Date.now())
        return r
      }
      cancelIdle()
      // A refused tool call promised the model a handoff, so a gated turn clears at once.
      await tryHandoff($, sessionId, tokens, threshold, gated === sessionId ? 'turn.complete gated' : 'turn.complete', cfg.moveOnNextMessage && gated !== sessionId)
    } catch (err) {
      await log($, `turn.complete error ${String(err)}`)
    }
    return r
  })

  // Tool output lands in the next request; count it before that request is sent. Past the
  // threshold, refuse the call instead: one step of parallel reads took a session from 67k to
  // 437k with no request in between for turn.step to stop. A refused call never runs; the
  // next request trips turn.step and the handoff goes through the normal path.
  on('tool.call', async ($, e, next) => {
    if (!e.agentId) {
      try {
        const sessionId = await $.session.id()
        const tokens = (await $.session.usage()).context.tokens
        const projected = (tokens ?? 0) + unmeasured
        const threshold = await hardFor($, sessionId)
        const crossed = tokens !== undefined && projected >= threshold
        const state = crossed && !busy() ? await handOffState($, sessionId) : 'no'
        if (state === 'paused') {
          // No handoff comes, and none is promised: not gated. The model ends the turn instead.
          await log($, `tool refused session=${sessionId} tool=${e.tool} projected=${projected} threshold=${threshold} (paused by the loop guard)`)
          return { deny: pausedDeny(projected, threshold) }
        }
        if (busy() || state === 'go') {
          if (!busy()) gated = sessionId
          await log($, `tool refused session=${sessionId} tool=${e.tool} projected=${projected} threshold=${threshold}`)
          return { deny: crossed
            ? `${HANDOFF_TAG} Not run: the context is past the handoff threshold (${k(projected)} ≥ ${k(threshold)}). This session is handing off to a fresh one, which will redo this call. Make no more tool calls.`
            : `${HANDOFF_TAG} Not run: a handoff is already under way (context ${k(projected)}, line ${k(threshold)} not crossed). The fresh session will redo this call. Make no more tool calls.` }
        }
      } catch (err) {
        await log($, `tool.call gate error ${String(err)}`)
      }
    }
    const r = await next(e)
    if (!e.agentId && typeof r.text === 'string') unmeasured += Math.ceil(r.text.length / CHARS_PER_TOKEN)
    return r
  })

  // Before each main-loop request: if the last measured size plus what has landed since
  // crosses the threshold, end the turn here and hand off instead of sending a request
  // that may overflow the window.
  on('turn.step', async function* ($, e, next) {
    if (!e.agentId && !inFlight && !pending && e.index > 0) {
      try {
        const tokens = (await $.session.usage()).context.tokens
        const sessionId = await $.session.id()
        const isSeedTurn = sessionId === seededSession && floor === undefined
        if (tokens !== undefined && !isSeedTurn) {
          const projected = tokens + unmeasured
          const threshold = await hardFor($, sessionId)
          const isGated = gated === sessionId
          if ((projected >= threshold || isGated) && await tryHandoff($, sessionId, projected, threshold, `turn.step measured=${tokens}${isGated ? ' gated' : ''}`)) {
            unmeasured = 0
            // A gated session can measure under the threshold here; "would carry" a number below it reads as a bug.
            const why = projected >= threshold
              ? `The next request would carry about ${Math.round(projected / 1000)}k tokens (threshold ${Math.round(threshold / 1000)}k).`
              : `A tool call was refused at the handoff threshold (${Math.round(threshold / 1000)}k).`
            yield { kind: 'text', index: 0, text: `${HANDOFF_TAG} ${why} Stopping this turn to hand off to a fresh session.` }
            yield { kind: 'stop', stopReason: 'end_turn', usage: null }
            return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
          }
        }
      } catch (err) {
        await log($, `turn.step error ${String(err)}`)
      }
    }
    const before = unmeasured
    const seeding = !e.agentId && seededSession !== undefined && floor === undefined
    const r = yield* next(e)
    // The response measured everything up to its request; its own output is new, and so is
    // any tool output that landed while it streamed (core runs tools before the stream ends).
    if (!e.agentId && r.usage) unmeasured = unmeasured - before + r.usage.output_tokens
    // The seed turn's first request is the fresh session's true starting size. Measuring at
    // the end of that turn instead let a busy first turn (47k to 129k of reads) set
    // the floor at 129k, with the pre-request check off the whole way.
    if (seeding && r.usage) {
      floor = r.usage.input_tokens + r.usage.cache_read_input_tokens + r.usage.cache_creation_input_tokens
      await log($, `floor session=${seededSession} tokens=${floor} (seed turn's first request)`)
      showHandedOff($, floor)
      await warnTightThreshold($, seededSession!)
    }
    return r
  })

  // The engine's own auto-compact runs ahead of the turn.step check (live tests 2026-10-03:
  // two compactions, no turn.step line). Catch it here and hand off in its place.
  on('session.compact', async ($, e, next) => {
    if (e.trigger !== 'auto' || e.agentId) return next(e)
    if (inFlight || pending) return { skip: 'auto-handoff in progress' }
    try {
      const sessionId = await $.session.id()
      const tokens = ((await $.session.usage()).context.tokens ?? 0) + unmeasured
      const threshold = await thresholdFor($, sessionId)
      await log($, `auto-compact session=${sessionId} projected=${tokens}`)
      if (await tryHandoff($, sessionId, tokens, threshold, 'session.compact')) {
        unmeasured = 0
        return { skip: 'auto-handoff: handing off to a fresh session instead of compacting' }
      }
    } catch (err) {
      await log($, `session.compact error ${String(err)}`)
    }
    return next(e)
  })

  // The seed row in the transcript: the brief path and the viewer URL drawn as links, so a
  // click opens them. The stored message stays as submitted; only the drawing changes. A
  // Markdown element linkifies http:, https: and file: (the Link element refuses the
  // Tailscale IP), and the panel draws its brief link the same way.
  // Yields the band to a survey, and passes when there is nothing to show.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (!shown || e.props.hasSurvey) return next(e)
    return panelTree($.ui.resolve(e), shown, frame, () => hidePanel($))
  })

  on('ui.render', { component: 'UserMessage', props: { origin: { kind: 'plugin' } } }, async ($, e, next) => {
    const origin = e.props.origin
    if (origin.kind !== 'plugin' || origin.name !== $.plugin.name || !e.props.text.startsWith(SEED_PREFIX)) return next(e)
    const { Markdown } = $.ui.resolve(e)
    return <Markdown text={linkify(e.props.text)} />
  })

  on('prompt.submit', async ($, e, next) => {
    cancelIdle()
    if (!startedUp) {
      await startup($)
      await log($, 'startup chores ran on the first prompt: no SessionStart reached this mod')
    }
    // AUTO_HANDOFF_TEST_SDK_USER: a headless test run (claude -p) has no composer, so its prompts stand in for typed ones.
    const isTyped = e.origin && (USER_ORIGINS.has(e.origin.kind) || (e.origin.kind === 'sdk' && !!await $.env.get('AUTO_HANDOFF_TEST_SDK_USER')))
    if (isTyped) {
      unattended = 0
      coldBriefed = false
      if (pausedSession) hidePanel($) // the pause panel's "send a message to resume" is done
      pausedSession = undefined
      if (cfg.moveOnNextMessage) {
        // Only a message the user typed moves a chat: a task notification or a wake-up never does.
        const held = await holdForMove($, e).catch(async (err: unknown) => { await log($, `hold error ${String(err)}; message let through`); return undefined })
        if (held) return { drop: held }
      }
    } else if (cfg.moveOnNextMessage && !e.command && !(e.origin?.kind === 'plugin' && (e.origin as { name?: string }).name === $.plugin.name)) {
      // An automated event (not the mod's own seed or redelivery). It goes in as usual and lands in the
      // transcript; if a brief waits, the chat moves when this turn ends (moveAtTurnEnd).
      if (!moving && !pending) eventTurn = await $.session.id()
    }
    return next(e)
  })
}

// moveOnNextMessage: the turn an automated event started has ended and the soft-line brief waits.
// Move now, at a clean turn end, rather than at the hard line mid-step. Nothing is carried as the
// user's words: the event is already in the transcript, and "After the Brief" copies it as data.
// It counts toward the loop guard; when paused, the chat stays and the hard line is the backstop.
async function moveAtTurnEnd($: EngineInterface, sessionId: string): Promise<boolean> {
  if (!cfg.moveOnNextMessage || moving || eventMoveFailed === sessionId) return false
  if (await $.store.get(`fired:${sessionId}`) !== 'waiting') return false
  const w = await storedWait($, sessionId)
  if (!w || await paneVar($)) return false
  if (isPaused()) {
    // Logged once per session: each log write rewrites the whole log file.
    if (eventPauseLogged !== sessionId) {
      eventPauseLogged = sessionId
      await log($, `move at turn end skipped session=${sessionId}: loop guard paused after ${unattended} handoffs with no user prompt`)
    }
    return false
  }
  unattended++
  moving = { sessionId, tokens: w.tokens }
  await log($, `move: event turn ended session=${sessionId} brief=${w.briefPath}; moving at the turn end (${unattended} in a row)`)
  showPanel($, { header: { mark: 'spin', text: 'auto-handoff · moving to a fresh chat' }, steps: [{ mark: 'done', text: 'moving at a turn end' }] },
    'moving this chat to a fresh one at a turn end')
  $.clock.after(MOVE_DELAY_MS, () => { move($).catch(async (err: unknown) => { await log($, `move error ${String(err)}`) }) })
  return true
}

async function storedWait($: EngineInterface, sessionId: string): Promise<Wait | undefined> {
  try {
    const v = await $.store.get(`wait:${sessionId}`) as Partial<Wait> | undefined
    if (typeof v?.briefPath !== 'string' || typeof v.chain !== 'string') return undefined
    return { briefPath: v.briefPath, chain: v.chain, tokens: Number(v.tokens) || 0, problem: typeof v.problem === 'string' ? v.problem : undefined, count: typeof v.count === 'number' ? v.count : -1, at: Number(v.at) || 0 }
  } catch {
    return undefined
  }
}

// The user sees these after "Prompt dropped by a hook:".
const HELD = 'auto-handoff: your message is held. This chat moves to a fresh one and your message goes with it.'
const HELD_MORE = 'auto-handoff: added to the message that is already held for the move.'

// moveOnNextMessage: a message the user typed in a chat whose brief is ready (or that went cold with
// no brief). Answers the drop reason when the message is held, undefined when it goes in as usual.
async function holdForMove($: EngineInterface, e: { text: string; command?: unknown; attachments?: readonly unknown[] }): Promise<string | undefined> {
  // A slash command is not a message. An image or a file cannot be carried: a mod's prompt does not expand them.
  if (e.command || e.attachments?.length) return undefined
  if (moving) {
    moving.text = moving.text === undefined ? e.text : `${moving.text}\n\n${e.text}`
    await $.store.set(`held:${moving.sessionId}`, { text: moving.text, at: Date.now() })
    await log($, `move: a second message joins the held one session=${moving.sessionId}`)
    return HELD_MORE
  }
  if (pending || (inFlight && !waitBrief) || await paneVar($)) return undefined
  const sessionId = await $.session.id()
  const w = await storedWait($, sessionId)
  // With a brief ready, the count is only a fallback for move(): the brief's own figure will do.
  const tokens = w?.tokens ?? (await $.session.usage()).context.tokens ?? 0
  if (!w && !waitBrief) {
    // No brief. Move only a cold chat that the mod has not finished with: the brief is written at the move.
    const seen = Number(await $.store.get(`seen:${sessionId}`)) || 0
    if (!seen || Date.now() - seen < COLD_AFTER_MS || tokens < PRE_EXPIRY_MIN_TOKENS) return undefined
    if (await $.store.get(`fired:${sessionId}`)) return undefined
  }
  // A move that a restart cut left its message here; it goes first.
  const earlier = await $.store.get(`held:${sessionId}`) as { text?: unknown } | undefined
  const text = typeof earlier?.text === 'string' && earlier.text ? `${earlier.text}\n\n${e.text}` : e.text
  moving = { sessionId, text, tokens }
  await $.store.set(`held:${sessionId}`, { text, at: Date.now() })
  await log($, `move: message held session=${sessionId} chars=${text.length} ${w ? `brief=${w.briefPath}` : waitBrief ? 'the brief is being written' : 'no brief yet (cold return)'}`)
  showPanel($, { header: { mark: 'spin', text: 'auto-handoff · moving to a fresh chat' }, steps: [{ mark: 'done', text: 'your message is held' }] },
    'your message is held: this chat moves to a fresh one and your message goes with it')
  $.clock.after(MOVE_DELAY_MS, () => { move($).catch(async (err: unknown) => { await log($, `move error ${String(err)}`) }) })
  return HELD
}

// The move itself, from a timer after the drop: finish or write the brief, add what is newer than
// it and the held message, /clear, then the seed. Any failure sends the held message into this chat.
async function move($: EngineInterface): Promise<void> {
  const m = moving
  if (!m) return
  const atTurnEnd = m.text === undefined
  const held: Line = { mark: 'done', text: atTurnEnd ? 'moving at a turn end' : 'your message is held' }
  try {
    if (waitBrief) await waitBrief.catch(() => {})
    inFlight = 'brief'
    let w = await storedWait($, m.sessionId)
    let raw = w && await readText($, w.briefPath)
    if (!w || !raw) {
      steps($, [held, { mark: 'spin', text: 'writing brief' }])
      await handoff($, m.sessionId, m.tokens, 0, 'wait', true)
      w = await storedWait($, m.sessionId)
      raw = w && await readText($, w.briefPath)
      if (!w || !raw) throw new Error('no brief written')
    }
    const messages = await $.session.messages()
    await $.fs.write(w.briefPath, withCarried(raw, m.text, messages, w.count))
    const briefDir = w.briefPath.replace(/\/[^/]+$/, '')
    const link = await viewer($, briefDir, `${briefDir}/pages`, m.sessionId)
    // The tail is read now, not at brief time: the last message may be newer than the brief.
    pending = { oldSession: m.sessionId, briefPath: w.briefPath, tokens: w.tokens, chain: w.chain, link, problem: w.problem, tail: redactSecrets(seedTail(extractFacts(messages, cfg.ignoreFiles))), carried: m.text, ...(atTurnEnd ? { event: { newer: messages.slice(w.count) } } : {}) }
    steps($, [held, briefStep(w.problem), { mark: 'spin', text: 'clearing' }])
    await $.store.set(`fired:${m.sessionId}`, w.problem ? `clearing-facts-only:${w.problem}` : 'clearing')
    await log($, `move: brief updated ${w.briefPath}; queueing /clear`)
    await $.command.run({ command: 'clear' })
    await log($, 'clear finished pending=yes (move)')
    // Grace period: the host binds the new session id before the seed goes in.
    $.clock.after(3_000, () => { seedFresh($).catch(async (err: unknown) => { await log($, `seed fallback error ${String(err)}`) }) })
  } catch (err) {
    pending = undefined
    moving = undefined
    if (atTurnEnd) {
      // A move at a turn end carries no message: the chat keeps going with its brief waiting, and the hard line stays its backstop.
      eventMoveFailed = m.sessionId
      await $.store.set(`fired:${m.sessionId}`, 'waiting').catch(() => {})
      await log($, `move at turn end failed session=${m.sessionId} ${String(err)}; the chat stays, the hard line is the backstop`)
      failed($, 'the chat could not move', 'this chat keeps going; it hands off at the hard line')
      return
    }
    // No move: a headless run cannot /clear, or the brief failed. The message must still arrive.
    await $.store.set(`fired:${m.sessionId}`, 'clear-rejected').catch(() => {})
    await $.store.delete(`wait:${m.sessionId}`).catch(() => {})
    await log($, `move failed session=${m.sessionId} ${String(err)}; sending the held message into this chat`)
    failed($, 'the chat could not move', 'your message goes into this chat as it is')
    await deliverHere($, m.sessionId, m.text)
  } finally {
    inFlight = false
  }
}

// The held message into the chat it was typed in. The mod sends it, so the hold does not catch it again.
async function deliverHere($: EngineInterface, sessionId: string, text: string) {
  try {
    const r = await $.prompt.submit({ text, asUser: true })
    if (r.drop === undefined) { await $.store.delete(`held:${sessionId}`); return }
    await log($, `held message not delivered session=${sessionId}: ${r.drop}`)
  } catch (err) {
    await log($, `held message not delivered session=${sessionId} ${String(err)}`)
  }
  $.ui.toast('auto-handoff: your message was not delivered. Send it again.', { timeoutMs: 60_000 })
}

// Seeds the fresh session from the pending handoff, 3 s after /clear finishes.
async function seedFresh($: EngineInterface): Promise<void> {
  if (!pending) return
  const p = pending
  pending = undefined
  // A message typed between the drop and here joined the held one (holdForMove).
  // A message typed during a move at a turn end makes it a carried move: the brief gets the carried note.
  const carried = moving?.text ?? p.carried
  if (p.event && carried !== undefined) {
    try {
      const raw = await readText($, p.briefPath)
      if (!raw) throw new Error('brief not readable')
      await $.fs.write(p.briefPath, withCarried(raw, carried, p.event.newer, 0))
    } catch (err) {
      await log($, `carried note not added to the brief ${String(err)}`)
    }
  }
  moving = undefined
  try {
    let newSession = await $.session.id()
    // The fallback can run a beat before the host binds the new session: wait for a new id.
    for (let i = 0; i < 20 && newSession === p.oldSession; i++) {
      const st = (globalThis as { setTimeout?: (f: () => void, ms: number) => unknown }).setTimeout
      if (!st) break // no timer in this runtime: take the id as it is
      await new Promise<void>(r => st(r, 250))
      newSession = await $.session.id()
    }
    seededSession = newSession
    floor = undefined
    unmeasured = 0
    await $.store.set(`fired:${p.oldSession}`, `seeded:${newSession}`)
    await log($, `seeding new=${newSession} from=${p.oldSession}`)
    handedFrom = { session: p.oldSession, tokens: p.tokens, link: p.link, problem: p.problem }
    steps($, [briefStep(p.problem), { mark: 'done', text: 'cleared' }, { mark: 'spin', text: 'starting the fresh session' }])
    const own = await storedLineage($, p.oldSession)
    const prior = own ? own.depth : 1
    lineage = { from: p.oldSession, chain: p.chain, depth: prior !== undefined ? prior + 1 : undefined }
    await $.store.set(`lineage:${newSession}`, lineage)
    // The old brief learns where it went, and its chain's pages link forward.
    try {
      const old = parseBrief(await $.fs.read(p.briefPath) as string)
      // viewer: the page link, read by the status line script for the session it handed off to.
      await $.fs.write(p.briefPath, withHeader({ ...old.header, to: newSession, ...(p.link ? { viewer: p.link } : {}) }, old.body))
      const briefDir = p.briefPath.replace(/\/[^/]+$/, '')
      await viewer($, briefDir, `${briefDir}/pages`, p.oldSession)
    } catch (err) {
      await log($, `viewer forward link failed ${String(err)}`)
    }
    // One line on screen; the model reads the brief from disk. A full brief as the
    // seed showed up as a wall of text the person never wrote.
    const from = short(p.oldSession)
    const readBrief = `Read the brief at ${p.briefPath} before doing anything else${p.link ? ` (readable copy: ${p.link})` : ''} and follow its Instructions section. Start your first reply with the opening block that section describes; its first line is "↪ Handoff from session ${from}".`
    const shown = 'shown to the user by code: your last message in the old chat and the files you wrote since their last message. Do not repeat it in your reply.'
    if (carried !== undefined) {
      // The user typed, so no handoff is unattended. The seed's origin is the mod, which the prompt hook does not count.
      unattended = 0
      const text = `${SEED_PREFIX} ${from}. The user sent the message below in the old chat. The mod held it, cleared the chat and carried the message here, word for word. ${readBrief} Then answer the message. The text under the last line is ${shown}${SEED_TAIL_MARK}${CARRIED_OPEN}${carried}${CARRIED_CLOSE}${p.tail ? `${SEED_TAIL_MARK}${p.tail}` : ''}`
      // asUser: the model reads the prompt as the user's turn, not as "a plugin sent a message".
      const sent = await $.prompt.submit({ text, asUser: true }).catch((err: unknown) => ({ drop: String(err) }))
      if (sent.drop === undefined) {
        for (const key of ['held', 'wait', 'seen']) await $.store.delete(`${key}:${p.oldSession}`).catch(() => {})
        return
      }
      handedFrom = undefined
      failed($, 'the seed prompt was rejected', `your message is in the brief; paste the brief path to carry on: ${p.briefPath}`)
      await log($, `carried seed rejected ${sent.drop}`)
      return
    }
    const why = p.event ? 'The previous chat moved here at a turn end, before its context limit; no user message came with the move.' : 'The previous session hit its context limit and was cleared.'
    const text = `${SEED_PREFIX} ${from}. ${why} ${readBrief}${p.tail ? ` The text under the line below is ${shown}${SEED_TAIL_MARK}${p.tail}` : ''}`
    // A hook can drop the seed (a returned drop) or the call can throw: both are a rejection.
    const sent = await $.prompt.submit({ text }).catch((err: unknown) => ({ drop: String(err) }))
    if (sent.drop !== undefined) {
      handedFrom = undefined
      failed($, 'the seed prompt was rejected', `paste the brief path to carry on: ${p.briefPath}`)
      await log($, `seed rejected ${sent.drop}`)
      return
    }
    // A move at a turn end used the waiting brief: its records go only once the seed is in, as on a carried move.
    if (p.event) for (const key of ['wait', 'seen']) await $.store.delete(`${key}:${p.oldSession}`).catch(() => {})
  } catch (err) {
    await log($, `seed error ${String(err)}`)
  }
}
