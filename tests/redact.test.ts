import { describe, expect, test } from 'claude-code/testing'
import { redactSecrets } from '../hooks/brief.ts'

describe('redactSecrets', () => {
  test('masks pasted keys and keeps the kind visible', () => {
    const out = redactSecrets('key sk-or-v1-0123456789abcdef0123456789abcdef0123 and hf_ABCDEFGHIJKLMNOPQRSTUV and Bearer abcdefghijklmnopqrstuvwxyz0123')
    expect(out).toBe('key sk-or-v1-[REDACTED] and hf_[REDACTED] and Bearer [REDACTED]')
  })
  test('masks a Proxmox API token secret', () => {
    expect(redactSecrets('PVEAPIToken=claude@pve!audit=12345678-1234-1234-1234-123456789abc'))
      .toBe('PVEAPIToken=claude@pve!audit=[REDACTED]')
  })
  test('leaves normal text, short ids and session ids alone', () => {
    const text = 'Session 39f14be4-552c-48cf-befd-a50f690747d9, task-sk-1, 160k tokens, sk-short'
    expect(redactSecrets(text)).toBe(text)
  })
})
