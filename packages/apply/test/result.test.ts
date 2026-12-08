import { describe, expect, it } from 'vitest'
import { LIMITS, parseResult } from '../src/result'

const json = (value: unknown): string => JSON.stringify(value)
const errors = (value: unknown): string[] => {
  const parsed = parseResult(json(value))
  return parsed.ok ? [] : parsed.errors
}

const PR = { version: 1, outcome: 'pull-request', summary: 'Fixed.', pullRequest: { title: 'fix: x', body: 'Body' } }

describe('parseResult', () => {
  it('accepts a comment and a pull request', () => {
    expect(parseResult(json({ version: 1, outcome: 'comment', summary: 'Triage: …', labels: { add: ['agent:needs-info'] } })).ok).toBe(true)
    expect(parseResult(json({ ...PR, pullRequest: { ...PR.pullRequest, draft: true }, labels: { remove: ['agent:fix'] } })).ok).toBe(true)
  })

  it('rejects invalid JSON, other types and versions', () => {
    expect(parseResult('{').ok).toBe(false)
    expect(errors([])).toEqual(['result.json must be a JSON object'])
    expect(errors({ ...PR, version: 2 })).toEqual(['version: must be 1'])
  })

  it('reports every error at once', () => {
    expect(errors({ version: 1, outcome: 'merged', summary: '', extra: 1, labels: { add: ['bug', 'agent:Fix'], other: [] } })).toEqual([
      '"extra": unknown field',
      'outcome: must be one of pull-request, comment, failed',
      'summary: must be a non-empty string',
      'labels."other": unknown field',
      'labels.add: "bug" is not an agent:<name> label (lowercase letters, digits, hyphens)',
      'labels.add: "agent:Fix" is not an agent:<name> label (lowercase letters, digits, hyphens)',
    ])
  })

  it('adds state labels only, and removes any agent: label', () => {
    expect(errors({ ...PR, labels: { add: ['agent:setup'], remove: ['agent:fix'] } })).toEqual([
      'labels.add: agent:setup is not a state label (agent:working, agent:needs-info, agent:needs-approval, agent:done, agent:failed, agent:not-runtime-verified)',
    ])
  })

  it('quotes unknown keys, so that a key cannot start a new log line', () => {
    expect(errors({ ...PR, 'x\n::error::y': 1 })).toEqual(['"x\\n::error::y": unknown field'])
  })

  it('ties pullRequest to outcome pull-request', () => {
    expect(errors({ version: 1, outcome: 'pull-request', summary: 's' })).toEqual(['pullRequest: required with outcome pull-request'])
    expect(errors({ ...PR, outcome: 'comment' })).toEqual(['pullRequest: only allowed with outcome pull-request, not comment'])
  })

  it('limits sizes and the title to one line', () => {
    const long = 'x'.repeat(LIMITS.text + 1)
    expect(errors({ ...PR, summary: long })).toEqual([`summary: ${LIMITS.text + 1} characters, at most ${LIMITS.text}`])
    expect(errors({ ...PR, pullRequest: { title: 'a\nb', body: 'b', draft: 'yes' } })).toEqual([
      'pullRequest.title: must be one line',
      'pullRequest.draft: must be true or false',
    ])
    const many = Array.from({ length: 11 }, (_, i) => `agent:l${i}`)
    expect(errors({ ...PR, labels: { remove: many } })).toEqual(['labels: 11 labels, at most 10'])
    expect(errors({ ...PR, labels: { remove: [`agent:${'x'.repeat(45)}`] } })).toHaveLength(1)
    expect(parseResult(' '.repeat(LIMITS.resultBytes + 1)).ok).toBe(false)
  })

  it('takes replies in review threads, one per comment, not with outcome failed', () => {
    expect(parseResult(json({ ...PR, replies: [{ comment: 501, body: 'Added the date param in 1a2b3c.' }] })).ok).toBe(true)
    expect(parseResult(json({ version: 1, outcome: 'comment', summary: 's', replies: [{ comment: 501, body: 'Not changed: …' }] })).ok).toBe(true)
    expect(errors({ ...PR, replies: [{ comment: 501, body: 'a' }, { comment: 501, body: 'b' }, { comment: '7', body: '' }, { comment: 2, body: 'x', at: 1 }] })).toEqual([
      'replies[1].comment: 501 has a reply already; one reply per comment',
      'replies[2].comment: must be the id of a review comment, a positive integer',
      'replies[2].body: must be a non-empty string',
      'replies[3]."at": unknown field',
    ])
    expect(errors({ version: 1, outcome: 'failed', summary: 's', replies: [{ comment: 1, body: 'x' }] })).toEqual(['replies: not allowed with outcome failed'])
    expect(errors({ ...PR, replies: {} })).toEqual(['replies: must be a list of { comment, body }'])
    const many = Array.from({ length: LIMITS.replies + 1 }, (_, i) => ({ comment: i + 1, body: 'x' }))
    expect(errors({ ...PR, replies: many })).toEqual([`replies: ${LIMITS.replies + 1} replies, at most ${LIMITS.replies}`])
    expect(errors({ ...PR, replies: [{ comment: 1, body: 'x'.repeat(LIMITS.reply + 1) }] })).toEqual([`replies[0].body: ${LIMITS.reply + 1} characters, at most ${LIMITS.reply}`])
  })

  it('takes the e2e runs of a pull request, one entry per app', () => {
    const run = { app: 'kpi-widget', status: 'passed', detail: '12 of 12 tests in 2 runs (`check`)' }
    expect(parseResult(json({ ...PR, e2e: [run, { app: '@scope/map.widget', status: 'not-run', detail: 'The app was not served.' }] })).ok).toBe(true)
    expect(errors({ ...PR, e2e: [run, { ...run, status: 'failed' }, { app: 'a`b', status: 'flaky', detail: '', at: 1 }, 'kpi-widget', { app: 'x'.repeat(LIMITS.e2eApp + 1), status: 'failed', detail: 'a | b' }] })).toEqual([
      'e2e[1].app: kpi-widget has an entry already; one per app',
      'e2e[2]."at": unknown field',
      `e2e[2].app: must be the app's name from the profile (letters, digits, and @ . / _ -; at most ${LIMITS.e2eApp} characters)`,
      'e2e[2].status: must be one of passed, failed, not-run',
      'e2e[2].detail: must be a non-empty string',
      'e2e[3]: must be an object with app, status, and detail',
      `e2e[4].app: must be the app's name from the profile (letters, digits, and @ . / _ -; at most ${LIMITS.e2eApp} characters)`,
      'e2e[4].detail: must be one line without "|": it is a table cell',
    ])
    expect(errors({ ...PR, e2e: [{ ...run, detail: 'a\nb' }] })).toEqual(['e2e[0].detail: must be one line without "|": it is a table cell'])
    expect(errors({ ...PR, e2e: [{ ...run, detail: 'x'.repeat(LIMITS.e2eDetail + 1) }] })).toEqual([`e2e[0].detail: ${LIMITS.e2eDetail + 1} characters, at most ${LIMITS.e2eDetail}`])
    const empty = 'e2e: must be a list of { app, status, detail }, one per app the pull request changes; leave it out when it changes none'
    expect(errors({ ...PR, e2e: [] })).toEqual([empty])
    expect(errors({ ...PR, e2e: { app: 'kpi-widget' } })).toEqual([empty])
    const many = Array.from({ length: LIMITS.e2e + 1 }, (_, i) => ({ ...run, app: `app-${i}` }))
    expect(errors({ ...PR, e2e: many })).toEqual([`e2e: ${LIMITS.e2e + 1} apps, at most ${LIMITS.e2e}`])
    expect(errors({ version: 1, outcome: 'comment', summary: 's', e2e: [run] })).toEqual(['e2e: only allowed with outcome pull-request, not comment'])
  })
})
