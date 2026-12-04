// The agent step's time limit (docs/workflow.md): `timeout` stops the agent a minute before the step's own limit,
// so the step still records the exit code; the task's deadline is that moment.
import { UsageError } from './check'

/** timeout-minutes: at least 2, so the agent gets a minute; at most 150, so the job's 180 minutes leave time for the rest. */
export const TIMEOUT_MINUTES = { min: 2, max: 150 }

/** Seconds for `timeout`, and the deadline in UTC without milliseconds. */
export function deadline(timeoutMinutes: string, now = Date.now()): { seconds: number, deadline: string } {
  const minutes = /^\d{1,3}$/.test(timeoutMinutes) ? Number(timeoutMinutes) : Number.NaN
  if (!(minutes >= TIMEOUT_MINUTES.min && minutes <= TIMEOUT_MINUTES.max))
    throw new UsageError(`timeout-minutes must be a whole number from ${TIMEOUT_MINUTES.min} to ${TIMEOUT_MINUTES.max}, not ${JSON.stringify(timeoutMinutes)}`)
  const seconds = minutes * 60 - 60
  return { seconds, deadline: new Date(now + seconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z') }
}
