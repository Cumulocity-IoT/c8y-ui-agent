# C8Y UI Agent

A GitHub App that works on Cumulocity Web SDK apps and plugins with Claude Code. Product overview and status: `README.md`; development and releases: `CONTRIBUTING.md`.

## Read first

- [docs/decisions.md](docs/decisions.md): decisions taken and why. Add a decision when you take one.
- [docs/prove-regression.md](docs/prove-regression.md): the rules of `prove_regression`.
- [docs/result.md](docs/result.md): `result.json`, the bundle, and the apply job's rules.
- [docs/discovery.md](docs/discovery.md): the repository profile and the `config.yml` keys the workbench reads.
- [docs/pack.md](docs/pack.md): the agent pack: playbook format and resolution, roles, hooks.
- [docs/workflow.md](docs/workflow.md): the reusable workflow `run.yml`: triggers, jobs, versions.

Keep knowledge in the repository, not in a private agent memory.

## Layout

```
packages/workbench/   @cumulocity-iot/c8y-ui-workbench: MCP server on the Cumulocity UI SDK
  src/target.ts       the repository and its apps (angular.json, detectConfig of the SDK)
  src/discover.ts     the repository profile (docs/discovery.md); src/config.ts the keys of .c8y-agent/config.yml it reads
  src/preview.ts      preview_up: startDev of the SDK, one dev server and emulator per preview
  src/tests.ts        one e2e run: runE2e of the SDK (Cypress or Playwright), per-test results from reporter/
  src/screenshot.ts   screenshot: a preview's page in headless Chromium (Playwright), with errors and gaps
  src/check.ts        check: one e2e run on the working tree, as a status with failures and gaps
  src/slot.ts         one check or proof at a time
  src/regression.ts   prove_regression: base worktree, three runs
  src/evaluate.ts     prove_regression's rules (docs/prove-regression.md)
  src/server.ts       the MCP tools; src/cli.ts the bin
packages/apply/       @cumulocity-iot/c8y-ui-apply: result.json, the agent's git bundle, and the apply job's check and writes
  src/result.ts       result.json format and validation
  src/paths.ts        protected paths
  src/check.ts        the check in a fresh checkout, before any token
  src/apply.ts        push, pull request, replies, labels, status comment; src/github.ts the REST and GraphQL calls
  src/e2e.ts          the e2e block: the agent's e2e runs as the first lines of the pull request and the status comment
  src/bundle.ts       the agent job's bundle and its wip commit; src/deadline.ts the agent step's time limit; src/cli.ts the bin
  src/playbook.ts     playbook resolution: the pack's built-ins and .c8y-agent/playbooks/, the run prompt
  src/route.ts        the filter job: which event starts which run; src/context.ts the context job's files and base
pack/                 the agent pack, a Claude Code plugin (docs/pack.md): run.md, playbooks/, agents/, hooks/
.github/workflows/run.yml  the reusable workflow that repositories call (docs/workflow.md)
```

## Package rules

- Workbench: nothing may write to stdout in MCP mode. Pass an output callback to every SDK call and child process.
- `prove_regression` rules live in `src/evaluate.ts` as a pure function with unit tests; change `docs/prove-regression.md` with them.
- The apply package (`packages/apply`) has no runtime dependencies: bundle what it needs, and take every input that decides where a result goes from the workflow, never from the agent's files (D16). Change `docs/result.md` with its rules.
- The pack's hooks (`pack/hooks/`) run in the agent's session: plain Node ESM, no dependencies, no build. Change `docs/pack.md` with the playbook format, the roles, or the guard's rules.
- The reusable workflow (`.github/workflows/run.yml`) decides in `c8y-ui-apply` (route, context, playbook, check), not in shell, so the decisions have unit tests. Change `docs/workflow.md` with its jobs, triggers, or inputs.
- The reporters run inside the e2e runner: CommonJS, no dependencies. `reporter/index.cjs` (Cypress): its unit test mirrors the event shape of Cypress 15; check it against a real Cypress run after a Cypress major. `reporter/playwright.cjs`: its test runs it in a real Playwright process (D20).

## Rules

- This repository is public. Never commit secrets, tenant URLs, tenant IDs, credentials, or customer data.
- The workbench uses the Cumulocity UI SDK (`@cumulocity-iot/ui-sdk`) through its public API and CLI only. Fix emulator gaps in the SDK, not here.
- Branch per change; pull request titles are conventional commits (`CONTRIBUTING.md`).
- Do not weaken the repository settings or workflow permissions described in `CONTRIBUTING.md` → Repository setup.
- Run `pnpm build && pnpm typecheck && pnpm test` before you open a pull request.
