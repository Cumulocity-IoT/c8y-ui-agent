// The workbench as a Model Context Protocol (MCP) server on stdio. Nothing else may write to stdout: every child
// process' output goes to a callback (runTests, Previews) or to stderr.
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js'
import type { CallToolResult, ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { check } from './check'
import { discover } from './discover'
import { PreviewError, Previews } from './preview'
import { discardActiveProofs, proveRegression } from './regression'
import { Screenshots, tooLargeToInline, VIEWPORT } from './screenshot'
import { Slot } from './slot'
import { listApps } from './target'
import type { Target } from './target'
import type { Profile } from './discover'
import { errorMessage } from './util'

// Read at runtime: semantic-release sets the version after the build.
export const version: string = (createRequire(import.meta.url)('../package.json') as { version: string }).version

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>

const json = (value: unknown): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] })

const failure = (error: unknown): CallToolResult => ({
  isError: true,
  content: [{ type: 'text', text: [errorMessage(error), ...(error instanceof PreviewError ? ['', 'Last output:', ...error.log] : [])].join('\n') }],
})

export interface Workbench {
  server: McpServer
  previews: Previews
  screenshots: Screenshots
  /** Abort a running check or proof and wait for its cleanup (worktrees, dev servers, the e2e runner). */
  stopRuns: () => Promise<void>
}

