import { describe, expect, it } from 'vitest'
import { GitHub, GitHubError, THREAD_LIMIT } from '../src/github'

interface Sent { url: string, body: { query: string, variables: Record<string, unknown> } }

function client(apiUrl: string, answer: (sent: Sent) => Response): { github: GitHub, sent: Sent[] } {
  const sent: Sent[] = []
  const fake = async (url: string, init: RequestInit): Promise<Response> => {
    const request = { url, body: JSON.parse(String(init.body)) as Sent['body'] }
    sent.push(request)
    return answer(request)
  }
  return { github: new GitHub({ token: 't', repository: 'o/r', apiUrl, fetch: fake as unknown as typeof fetch }), sent }
}

const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status })

describe('GitHub GraphQL', () => {
  it('posts to /graphql on github.com and on GitHub Enterprise Server', async () => {
    const answer = (): Response => json({ data: { addReaction: { clientMutationId: null } } })
    const com = client('https://api.github.com', answer)
    await com.github.react('IC_kw1', 'EYES')
    expect(com.sent[0]).toMatchObject({ url: 'https://api.github.com/graphql', body: { variables: { subject: 'IC_kw1', content: 'EYES' } } })
    const ghes = client('https://git.example/api/v3', answer)
    await ghes.github.react('IC_kw1', 'EYES')
    expect(ghes.sent[0]?.url).toBe('https://git.example/api/graphql')
  })

  it('throws on GraphQL errors, also with status 200', async () => {
    const { github } = client('https://api.test', () => json({ errors: [{ message: 'Could not resolve to a node' }] }))
    await expect(github.react('x', 'EYES')).rejects.toThrow(new GitHubError('POST graphql: 200 Could not resolve to a node', 200))
  })

  it('pages through review threads up to the limit', async () => {
    const thread = { isResolved: false, isOutdated: false, path: 'a.ts', comments: { totalCount: 0, nodes: [] } }
    const page = (more: boolean): Response => json({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: more, endCursor: 'c' }, nodes: Array.from({ length: 50 }, () => thread) } } } } })
    const two = client('https://api.test', sent => page(sent.body.variables.cursor === null))
    const read = await two.github.reviewThreads(150)
    expect(read).toMatchObject({ more: false })
    expect(read.threads).toHaveLength(100)
    expect(two.sent.map(s => s.body.variables)).toEqual([
      { owner: 'o', name: 'r', number: 150, cursor: null },
      { owner: 'o', name: 'r', number: 150, cursor: 'c' },
    ])
    const endless = client('https://api.test', () => page(true))
    const capped = await endless.github.reviewThreads(150)
    expect(capped).toMatchObject({ more: true })
    expect(capped.threads).toHaveLength(THREAD_LIMIT)
  })
})
