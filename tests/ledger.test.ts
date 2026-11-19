import { describe, expect, test } from 'claude-code/testing'
import { buildUserLedger, clip, codeSections, collectAnchors, extractFacts, extractNotesBlock, missingAnchors, replaceNotesBlock, seedTail } from '../hooks/brief.ts'

const msg = (role: 'user' | 'assistant', text: string) => ({ role, text, toolUses: [] }) as never

describe('ledger', () => {
  test('clip keeps head and tail and says what was cut', () => {
    const out = clip('a'.repeat(1000), 100)
    expect(out.length).toBeLessThan(160)
    expect(out).toContain('chars cut')
    expect(clip('short', 100)).toBe('short')
  })
  test('user ledger holds real user messages only, in order', () => {
    const l = buildUserLedger([msg('user', 'first'), msg('assistant', 'x'), msg('user', '[auto-handoff] seed'), msg('user', 'Yes. Do it.')])
    expect(l).toEqual(['first', 'Yes. Do it.'])
  })
  test('over the cap the oldest go, but the first message stays', () => {
    const many = [msg('user', 'FIRST'), ...Array.from({ length: 40 }, (_, i) => msg('user', `m${i} ` + 'z'.repeat(800)))]
    const l = buildUserLedger(many)
    expect(l[0]).toBe('FIRST')
    expect(l.join('').length).toBeLessThan(13_000)
    expect(l.at(-1)).toContain('m39')
  })
})

describe('anchors and loss check', () => {
  const ms = [msg('user', 'run `bench/handoff-eval/score.mjs` now'), msg('assistant', 'ran `bench/handoff-eval/score.mjs`, also `x`'), msg('assistant', 'see C:\\Users\\B.Kind\\.claude\\x.json'), msg('user', 'and C:\\Users\\B.Kind\\.claude\\x.json')]
  test('anchors need two sightings and look like paths or commands', () => {
    const a = collectAnchors(ms)
    expect(a).toContain('bench/handoff-eval/score.mjs')
    expect(a.some(x => x.includes('x.json'))).toBe(true)
    expect(a).not.toContain('x')
  })
  test('missing anchors ignore case, slash direction and markdown marks', () => {
    expect(missingAnchors(['C:\\a\\b.txt', 'gone.mjs'], 'see `c:/a/b.txt`')).toEqual(['gone.mjs'])
  })
})

describe('code sections', () => {
  test('writes ledger, last message and dropped anchors; skips what is empty', () => {
    const f = { filesModified: [], commits: [], issues: [], userLedger: ['hello', 'ok'], lastAssistantMessage: 'last words', anchors: ['keep.me/now.ts'] }
    const out = codeSections(f, 'brief text')
    expect(out).toContain('## User Messages (verbatim, written by code)')
    expect(out).toContain('1. hello')
    expect(out).toContain('## Last Assistant Message (verbatim, written by code)')
    expect(out).toContain('keep.me/now.ts')
    expect(codeSections({ filesModified: [], commits: [], issues: [] }, undefined)).toBe('')
  })
  test('extractFacts fills the new fields', () => {
    const f = extractFacts([msg('user', 'go'), msg('assistant', 'done, see `a/b.c`'), msg('user', 'open `a/b.c`'), msg('assistant', 'last')])
    expect(f.userLedger).toEqual(['go', 'open `a/b.c`'])
    expect(f.lastAssistantMessage).toBe('last')
    expect(f.anchors).toEqual(['a/b.c'])
  })
})

