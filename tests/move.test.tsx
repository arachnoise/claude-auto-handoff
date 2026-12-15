import { describe, expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'
import type { On, SessionMessage } from 'claude-code'
import { CARRIED_CLOSE, CARRIED_NOTE, CARRIED_OPEN, EVENT_NOTE, carriedOf, carryBrief, extractFacts, userText } from '../hooks/brief.ts'
import { parseConfig } from '../hooks/config.ts'
import { LOG_FILE, TURN, USAGE, msg, settle as settleFor, stubCommon, stubFsRead } from './helpers.tsx'

// Step D (2026-11-19): moveOnNextMessage. The brief is written at the soft line and the chat stays;
// the user's next message is held, the chat is cleared, and the message goes into the fresh chat.

type T$ = Parameters<TestBody>[0]

const ON = { options: { moveOnNextMessage: true } }
const DIR = '/home/test/.claude/state/auto-handoff'
const BRIEF = `${DIR}/old-session.md`
const INSTRUCTIONS = '## Instructions\n\nThis turn was triggered by the system, not by a user.\n'
const TEMPLATE = 'Write a handoff brief.\n\n## Next Step\nThe next action.\n'
const CHAT: SessionMessage[] = [msg('user', 'please refactor the parser'), msg('assistant', 'Done. Shall I also delete the old parser file?')]
const typed = (text: string, kind = 'composer', more: Record<string, unknown> = {}) => ({ text, origin: { kind }, ...more }) as never
const waitRecord = (count = 2) => ({ briefPath: BRIEF, tokens: 165_000, chain: 'old-session', count, at: 1 })

type Calls = { cleared: number; beneath: { text: string; origin?: unknown }[]; written: Record<string, string>; completes: number; toasts: string[]; tokens: number; store: Record<string, unknown>; messages: SessionMessage[]; ran: number; release: () => void }
let clock: ReturnType<typeof mock.clock>

// The engine beneath the mod, answered from memory. slowBrief: the writer model waits for calls.release().
function engine(on: On, opts: { tokens: number; store?: Record<string, unknown>; files?: Record<string, string>; rejectClear?: boolean; env?: Record<string, string>; slowBrief?: boolean; blockBeneath?: string; dropSeed?: string }): Calls {
  let release = () => {}
  const gate = opts.slowBrief ? new Promise<void>(r => { release = r }) : Promise.resolve()
  const calls: Calls = { cleared: 0, beneath: [], written: { ...(opts.files ?? {}) }, completes: 0, toasts: [], tokens: opts.tokens, store: { ...(opts.store ?? {}) }, messages: [...CHAT], ran: 0, release }
  let sessionId = 'old-session'
  mock.env(on, { HOME: '/home/test', ...(opts.env ?? {}) })
  clock = mock.clock(on)
  on('store.get', async (_$, e) => ({ value: calls.store[e.key] }))
  on('store.set', async (_$, e) => { calls.store[e.key] = JSON.parse(JSON.stringify(e.value)); return { value: undefined } })
  on('store.delete', async (_$, e) => { delete calls.store[e.key]; return { value: undefined } })
  on('session.surfaces', async () => ({ value: ['terminal'] }))
  stubCommon(on, calls.written, calls.toasts)
  on('session.usage', async () => ({ value: { startedAt: 0, context: { tokens: calls.tokens, window: 400_000 }, rateLimits: [] } }))
  on('session.id', async () => ({ value: sessionId }))
  on('session.messages', async () => ({ value: calls.messages }))
  stubFsRead(on, path => calls.written[path], TEMPLATE, INSTRUCTIONS)
  on('process.run', async () => { throw new Error('ENOENT sh') }) // as on Windows: the log goes through fs.write
  on('model.complete', async () => {
    calls.completes++
    await gate
    return { value: { isAnswered: true, text: '## Next Step\nFinish the parser refactor.', usage: USAGE } }
  })
  on('command.run', async () => {
    if (opts.rejectClear) throw new Error('$.command.run is not available in this mode')
    calls.cleared++
    sessionId = `new-session-${calls.cleared}`
    return {}
  })
  on('prompt.submit', async (_$, e) => {
    calls.beneath.push({ text: e.text, origin: e.origin })
    if (opts.dropSeed && e.text.includes('Handoff from session')) return { drop: opts.dropSeed }
    return opts.blockBeneath ? { drop: opts.blockBeneath } : { text: e.text }
  })
  on('turn.step', async function* (_$, e) {
    yield { kind: 'stop', stopReason: 'tool_use', usage: null }
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'tool_use', usage: null }
  })
  on('tool.call', async () => (calls.ran++, { result: { content: '' }, text: '' }))
  return calls
}

