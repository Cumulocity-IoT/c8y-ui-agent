#!/usr/bin/env node
// PostToolUse and PostToolUseFailure clock of the C8Y UI Agent: once the run's time gets short, it tells the agent
// after each tool call how many minutes are left, so the agent commits and writes result.json before the workflow
// stops it (docs/pack.md). The workflow sets the deadline in C8Y_UI_AGENT_DEADLINE; without it, the hook says nothing.
// Plain Node, no dependencies: Claude Code runs it from the plugin directory.
import { pathToFileURL } from 'node:url'

/** Minutes left from which the clock speaks, and from which it says to write the result now. */
export const WARN_MINUTES = 20
export const FINAL_MINUTES = 8

/** The notice for one tool call, or undefined while there is time or without a valid deadline. */
export function notice(deadline, now = Date.now()) {
  const end = Date.parse(deadline ?? '')
  if (!Number.isFinite(end))
    return undefined
  const ms = end - now
  const left = Math.floor(ms / 60_000)
  if (left > WARN_MINUTES)
    return undefined
  const head = ms <= 0
    ? `Run clock: the deadline ${deadline} has passed; the workflow stops the agent any moment.`
    : `Run clock: ${left === 0 ? 'less than a minute' : `${left} minute${left === 1 ? '' : 's'}`} left; the workflow stops the agent at ${deadline}.`
  if (left > FINAL_MINUTES) {
    return `${head} Start no new round and no new check or proof that does not fit. A subagent: finish the current step, `
      + 'commit what is done, and report back. The orchestrator: when the current step ends, commit and write result.json '
      + '(run.md, Out of time).'
  }
  return `${head} A subagent: commit what is done and report back now. The orchestrator: write result.json now and `
    + 'validate it (run.md, Out of time); a run without it is lost.'
}

/** The hook's answer for one event: a failed tool call comes as PostToolUseFailure and is answered as one. */
export function answer(event, deadline, now = Date.now()) {
  const text = notice(deadline, now)
  if (!text)
    return undefined
  const hookEventName = event?.hook_event_name === 'PostToolUseFailure' ? 'PostToolUseFailure' : 'PostToolUse'
  return { hookSpecificOutput: { hookEventName, additionalContext: text } }
}

async function main() {
  let source = ''
  for await (const chunk of process.stdin)
    source += chunk
  let event
  try {
    event = JSON.parse(source)
  }
  catch {
    event = undefined
  }
  const output = answer(event, process.env.C8Y_UI_AGENT_DEADLINE)
  if (output)
    process.stdout.write(JSON.stringify(output))
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href)
  await main()
