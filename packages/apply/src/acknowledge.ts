// The acknowledge job: answers a run's trigger within a minute, before the agent's hour. See docs/workflow.md and D22.

export interface AcknowledgeInput {
  /** The GraphQL node id of the comment, review, or review comment that started the run. */
  subject?: string
  /** Why the pull request cannot be worked on (c8y-ui-apply target). */
  refused?: string
  /** The context job's result: `success`, `failure`, … */
  context: string
  runUrl?: string
}

export type Acknowledgment = { react: string } | { comment: string } | undefined

/**
 * What the acknowledge job does: a comment when the run cannot go on (the context job failed, or the pull request is
 * not the agent's), otherwise eyes on the command. Nothing for a run without a command (a label, a dispatch) that is
 * under way.
 */
export function acknowledgment(input: AcknowledgeInput): Acknowledgment {
  const link = input.runUrl ? `\n\n<sub>[Run](${input.runUrl})</sub>` : ''
  if (input.context !== 'success')
    return { comment: `**The run failed before the agent started.** The context job's log says why; start the run again.${link}` }
  if (input.refused)
    return { comment: `**The agent did not start:** ${input.refused.replace(/[\r\n]+/g, ' ')}${link}` }
  if (input.subject)
    return { react: input.subject }
  return undefined
}
