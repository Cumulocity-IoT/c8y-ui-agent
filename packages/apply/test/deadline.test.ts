import { describe, expect, it } from 'vitest'
import { UsageError } from '../src/check'
import { deadline } from '../src/deadline'

describe('deadline', () => {
  it('gives the agent a minute less than the step', () => {
    expect(deadline('60', Date.parse('2026-12-04T09:39:54.123Z'))).toEqual({ seconds: 3540, deadline: '2026-12-04T10:38:54Z' })
    expect(deadline('2', 0)).toEqual({ seconds: 60, deadline: '1970-01-01T00:01:00Z' })
    expect(deadline('150', 0).seconds).toBe(8940)
  })

  it('rejects what the step cannot keep', () => {
    for (const value of ['1', '151', '90.5', '', '60m', '-5'])
      expect(() => deadline(value), value).toThrow(UsageError)
  })
})
