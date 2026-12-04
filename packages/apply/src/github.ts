// The few GitHub calls the context, acknowledge, and apply jobs make, with fetch: no client library in the jobs that
// hold a token. REST, and GraphQL for what REST lacks (a review thread's resolved state, a reaction on a review).

export interface GitHubOptions {
  token: string
  /** `owner/name`. */
  repository: string
  /** Default: GITHUB_API_URL, else https://api.github.com. */
  apiUrl?: string
  fetch?: typeof fetch
}

export class GitHubError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

export interface Comment {
  id: number
  body?: string | null
  user?: { login: string } | null
  author_association?: string
  created_at?: string
  html_url?: string
}
export interface Issue {
  number: number
  title: string
  body?: string | null
  state?: string
  user?: { login: string } | null
  author_association?: string
  labels?: Array<{ name?: string } | string>
  pull_request?: unknown
  html_url?: string
}
export interface PullRequest {
  number: number
  html_url: string
  draft?: boolean
  state?: string
  title?: string
  body?: string | null
  user?: { login: string } | null
  author_association?: string
  head?: { sha?: string, ref?: string, repo?: { full_name?: string } | null }
}
export interface Review {
  id: number
  body?: string | null
  state?: string
  user?: { login: string } | null
  author_association?: string
  submitted_at?: string
  commit_id?: string
}
export interface ReviewComment extends Comment {
  path?: string
  line?: number | null
  in_reply_to_id?: number
  pull_request_review_id?: number | null
}
/**
 * A review thread from GraphQL: REST has no resolved state. Comment ids are the REST ids, from `fullDatabaseId`: review
 * comment ids passed 2^31, beyond GraphQL's `Int` that `databaseId` returns.
 */
export interface ReviewThread {
  isResolved: boolean
  isOutdated: boolean
  path: string
  line?: number | null
  originalLine?: number | null
  comments: {
    totalCount: number
    nodes: Array<{ fullDatabaseId: string | number, author?: { login: string } | null, authorAssociation?: string, body?: string, createdAt?: string, diffHunk?: string }>
  }
}

/** Review threads read per pull request, so a pull request with very many cannot hold up the context job. */
export const THREAD_LIMIT = 500

