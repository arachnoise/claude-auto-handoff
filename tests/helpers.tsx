import type { On, SessionMessage } from 'claude-code'

// Shared by auto-handoff.test.tsx and move.test.tsx. Not a test file (no .test. in the name).

// The test runs under bun, which has timers; the hooks lib (es2023, no DOM) does not declare them.
declare const setTimeout: (fn: (...args: never[]) => void, ms: number) => unknown

export const TURN = { answer: 'ok', durationMs: 10, isAborted: false, turnId: 't1', reason: 'answer' } as const
export const USAGE = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
export const msg = (role: 'user' | 'assistant', text: string, toolUses: SessionMessage['toolUses'] = []): SessionMessage => ({ role, text, toolUses })

// On Windows the engine hands fs hooks "/home/test/x" as "D:\home\test\x";
// the fake file store keys on the POSIX spelling either way.
export const posix = (p: string) => p.replace(/^[A-Za-z]:/, '').replace(/\\/g, '/')
// The mod's log lands in the fake file store too.
export const LOG_FILE = '/home/test/.claude/state/auto-handoff/auto-handoff.log'

// Polls check every 10 ms, at most `loops` times. Each test file passes its own count.
export async function settle(check: () => boolean, loops: number) {
  for (let i = 0; i < loops && !check(); i++) await new Promise(r => setTimeout(r, 10))
}

// Engine pieces that are the same in both fake engines.
export function stubCommon(on: On, written: Record<string, string>, toasts: string[]) {
  on('turn.complete', async () => ({ text: 'ok' }))
  on('session.cwd', async () => ({ value: '/home/test/proj' }))
  on('ui.render', { component: 'AbovePrompt' }, async ($, e) => { // the engine draws nothing in the band
    const { Box } = $.ui.resolve(e)
    return <Box />
  })
  on('fs.write', async (_$, e) => {
    written[posix(e.path)] = e.text
    return { value: undefined }
  })
  on('fs.list', async (_$, e) => {
    const dir = posix(e.path)
    return {
      value: Object.keys(written).filter(p => p.startsWith(`${dir}/`) && !p.slice(dir.length + 1).includes('/'))
        .map(p => ({ name: p.slice(dir.length + 1), kind: 'file' as const, size: 0, mtimeMs: 0, isLink: false })),
    }
  })
  on('ui.toast', async (_$, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
}

// fs.read: `find` looks a path up; the shipped template files fall back to the given text.
export function stubFsRead(on: On, find: (path: string) => string | undefined, brief: string, instructions: string) {
  on('fs.read', async (_$, e) => {
    const path = posix(e.path)
    const text = find(path)
    if (text === undefined && path.endsWith('/templates/brief.md')) return { value: brief }
    if (text === undefined && path.endsWith('/templates/instructions.md')) return { value: instructions }
    if (text === undefined) throw new Error(`ENOENT ${e.path}`)
    return { value: text }
  })
}
