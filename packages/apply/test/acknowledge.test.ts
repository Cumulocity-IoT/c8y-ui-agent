import { describe, expect, it } from 'vitest'
import { acknowledgment } from '../src/acknowledge'

describe('acknowledgment', () => {
  it('reacts to the command of a run under way', () => {
    expect(acknowledgment({ context: 'success', subject: 'IC_kw1' })).toEqual({ react: 'IC_kw1' })
  })

  it('says why a pull request is refused, in one line', () => {
    expect(acknowledgment({ context: 'success', subject: 'IC_kw1', refused: '#9 is closed.\nStart a run on #3.', runUrl: 'https://run' }))
      .toEqual({ comment: '**The agent did not start:** #9 is closed. Start a run on #3.\n\n<sub>[Run](https://run)</sub>' })
  })

  it('answers a failed context job, also for a run without a command', () => {
    expect(acknowledgment({ context: 'failure', subject: 'IC_kw1' })).toEqual({ comment: expect.stringContaining('failed before the agent started') })
    expect(acknowledgment({ context: 'failure' })).toEqual({ comment: expect.stringContaining('failed before the agent started') })
  })

  it('does nothing for a label or dispatch run under way', () => {
    expect(acknowledgment({ context: 'success' })).toBeUndefined()
  })
})