const THREADS = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 50, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          isResolved isOutdated path line originalLine
          comments(first: 50) { totalCount nodes { fullDatabaseId author { login } authorAssociation body createdAt diffHunk } }
        }
      }
    }
  }
}`

export class GitHub {
  private readonly api: string
  private readonly fetch: typeof fetch

  constructor(private readonly options: GitHubOptions) {
    this.api = (options.apiUrl ?? process.env.GITHUB_API_URL ?? 'https://api.github.com').replace(/\/$/, '')
    this.fetch = options.fetch ?? globalThis.fetch
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.fetch(`${this.api}/repos/${this.options.repository}${path}`, {
      method,
      headers: {
        'Accept': 'application/vnd.github+json',
        'Authorization': `Bearer ${this.options.token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'c8y-ui-apply',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      let message = text
      try {
        message = (JSON.parse(text) as { message?: string }).message ?? text
      }
      catch {}
      throw new GitHubError(`${method} ${path}: ${response.status} ${message}`.trim(), response.status)
    }
    return (response.status === 204 ? undefined : await response.json()) as T
  }

  /** A GraphQL query or mutation; GraphQL errors throw. */
  async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    // github.com: https://api.github.com/graphql; GitHub Enterprise Server: <host>/api/graphql next to <host>/api/v3.
    const url = /\/api\/v3$/.test(this.api) ? this.api.replace(/\/v3$/, '/graphql') : `${this.api}/graphql`
    const response = await this.fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${this.options.token}`,
        'User-Agent': 'c8y-ui-apply',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query, variables }),
    })
    const text = await response.text().catch(() => '')
    let parsed: { data?: T, errors?: Array<{ message?: string }>, message?: string } = {}
    try {
      parsed = JSON.parse(text) as typeof parsed
    }
    catch {}
    if (!response.ok || parsed.errors?.length || parsed.data === undefined) {
      const message = parsed.errors?.map(e => e.message).join('; ') || parsed.message || text
      throw new GitHubError(`POST graphql: ${response.status} ${message}`.trim(), response.status)
    }
    return parsed.data
  }

  /** Every item of a list endpoint, page by page. */
  private async all<T>(path: string): Promise<T[]> {
    const items: T[] = []
    const join = path.includes('?') ? '&' : '?'
    for (let page = 1; ; page++) {
      const batch = await this.request<T[]>('GET', `${path}${join}per_page=100&page=${page}`)
      items.push(...batch)
      if (batch.length < 100)
        return items
    }
  }

  /** Every comment of an issue or pull request, oldest first. */
  comments(number: number): Promise<Comment[]> {
    return this.all(`/issues/${number}/comments`)
  }

  issue(number: number): Promise<Issue> {
    return this.request('GET', `/issues/${number}`)
  }

  comment(id: number): Promise<Comment> {
    return this.request('GET', `/issues/comments/${id}`)
  }

  /** The commit a branch points to, or undefined if it does not exist. */
  async branchHead(branch: string): Promise<string | undefined> {
    try {
      const ref = await this.request<{ ref?: string, object?: { sha?: string } }>('GET', `/git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}`)
      return ref.ref === `refs/heads/${branch}` ? ref.object?.sha : undefined
    }
    catch (error) {
      if (error instanceof GitHubError && error.status === 404)
        return undefined
      throw error
    }
  }

  createComment(number: number, body: string): Promise<Comment> {
    return this.request('POST', `/issues/${number}/comments`, { body })
  }

  updateComment(id: number, body: string): Promise<Comment> {
    return this.request('PATCH', `/issues/comments/${id}`, { body })
  }

  async addLabels(number: number, labels: string[]): Promise<void> {
    if (labels.length > 0)
      await this.request('POST', `/issues/${number}/labels`, { labels })
  }

  async removeLabel(number: number, label: string): Promise<void> {
    try {
      await this.request('DELETE', `/issues/${number}/labels/${encodeURIComponent(label)}`)
    }
    catch (error) {
      // Not on the issue: nothing to remove.
      if (!(error instanceof GitHubError && error.status === 404))
        throw error
    }
  }

  /** The pull requests from a branch of this repository: `open`, or `all` (the newest 100, closed and merged ones too). */
  pullRequests(branch: string, state: 'open' | 'all'): Promise<PullRequest[]> {
    const owner = this.options.repository.split('/')[0]
    return this.request<PullRequest[]>('GET', `/pulls?state=${state}&per_page=100&head=${encodeURIComponent(`${owner}:${branch}`)}`)
  }

  pullRequest(number: number): Promise<PullRequest> {
    return this.request('GET', `/pulls/${number}`)
  }

  /** The reviews of a pull request, oldest first. */
  reviews(number: number): Promise<Review[]> {
    return this.all(`/pulls/${number}/reviews`)
  }

  review(number: number, id: number): Promise<Review> {
    return this.request('GET', `/pulls/${number}/reviews/${id}`)
  }

  /** The comments on lines of a pull request, oldest first. */
  reviewComments(number: number): Promise<ReviewComment[]> {
    return this.all(`/pulls/${number}/comments`)
  }

  /** The line comments a review submitted, oldest first. */
  reviewCommentsOf(number: number, review: number): Promise<ReviewComment[]> {
    return this.all(`/pulls/${number}/reviews/${review}/comments`)
  }

  reviewComment(id: number): Promise<ReviewComment> {
    return this.request('GET', `/pulls/comments/${id}`)
  }

  /** A reply in the thread of a review comment; `id` must be the thread's first comment. */
  replyToReviewComment(number: number, id: number, body: string): Promise<ReviewComment> {
    return this.request('POST', `/pulls/${number}/comments/${id}/replies`, { body })
  }

  /** The review threads of a pull request, at most THREAD_LIMIT, with `more` when there are others. */
  async reviewThreads(number: number): Promise<{ threads: ReviewThread[], more: boolean }> {
    const [owner, name] = this.options.repository.split('/')
    const threads: ReviewThread[] = []
    let cursor: string | null = null
    for (;;) {
      const data: { repository?: { pullRequest?: { reviewThreads?: { pageInfo: { hasNextPage: boolean, endCursor: string | null }, nodes: ReviewThread[] } } } }
        = await this.graphql(THREADS, { owner, name, number, cursor })
      const page = data.repository?.pullRequest?.reviewThreads
      if (!page)
        return { threads, more: false }
      threads.push(...page.nodes)
      if (!page.pageInfo.hasNextPage)
        return { threads, more: false }
      if (threads.length >= THREAD_LIMIT)
        return { threads, more: true }
      cursor = page.pageInfo.endCursor
    }
  }

  /** A reaction on a comment or review, by its GraphQL node id. */
  async react(subject: string, content: 'EYES'): Promise<void> {
    await this.graphql('mutation($subject: ID!, $content: ReactionContent!) { addReaction(input: { subjectId: $subject, content: $content }) { clientMutationId } }', { subject, content })
  }

  async openPullRequest(branch: string): Promise<PullRequest | undefined> {
    return (await this.pullRequests(branch, 'open'))[0]
  }

  createPullRequest(pull: { title: string, body: string, head: string, base: string, draft: boolean }): Promise<PullRequest> {
    return this.request('POST', '/pulls', pull)
  }

  updatePullRequest(number: number, pull: { title: string, body: string }): Promise<PullRequest> {
    return this.request('PATCH', `/pulls/${number}`, pull)
  }
}