const settle = (check: () => boolean) => settleFor(check, 80)
const logOf = (calls: Calls) => calls.written[LOG_FILE] ?? ''
// The soft line with the option on: the turn ends past the threshold and the brief lands.
async function toWaiting($: T$, calls: Calls) {
  await $.turn.complete(TURN)
  await settle(() => calls.store['fired:old-session'] === 'waiting')
}
// From the drop to the seed: the move's timer, /clear, the 3 s grace, the seed.
async function toSeed(calls: Calls, seeds = 1) {
  await clock.advance(200)
  await settle(() => calls.cleared > 0)
  await clock.advance(3_000)
  await settle(() => calls.beneath.length >= seeds)
}

describe('move on the next message', () => {
  test('the option is off unless it is plainly on', async () => {
    expect(parseConfig({}).moveOnNextMessage).toBe(false)
    expect(parseConfig({ moveOnNextMessage: 'yes' }).moveOnNextMessage).toBe(false)
    expect(parseConfig({ moveOnNextMessage: true }).moveOnNextMessage).toBe(true)
    expect(parseConfig({ moveOnNextMessage: 'on' }).moveOnNextMessage).toBe(true)
  })

  test('off: a waiting record in the store changes nothing, the message goes in', async ($, on) => {
    const calls = engine(on, { tokens: 165_000, store: { 'wait:old-session': waitRecord(), 'fired:old-session': 'waiting' }, files: { [BRIEF]: INSTRUCTIONS } })
    const r = await $.prompt.submit(typed('Go'))
    expect(r.drop).toBeUndefined()
    await clock.advance(5_000)
    await settle(() => false)
    expect(calls.beneath.map(b => b.text)).toEqual(['Go'])
    expect(calls.cleared).toBe(0)
  })

  test('on: at the soft line the brief is written and the chat stays', ON, async ($, on) => {
    const calls = engine(on, { tokens: 165_000 })
    await toWaiting($, calls)
    expect(calls.completes).toBe(1)
    expect(calls.written[BRIEF]).toContain('Finish the parser refactor')
    expect(calls.written[`${DIR}/ready-old-session.txt`]).toBe(BRIEF) // the cold guard's pointer
    expect(calls.store['fired:old-session']).toBe('waiting')
    expect(calls.store['wait:old-session']).toMatchObject({ briefPath: BRIEF, tokens: 165_000, count: 2 })
    expect(logOf(calls)).toContain("waiting for the user's next message")
    await clock.advance(10_000)
    await settle(() => false)
    expect(calls.cleared).toBe(0)
    expect(calls.beneath.length).toBe(0)
    // A later turn (a task notification, a wake-up) writes no second brief.
    await $.turn.complete(TURN)
    await settle(() => false)
    expect(calls.completes).toBe(1)
  })

  test('on: the next typed message is held, the chat is cleared, and the message goes into the fresh chat', ON, async ($, on) => {
    const calls = engine(on, { tokens: 165_000 })
    await toWaiting($, calls)
    const r = await $.prompt.submit(typed('Yes, delete it'))
    expect(r.drop).toContain('your message is held')
    expect(calls.store['held:old-session']).toMatchObject({ text: 'Yes, delete it' }) // on disk before anything moves
    expect(calls.cleared).toBe(0) // /clear cannot run inside the hook: it waits for the timer
    await toSeed(calls)
    expect(calls.cleared).toBe(1)
    // The held message never reached what is beneath (the cold guard); only the carried seed did.
    expect(calls.beneath.length).toBe(1)
    const seed = calls.beneath[0]!
    expect(seed.text.startsWith('[auto-handoff] ↪ Handoff from session old-sess.')).toBe(true)
    expect(seed.text).toContain(`${CARRIED_OPEN}Yes, delete it${CARRIED_CLOSE}`)
    expect(seed.text).toContain('Shall I also delete the old parser file?') // the last message, word for word
    expect(seed.origin).toMatchObject({ kind: 'plugin', asUser: true })
    const brief = calls.written[BRIEF]!
    expect(brief).toContain(CARRIED_NOTE)
    expect(brief).toContain('## Carried Message from the User (verbatim, written by code)')
    expect(brief.trimEnd().endsWith('Yes, delete it')).toBe(true)
    expect(brief).toContain('to: new-session-1')
    expect(calls.store['fired:old-session']).toBe('seeded:new-session-1')
    expect(calls.store['held:old-session']).toBeUndefined()
    expect(calls.store['wait:old-session']).toBeUndefined()
  })

  test('a task notification, a slash command and a message with an image are never held', ON, async ($, on) => {
    const calls = engine(on, { tokens: 165_000 })
    await toWaiting($, calls)
    expect((await $.prompt.submit(typed('task done', 'task-notification'))).drop).toBeUndefined()
    expect((await $.prompt.submit(typed('/status', 'composer', { command: { name: 'status' } }))).drop).toBeUndefined()
    expect((await $.prompt.submit(typed('look at this', 'composer', { attachments: [{ kind: 'image', id: 'a' }] }))).drop).toBeUndefined()
    await clock.advance(5_000)
    await settle(() => false)
    expect(calls.cleared).toBe(0)
    expect(calls.beneath.length).toBe(3)
    expect(calls.store['wait:old-session']).toBeDefined() // the next plain message still moves the chat
  })

  test('work that landed after the brief is added at the move', ON, async ($, on) => {
    const calls = engine(on, { tokens: 165_000 })
    await toWaiting($, calls)
    calls.messages.push(msg('user', '<task-notification>backup finished</task-notification>'), msg('assistant', 'The backup finished: 42 files copied.'))
    await $.prompt.submit(typed('ok, next'))
    await toSeed(calls)
    const brief = calls.written[BRIEF]!
    expect(brief).toContain('## After the Brief (written by code)')
    expect(brief).toContain('These 2 transcript entries are newer than the brief')
    expect(brief).toContain('42 files copied')
    expect(brief.indexOf('## After the Brief')).toBeLessThan(brief.indexOf('## Carried Message from the User'))
    // The seed row shows the newest last message, not the one the brief saw.
    expect(calls.beneath[0]!.text).toContain('42 files copied')
  })

  test('a restart between the drop and the seed loses nothing: the earlier message goes first', ON, async ($, on) => {
    // What a reboot leaves: the brief, the waiting record, the held text and a stale clearing marker. No module state.
    const calls = engine(on, { tokens: 165_000, files: { [BRIEF]: `${INSTRUCTIONS}\n## Next Step\nFinish.` },
      store: { 'wait:old-session': waitRecord(), 'fired:old-session': 'clearing', 'held:old-session': { text: 'first message', at: 1 } } })
    const r = await $.prompt.submit(typed('are you there?'))
    expect(r.drop).toContain('your message is held')
    await toSeed(calls)
    expect(calls.beneath[0]!.text).toContain(`${CARRIED_OPEN}first message\n\nare you there?${CARRIED_CLOSE}`)
    expect(calls.store['held:old-session']).toBeUndefined()
  })

  test('a second message typed during the move joins the first', ON, async ($, on) => {
    const calls = engine(on, { tokens: 165_000 })
    await toWaiting($, calls)
    await $.prompt.submit(typed('one'))
    const r = await $.prompt.submit(typed('two'))
    expect(r.drop).toContain('already held')
    await toSeed(calls)
    expect(calls.beneath.length).toBe(1)
    expect(calls.beneath[0]!.text).toContain(`${CARRIED_OPEN}one\n\ntwo${CARRIED_CLOSE}`)
  })

  test('when /clear is refused the held message goes into the old chat', ON, async ($, on) => {
    const calls = engine(on, { tokens: 165_000, rejectClear: true })
    await toWaiting($, calls)
    await $.prompt.submit(typed('Go'))
    await clock.advance(200)
    await settle(() => calls.beneath.length > 0)
    expect(calls.beneath).toEqual([{ text: 'Go', origin: expect.objectContaining({ kind: 'plugin', asUser: true }) }])
    expect(logOf(calls)).toContain('move failed session=old-session')
    expect(calls.store['fired:old-session']).toBe('clear-rejected')
    expect(calls.store['wait:old-session']).toBeUndefined()
    expect(calls.store['held:old-session']).toBeUndefined()
    // The chat carries on: the next message is not held again.
    expect((await $.prompt.submit(typed('and now?'))).drop).toBeUndefined()
  })

  test('when the fallback is blocked too, the user is told to send the message again', ON, async ($, on) => {
    const calls = engine(on, { tokens: 165_000, rejectClear: true, blockBeneath: 'COLD CACHE' })
    await toWaiting($, calls)
    await $.prompt.submit(typed('Go'))
    await clock.advance(200)
    await settle(() => calls.toasts.some(t => t.includes('was not delivered')))
    expect(calls.toasts.some(t => t.includes('was not delivered'))).toBe(true)
    expect(calls.store['held:old-session']).toMatchObject({ text: 'Go' }) // still on disk
  })

  test('a cold chat with no brief (the PC slept through the timer) gets its brief at the move', ON, async ($, on) => {
    const calls = engine(on, { tokens: 130_000, store: { 'seen:old-session': Date.now() - 2 * 3_600_000 } })
    const r = await $.prompt.submit(typed('back again'))
    expect(r.drop).toContain('your message is held')
    await clock.advance(200)
    await settle(() => calls.cleared > 0)
    expect(calls.completes).toBe(1) // the brief, written now
    await clock.advance(3_000)
    await settle(() => calls.beneath.length > 0)
    expect(calls.beneath[0]!.text).toContain(`${CARRIED_OPEN}back again${CARRIED_CLOSE}`)
    expect(calls.written[BRIEF]).toContain(CARRIED_NOTE)
  })

  test('a warm chat, a small chat and a chat the mod has finished with are not moved', ON, async ($, on) => {
    const calls = engine(on, { tokens: 130_000, store: { 'seen:old-session': Date.now() - 10 * 60_000 } })
    expect((await $.prompt.submit(typed('warm'))).drop).toBeUndefined()
    calls.store['seen:old-session'] = Date.now() - 2 * 3_600_000
    calls.tokens = 90_000
    expect((await $.prompt.submit(typed('small'))).drop).toBeUndefined()
    calls.tokens = 130_000
    calls.store['fired:old-session'] = 'clear-rejected'
    expect((await $.prompt.submit(typed('finished'))).drop).toBeUndefined()
    expect(calls.cleared).toBe(0)
  })

  test('a turn that ends under the threshold records when the chat was last busy', ON, async ($, on) => {
    const calls = engine(on, { tokens: 130_000 })
    const before = Date.now()
    await $.turn.complete(TURN)
    expect(Number(calls.store['seen:old-session'])).toBeGreaterThanOrEqual(before)
  })

  test('the kill switch wins: nothing is held', ON, async ($, on) => {
    const calls = engine(on, { tokens: 165_000, env: { AUTO_HANDOFF_DISABLE: '1' }, store: { 'wait:old-session': waitRecord() }, files: { [BRIEF]: INSTRUCTIONS } })
    expect((await $.prompt.submit(typed('Go'))).drop).toBeUndefined()
    expect(calls.cleared).toBe(0)
  })

  test('the hard line still hands off at once while the chat waits', ON, async ($, on) => {
    const calls = engine(on, { tokens: 165_000 })
    await toWaiting($, calls)
    calls.tokens = 200_000 // a long job started by a notification: 30k past the 160k line
    const chunks: { kind: string; text?: string }[] = []
    for await (const c of $.turn.step({ turnId: 't2', index: 1, model: 'claude-fable-5-2', messageCount: 10 })) chunks.push(c)
    expect(chunks.some(c => c.text?.includes('Stopping this turn to hand off'))).toBe(true)
    await settle(() => calls.cleared > 0)
    expect(calls.cleared).toBe(1)
    expect(calls.store['wait:old-session']).toBeUndefined()
    await clock.advance(3_000)
    await settle(() => calls.beneath.length > 0)
    expect(calls.beneath[0]!.text).toContain('The previous session hit its context limit') // the plain seed, no carried message
  })

  // Seen live 2026-12-12: a paused chat crossed the hard line on every step. Each try deleted its
  // waiting record and logged "handing off now", then the loop guard stopped it; the user's next message was not moved.
  test('paused by the loop guard: the hard line refuses tools, keeps the waiting brief, and the next message moves the chat', { options: { moveOnNextMessage: true, maxConsecutiveHandoffs: 1 } }, async ($, on) => {
    const calls = engine(on, { tokens: 165_000 })
    await toWaiting($, calls)
    calls.tokens = 200_000 // the hard line: one handoff, which uses up the guard
    for await (const _ of $.turn.step({ turnId: 't2', index: 1, model: 'claude-fable-5-2', messageCount: 10 })) { /* drain */ }
    await toSeed(calls)
    expect(calls.cleared).toBe(1)
    calls.tokens = 45_000
    await $.turn.complete(TURN) // the seed turn sets the floor
    calls.tokens = 165_000
    await $.turn.complete(TURN) // the soft line: the fresh chat waits for the next message
    await settle(() => calls.store['fired:new-session-1'] === 'waiting')
    expect(calls.store['wait:new-session-1']).toBeDefined()

    calls.tokens = 200_000 // past the hard line while paused
    const refused = await $.tool.call({ tool: 'Read', file_path: '/x.txt' } as never)
    expect(calls.ran).toBe(0)
    expect('deny' in refused && refused.deny?.includes('\nHANDOFF READY: ')).toBe(true)
    for (let i = 2; i < 4; i++) for await (const _ of $.turn.step({ turnId: 't3', index: i, model: 'claude-fable-5-2', messageCount: 10 })) { /* drain */ }
    await settle(() => false)
    expect(calls.cleared).toBe(1) // the pause holds
    expect(calls.store['wait:new-session-1']).toBeDefined() // the brief still waits for the next message
    expect(logOf(calls)).not.toContain('waiting session=new-session-1 crossed the hard line')

    const r = await $.prompt.submit(typed('Go on'))
    expect(r.drop).toContain('your message is held')
    await toSeed(calls, 2)
    expect(calls.cleared).toBe(2)
    expect(calls.beneath[1]!.text).toContain(`${CARRIED_OPEN}Go on${CARRIED_CLOSE}`)
  })

  test('while the waiting brief is written, tool calls run and a typed message waits for the brief', ON, async ($, on) => {
    const calls = engine(on, { tokens: 165_000, slowBrief: true })
    await $.turn.complete(TURN)
    await settle(() => calls.completes > 0)
    // No /clear follows this brief, so the gate must not tell the model that a handoff is under way.
    await $.tool.call({ tool: 'Read', file_path: '/x.txt' } as never)
    expect(calls.ran).toBe(1)
    const r = await $.prompt.submit(typed('quick question'))
    expect(r.drop).toContain('your message is held')
    await clock.advance(200)
    await settle(() => false)
    expect(calls.cleared).toBe(0) // the move waits for the brief
    calls.release()
    await settle(() => calls.cleared > 0)
    await clock.advance(3_000)
    await settle(() => calls.beneath.length > 0)
    expect(calls.beneath[0]!.text).toContain(`${CARRIED_OPEN}quick question${CARRIED_CLOSE}`)
    expect(calls.written[BRIEF]).toContain('Finish the parser refactor')
  })
})

