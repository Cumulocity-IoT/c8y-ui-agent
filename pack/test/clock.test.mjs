import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { answer, FINAL_MINUTES, notice, WARN_MINUTES } from '../hooks/clock.mjs'

const deadline = '2026-12-04T10:39:00Z'
const before = minutes => Date.parse(deadline) - minutes * 60_000

describe('clock', () => {
  it('says nothing while there is time, or without a valid deadline', () => {
    expect(notice(deadline, before(WARN_MINUTES + 1))).toBeUndefined()
    expect(notice(undefined, before(1))).toBeUndefined()
    expect(notice('soon', before(1))).toBeUndefined()
  })

  it('tells to wrap up, then to write the result now, then that the deadline passed', () => {
    expect(notice(deadline, before(WARN_MINUTES))).toMatch(/^Run clock: 20 minutes left; .*Start no new round/)
    expect(notice(deadline, before(FINAL_MINUTES + 1))).toMatch(/Start no new round/)
    expect(notice(deadline, before(FINAL_MINUTES))).toMatch(/write result\.json now/)
    expect(notice(deadline, before(1))).toMatch(/^Run clock: 1 minute left; /)
    expect(notice(deadline, before(0.5))).toMatch(/^Run clock: less than a minute left; /)
    expect(notice(deadline, before(0))).toMatch(/^Run clock: the deadline 2026-12-04T10:39:00Z has passed; /)
    expect(notice(deadline, before(-3))).toMatch(/^Run clock: the deadline 2026-12-04T10:39:00Z has passed; .*write result\.json now/)
  })

  it('answers a failed tool call as PostToolUseFailure', () => {
    expect(answer({ hook_event_name: 'PostToolUseFailure' }, deadline, before(5))?.hookSpecificOutput.hookEventName).toBe('PostToolUseFailure')
    expect(answer({ hook_event_name: 'PostToolUse' }, deadline, before(5))?.hookSpecificOutput.hookEventName).toBe('PostToolUse')
    expect(answer(undefined, deadline, before(5))?.hookSpecificOutput.hookEventName).toBe('PostToolUse')
    expect(answer({ hook_event_name: 'PostToolUse' }, deadline, before(30))).toBeUndefined()
  })

  it('runs as a PostToolUse hook', () => {
    const script = fileURLToPath(new URL('../hooks/clock.mjs', import.meta.url))
    const run = value => spawnSync(process.execPath, [script], {
      input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash' }),
      encoding: 'utf8',
      env: { ...process.env, C8Y_UI_AGENT_DEADLINE: value },
    })
    const soon = new Date(Date.now() + 5 * 60_000).toISOString()
    expect(JSON.parse(run(soon).stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: expect.stringMatching(/^Run clock: [45] minutes left/) } })
    expect(run(new Date(Date.now() + 60 * 60_000).toISOString()).stdout).toBe('')
    expect(run('').stdout).toBe('')
  })
})