describe('step A: earlier assistant texts and the seed tail', () => {
  const wrote = (text: string, ...paths: string[]) => ({ role: 'assistant', text, toolUses: paths.map(file_path => ({ tool_use_id: 'e', tool: 'Edit', input: { file_path } })) }) as never
  test('extractFacts keeps the 9 texts before the last one, oldest first', () => {
    const f = extractFacts([msg('user', 'go'), ...Array.from({ length: 14 }, (_, i) => msg('assistant', `text ${i}`))])
    expect(f.lastAssistantMessage).toBe('text 13')
    expect(f.recentAssistant).toEqual(Array.from({ length: 9 }, (_, i) => `text ${i + 4}`))
  })
  test('long texts are cut in the middle, and over the total cap the oldest go', () => {
    const f = extractFacts([msg('user', 'go'), ...Array.from({ length: 10 }, (_, i) => msg('assistant', `HEAD${i} ` + 'z'.repeat(3000) + ` TAIL${i}`))])
    const recent = f.recentAssistant ?? []
    expect(recent.length).toBeGreaterThan(0)
    expect(recent.length).toBeLessThan(9)
    expect(recent.join('').length).toBeLessThanOrEqual(9_000)
    expect(recent.at(-1)).toContain('HEAD8')
    expect(recent.at(-1)).toContain('TAIL8')
    expect(recent.at(-1)).toContain('chars cut')
  })
  test("the mod's own stop line is never the last message", () => {
    const f = extractFacts([msg('user', 'go'), msg('assistant', 'real answer'), msg('assistant', '[auto-handoff] A tool call was refused at the handoff threshold (280k). Stopping this turn to hand off to a fresh session.')])
    expect(f.lastAssistantMessage).toBe('real answer')
    expect(f.recentAssistant).toEqual([])
  })
  test('filesSinceUser holds only the files written after the last real user message', () => {
    const f = extractFacts([msg('user', 'go'), wrote('one', 'a.md'), msg('user', 'next'), wrote('two', 'b.md', 'c.md'), msg('user', '[auto-handoff] seed'), wrote('three', 'd.md')])
    expect(f.filesSinceUser).toEqual(['b.md', 'c.md', 'd.md'])
    expect(f.filesModified).toEqual(['a.md', 'b.md', 'c.md', 'd.md'])
  })
  test('codeSections puts the earlier texts before the last message; an anchor found there is not "left out"', () => {
    const f = { filesModified: [], commits: [], issues: [], recentAssistant: ['first `keep.me/now.ts`', 'second'], lastAssistantMessage: 'last words', anchors: ['keep.me/now.ts', 'gone/away.ts'] }
    const out = codeSections(f, 'brief text')
    expect(out).toContain('## Earlier Assistant Messages (verbatim, written by code)\nThe 2 assistant texts before the last one')
    expect(out.indexOf('## Earlier Assistant Messages')).toBeLessThan(out.indexOf('## Last Assistant Message'))
    expect(out).toContain('- `gone/away.ts`')
    expect(out).not.toContain('- `keep.me/now.ts`')
  })
  test('seedTail copies the last message and links the files; empty facts give an empty tail', () => {
    const out = seedTail({ filesModified: [], commits: [], issues: [], lastAssistantMessage: 'Done. 3 of 5 pass.', filesSinceUser: ['C:\\Work\\Homelab Workspace\\drafts\\report.md'] })
    expect(out).toContain('word for word):**\n\nDone. 3 of 5 pass.')
    expect(out).toContain('- [report.md](file:///C:/Work/Homelab%20Workspace/drafts/report.md) `C:\\Work\\Homelab Workspace\\drafts\\report.md`')
    expect(seedTail({ filesModified: [], commits: [], issues: [], lastAssistantMessage: 'only text' })).not.toContain('Files written')
    expect(seedTail({ filesModified: [], commits: [], issues: [] })).toBe('')
  })
})

describe('notes block', () => {
  const brief = '## Next Step\nx\n\n## Notes Block\nState: s\nNext: n\nOpen: none\nFiles: a; b\n\n## Other\ny'
  test('extracts the four lines', () => {
    expect(extractNotesBlock(brief)).toBe('State: s\nNext: n\nOpen: none\nFiles: a; b')
    expect(extractNotesBlock('## Next Step\nx')).toBeUndefined()
  })
  test('replaces only between the markers, and does nothing without them', () => {
    const file = 'top\n<!-- auto-handoff:start -->\nold\n<!-- auto-handoff:end -->\nbottom'
    const out = replaceNotesBlock(file, '2026-10-17', 'State: s\nNext: n')!
    expect(out.startsWith('top\n<!-- auto-handoff:start -->')).toBe(true)
    expect(out).toContain('- State: s')
    expect(out).not.toContain('old')
    expect(out.endsWith('<!-- auto-handoff:end -->\nbottom')).toBe(true)
    expect(replaceNotesBlock('no markers here', 'd', 'State: s')).toBeUndefined()
  })
})