/** `profile`: the profile the target was taken from, returned by the `profile` tool; default: discovered on each call. */
export function createServer(target: Target, profile?: Profile): Workbench {
  const server = new McpServer({ name: 'c8y-ui-workbench', version })
  const previews = new Previews(target)
  const screenshots = new Screenshots(target.screenshots)
  const slot = new Slot()
  // A check or proof in the slot, with progress notifications when the client asked for them.
  const exclusive = async (tool: string, extra: Extra, work: (signal: AbortSignal, log: (message: string) => void) => Promise<unknown>): Promise<CallToolResult> => {
    const token = extra._meta?.progressToken
    let step = 0
    const log = (message: string): void => {
      if (token !== undefined)
        extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: ++step, message } }).catch(() => {})
    }
    try {
      return json(await slot.run(tool, extra.signal, signal => work(signal, log)))
    }
    catch (error) {
      return failure(error)
    }
  }

  server.registerTool('list_apps', {
    title: 'List apps',
    description: 'The apps of the repository that preview_up, check and prove_regression take: Angular projects with a serve target, by folder name.',
    annotations: { readOnlyHint: true },
  }, async () => json(listApps(target.repo)))

  server.registerTool('profile', {
    title: 'Repository profile',
    description: 'What discovery found in the repository, corrected by .c8y-agent/config.yml: package manager, Node, Web SDK and Angular versions, '
      + 'the apps with their package scripts (test, build, e2e), the repository\'s lint and test commands, the e2e setup (Cypress or Playwright), the world file, '
      + 'instruction files and skills. "unknown" lists what it could not settle. "settings" are what preview_up, check and prove_regression use: '
      + 'the profile with the workbench\'s options applied, as of the server\'s start.',
    annotations: { readOnlyHint: true },
  }, async () => {
    try {
      const { repo: _repo, screenshots: _screenshots, ...settings } = target
      return json({ profile: profile ?? discover(target.repo), settings })
    }
    catch (error) {
      return failure(error)
    }
  })

  server.registerTool('preview_up', {
    title: 'Start a preview',
    description: 'Serve an app of the working tree with its dev server (ng serve) on the emulated Cumulocity tenant of the Cumulocity UI SDK, '
      + 'and return the URL to open: the shell with the app loaded, no login needed. Takes 1 to 3 minutes. The dev server rebuilds on file changes; '
      + 'preview_log shows build errors. Stop it with preview_down.',
    inputSchema: { app: z.string().describe('App name from list_apps') },
  }, async ({ app }, extra) => {
    try {
      return json(await previews.up(app, extra.signal))
    }
    catch (error) {
      return failure(error)
    }
  })

  server.registerTool('preview_log', {
    title: 'Preview output',
    description: 'The last lines of a preview\'s dev server output, e.g. build errors after a change.',
    inputSchema: { id: z.string(), lines: z.number().int().min(1).max(400).optional() },
    annotations: { readOnlyHint: true },
  }, async ({ id, lines }) => {
    const log = previews.log(id, lines)
    return log ? { content: [{ type: 'text', text: log.join('\n') || '(no output)' }] } : failure(`no preview ${id}; running: ${previews.list().map(p => p.id).join(', ') || 'none'}`)
  })

  server.registerTool('preview_down', {
    title: 'Stop previews',
    description: 'Stop a preview, or all previews when no id is given.',
    inputSchema: { id: z.string().optional() },
  }, async ({ id }) => {
    if (!id) {
      const ids = previews.list().map(p => p.id)
      await previews.closeAll()
      return json({ stopped: ids })
    }
    return (await previews.down(id)) ? json({ stopped: [id] }) : failure(`no preview ${id}`)
  })

  server.registerTool('screenshot', {
    title: 'Take a screenshot',
    description: 'Open a page of a running preview in headless Chromium and return a PNG screenshot, with the console errors, '
      + 'failed requests and emulator gaps seen while it loaded. Waits for the page to load, for waitFor, then until no request '
      + 'is in flight and the DOM has not changed for 1 s, and finishes animations that end. "settled": false means requests, '
      + 'DOM changes or animations still ran after 15 s, for example live widgets; the screenshot may not show the final state. '
      + 'Images over 8000 px a side or 3.75 MB (long fullPage captures) are returned as a file path only. Each call starts with '
      + 'a fresh browser session; what the page writes stays in the emulator until the preview stops.',
    inputSchema: {
      id: z.string().describe('Preview id from preview_up'),
      path: z.string().optional().describe('Route in the app, e.g. "#/device/123" (default: the preview URL\'s start page)'),
      waitFor: z.string().optional().describe('CSS selector that must be visible first, e.g. "c8y-favorites-manager"'),
      selector: z.string().optional().describe('CSS selector of one element to capture instead of the viewport'),
      fullPage: z.boolean().optional().describe('Capture the whole scrollable page instead of the viewport'),
      width: z.number().int().min(VIEWPORT.width.min).max(VIEWPORT.width.max).optional().describe(`Viewport width (default ${VIEWPORT.width.default})`),
      height: z.number().int().min(VIEWPORT.height.min).max(VIEWPORT.height.max).optional().describe(`Viewport height (default ${VIEWPORT.height.default})`),
      language: z.string().optional().describe('Browser language for the shell\'s texts (default "en")'),
      name: z.string().min(1).optional().describe('File name (default: "<preview id>-<n>.png")'),
    },
  }, async ({ id, name, ...options }, extra) => {
    const preview = previews.get(id)
    if (!preview)
      return failure(`no preview ${id}; running: ${previews.list().map(p => p.id).join(', ') || 'none'}`)
    try {
      const shot = await screenshots.take({ ...options, url: preview.url, mockUrl: preview.mockUrl, file: screenshots.file(id, name), signal: extra.signal })
      const png = await readFile(shot.file)
      const tooLarge = tooLargeToInline(png)
      return {
        content: [
          tooLarge
            ? { type: 'text', text: `The image is too large to return (${tooLarge}): read ${shot.file}, or capture a selector or the viewport.` }
            : { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
          { type: 'text', text: JSON.stringify(shot, null, 2) },
        ],
      }
    }
    catch (error) {
      return failure(error)
    }
  })

  server.registerTool('check', {
    title: 'Run e2e tests',
    description: 'Run the app\'s e2e tests (Cypress or Playwright) once on the working tree, on a fresh emulated tenant, and return each test\'s outcome and the '
      + 'emulator gaps: the quick check between edits. Status "passed": every test passed or is pending, and at least one passed; "failed": a test '
      + 'failed or was skipped after a failed hook, a named spec reported no tests, or the runner failed without a failed test (see failures, error '
      + 'and log); "build-failed": the app did not build; "error": the runner did not run, reported no tests at all, or every test is pending. '
      + '"retried" lists flaky tests that passed only on a retry. Runs in the checkout as it is, with its installed dependencies and ignored files; '
      + 'prove_regression is the proof. One check or proof at a time; takes 10 seconds to a few minutes.',
    inputSchema: {
      app: z.string().describe('App name from list_apps'),
      specs: z.array(z.string().min(1)).optional().describe('Spec files relative to the repository (default: every spec of the app\'s runner config)'),
    },
  }, async ({ app, specs }, extra) => exclusive('check', extra, (signal, log) => check({ target, app, specs, signal, log })))

  server.registerTool('prove_regression', {
    title: 'Prove a regression',
    description: 'Prove that e2e tests (Cypress or Playwright) show the change: run them on the base commit without the product change, then twice on the working tree, '
      + 'all on the emulated tenant. Verdict "regression": the tests fail on the base in their own body and pass on the change. "observed": the same, '
      + 'but an emulator gap may explain it. "not-proven": they pass on the base, fail only in a hook, or fail or are flaky on the change. '
      + '"inconclusive": a build or run failed. Test files are the files under the e2e root; everything else counts as the product change. '
      + 'Without a product change it is a repair proof ("proof": "repair"): the base runs its own versions of the specs, and the verdict "repair" means '
      + 'they fail there (also in a hook, or not loading), and the change\'s pass twice without losing or skipping a test of the base. "unexercised" '
      + 'lists changed test files no run loads (a script that starts the runner): the proof does not cover them. '
      + 'Both sides run in git worktrees with a fresh install; files git ignores reach neither. Commit or keep the change in the working tree; '
      + 'it is not modified. One proof or check at a time; takes 2 to 10 minutes.',
    inputSchema: {
      app: z.string().describe('App name from list_apps'),
      base: z.string().optional().describe('Commit without the change (default: merge base with the remote default branch)'),
      specs: z.array(z.string()).optional().describe('Spec files relative to the repository (default: the changed spec files; required when only support, config, or script files changed)'),
      tests: z.array(z.string()).optional().describe('Tests that must prove the change, as "<spec> › <suite> › <test>" with the spec relative to the e2e root (default: any test of the specs; for a repair, they must run and pass on the change)'),
    },
  }, async ({ app, base, specs, tests }, extra) => exclusive('prove_regression', extra, (signal, log) => proveRegression({ target, app, base, specs, tests, signal, log })))

  // A client that disconnects kills the server seconds later (the MCP SDK: SIGTERM after 2 s, SIGKILL after 4 s).
  // Abort, which tells the dev servers and the e2e runner to stop, discard a proof's worktrees at once, then wait briefly.
  const stopRuns = (): Promise<void> => slot.stop(new Error('the workbench stops'), discardActiveProofs)
  return { server, previews, screenshots, stopRuns }
}

export async function serve(target: Target, profile?: Profile): Promise<void> {
  const { server, previews, screenshots, stopRuns } = createServer(target, profile)
  let closing = false
  const shutdown = async (): Promise<void> => {
    if (closing)
      return
    closing = true
    await Promise.all([stopRuns(), previews.closeAll(), screenshots.close()])
    await server.close()
    process.exit(0)
  }
  process.once('SIGINT', () => void shutdown())
  process.once('SIGTERM', () => void shutdown())
  process.stdin.once('end', () => void shutdown())
  await server.connect(new StdioServerTransport())
}
