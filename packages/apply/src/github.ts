// The few GitHub REST calls the apply job makes, with fetch: no client library in the job that holds the write token.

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
export interface PullRequest { number: number, html_url: string, draft?: boolean, state?: string, head?: { sha?: string } }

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

  /** Every comment of an issue or pull request, oldest first. */
  async comments(number: number): Promise<Comment[]> {
    const all: Comment[] = []
    for (let page = 1; ; page++) {
      const batch = await this.request<Comment[]>('GET', `/issues/${number}/comments?per_page=100&page=${page}`)
      all.push(...batch)
      if (batch.length < 100)
        return all
    }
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