describe('carried message in the brief', () => {
  test('carryBrief puts the note under the Instructions heading and the message last', () => {
    const out = carryBrief(`${INSTRUCTIONS}\n## Next Step\nFinish.`, 'Go', CHAT, 2)
    expect(out.startsWith(`## Instructions\n\n${CARRIED_NOTE}\n\nThis turn was triggered by the system`)).toBe(true)
    expect(out).not.toContain('## After the Brief')
    expect(out.endsWith('\n\nGo')).toBe(true)
  })

  test('carryBrief run twice keeps one note and one message', () => {
    const once = carryBrief(`${INSTRUCTIONS}\n## Next Step\nFinish.`, 'first', CHAT, 1)
    const twice = carryBrief(once, 'first\n\nsecond', CHAT, 1)
    expect(twice.split(CARRIED_NOTE).length).toBe(2)
    expect(twice.split('## Carried Message from the User').length).toBe(2)
    expect(twice.split('## After the Brief').length).toBe(2)
    expect(twice.endsWith('first\n\nsecond')).toBe(true)
  })

  test('a brief with no Instructions heading still gets the note first', () => {
    expect(carryBrief('## Next Step\nFinish.', 'Go', CHAT, 2).startsWith(`## Instructions\n\n${CARRIED_NOTE}`)).toBe(true)
  })

  test('in the fresh chat, the carried seed counts as the user\'s message, not as a harness signal', () => {
    const seed = `[auto-handoff] ↪ Handoff from session abc. Read the brief.\n\n---\n\n${CARRIED_OPEN}Yes, delete it${CARRIED_CLOSE}\n\n---\n\n**My last message in the old chat (copied by code, word for word):**\n\nShall I delete it?`
    expect(carriedOf(seed)).toBe('Yes, delete it')
    expect(userText(msg('user', seed))).toBe('Yes, delete it')
    expect(userText(msg('user', '[auto-handoff] ↪ Handoff from session abc. The previous session hit its context limit.'))).toBeUndefined()
    // The plain seed as the transcript holds it: wrapped by Claude Code, still not the user's.
    const wrapped = 'The auto-handoff plugin sent a message:\n[auto-handoff] ↪ Handoff from session abc. The previous session hit its context limit.\n\nThis is how Claude Code surfaces a prompt a plugin submits between turns.'
    expect(userText(msg('user', wrapped))).toBeUndefined()
    expect(extractFacts([msg('user', wrapped), msg('assistant', 'Done.')]).userLedger ?? []).toEqual([])
    expect(userText(msg('user', 'The plugin sent a message: is that normal?'))).toBe('The plugin sent a message: is that normal?')
    expect(carriedOf('I typed **Your message (carried over, word for word):**\n\nmyself')).toBeUndefined()
    const facts = extractFacts([msg('user', seed), msg('assistant', 'Deleted.')])
    expect(facts.lastUserMessage).toBe('Yes, delete it')
    expect(facts.userLedger).toEqual(['Yes, delete it'])
  })
})

