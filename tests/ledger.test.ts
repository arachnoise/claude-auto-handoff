import { describe, expect, test } from 'claude-code/testing'
import { buildUserLedger, clip, codeSections, collectAnchors, extractFacts, extractNotesBlock, missingAnchors, replaceNotesBlock } from '../hooks/brief.ts'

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