// 2026-12-14: a turn that an automated event started (task notification, another session's message,
// a wake-up) moves the chat at its end when the soft-line brief waits. Nothing is carried as the user's words.
describe('move at the end of an event turn', () => {
  const event = (text: string) => typed(text, 'task-notification')
  async function eventTurn($: T$, calls: Calls, text = '<task-notification>backup finished</task-notification>') {
    expect((await $.prompt.submit(event(text))).drop).toBeUndefined() // the event goes in as usual
    calls.messages.push(msg('user', text), msg('assistant', 'The backup finished: 42 files copied. Next I check the logs.'))
    await $.turn.complete(TURN)
  }

  test('the chat moves at the turn end with a plain seed; the event is data, not the user\'s message', ON, async ($, on) => {
    const calls = engine(on, { tokens: 170_000 })
    await toWaiting($, calls)
    await eventTurn($, calls)
    await toSeed(calls, 2)
    expect(calls.cleared).toBe(1)
    expect(calls.beneath.length).toBe(2) // the event in the old chat, then the seed
    const seed = calls.beneath[1]!
    expect(seed.text).toContain('moved here at a turn end')
    expect(seed.text).not.toContain(CARRIED_OPEN)
    expect((seed.origin as { asUser?: boolean }).asUser).toBeUndefined()
    const brief = calls.written[BRIEF]!
    expect(brief).toContain(EVENT_NOTE)
    expect(brief).not.toContain(CARRIED_NOTE)
    expect(brief).not.toContain('## Carried Message from the User')
    expect(brief).toContain('42 files copied') // After the Brief
    expect(calls.store['fired:old-session']).toBe('seeded:new-session-1')
    expect(calls.store['wait:old-session']).toBeUndefined()
    expect(logOf(calls)).toContain('move: event turn ended session=old-session')
  })

  test('a turn with no waiting brief, or a typed turn, does not move at its end', ON, async ($, on) => {
    const calls = engine(on, { tokens: 100_000 })
    await eventTurn($, calls) // under the soft line: no brief
    calls.tokens = 170_000
    await toWaiting($, calls)
    await $.prompt.submit(typed('hi', 'composer', { command: { name: 'status' } })) // a slash command: not an event
    await $.turn.complete(TURN)
    await clock.advance(5_000)
    await settle(() => false)
    expect(calls.cleared).toBe(0)
  })

  test('event moves count toward the loop guard: when paused the chat stays and the hard line is the backstop', { options: { moveOnNextMessage: true, maxConsecutiveHandoffs: 1 } }, async ($, on) => {
    const calls = engine(on, { tokens: 170_000 })
    await toWaiting($, calls)
    await eventTurn($, calls)
    await toSeed(calls, 2)
    expect(calls.cleared).toBe(1)
    calls.tokens = 45_000
    await $.turn.complete(TURN) // the seed turn sets the floor
    calls.tokens = 170_000
    await $.turn.complete(TURN)
    await settle(() => calls.store['fired:new-session-1'] === 'waiting')
    await eventTurn($, calls)
    await clock.advance(5_000)
    await settle(() => false)
    expect(calls.cleared).toBe(1) // paused: no second move
    expect(calls.store['wait:new-session-1']).toBeDefined()
    expect(logOf(calls)).toContain('move at turn end skipped session=new-session-1: loop guard paused')
  })

  test('when /clear is refused the chat stays, its brief still waits, and nothing is sent as the user', ON, async ($, on) => {
    const calls = engine(on, { tokens: 170_000, rejectClear: true })
    await toWaiting($, calls)
    await eventTurn($, calls)
    await clock.advance(200)
    await settle(() => logOf(calls).includes('move at turn end failed'))
    expect(calls.beneath.length).toBe(1) // only the event itself
    expect(calls.store['fired:old-session']).toBe('waiting')
    expect(calls.store['wait:old-session']).toBeDefined()
    // A second event turn does not try again.
    await eventTurn($, calls)
    await clock.advance(5_000)
    await settle(() => false)
    expect(logOf(calls).split('move: event turn ended').length).toBe(2)
  })

  test('a rejected seed after a move at a turn end keeps the old chat\'s records and tells the user', ON, async ($, on) => {
    const calls = engine(on, { tokens: 170_000, dropSeed: 'BLOCKED BY HOOK' })
    await toWaiting($, calls)
    await eventTurn($, calls)
    await toSeed(calls, 2)
    await settle(() => logOf(calls).includes('seed rejected'))
    expect(logOf(calls)).toContain('seed rejected BLOCKED BY HOOK')
    expect(calls.store['wait:old-session']).toBeDefined()
  })

  test('a message typed during the move goes with it as the user\'s, with the carried note', ON, async ($, on) => {
    const calls = engine(on, { tokens: 170_000 })
    await toWaiting($, calls)
    await eventTurn($, calls)
    const r = await $.prompt.submit(typed('Yes, go on'))
    expect(r.drop).toContain('already held')
    await toSeed(calls, 2)
    const seed = calls.beneath[1]!
    expect(seed.text).toContain(`${CARRIED_OPEN}Yes, go on${CARRIED_CLOSE}`)
    expect(seed.origin).toMatchObject({ kind: 'plugin', asUser: true })
    const brief = calls.written[BRIEF]!
    expect(brief).toContain(CARRIED_NOTE)
    expect(brief).not.toContain(EVENT_NOTE)
    expect(brief).toContain('42 files copied')
    expect(brief.trimEnd().endsWith('Yes, go on')).toBe(true)
  })
})
