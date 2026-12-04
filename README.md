# C8Y UI Agent

A GitHub App that works on Cumulocity Web SDK apps and plugins in their repositories: it triages issues, fixes bugs, implements features, and reviews pull requests. Each run executes in the target repository's GitHub Actions with Claude Code and proves its result on an emulated Cumulocity tenant from the Cumulocity UI SDK (`@cumulocity-iot/ui-sdk`).

To hand an issue to the agent and get its pull request merged, see [docs/usage.md](docs/usage.md).

The App installs only in the `Cumulocity-IoT` organization. Its packages are not public: they are private, with Read access granted per team.

## Status

Phase 1 of 6, the workbench, is done: `preview_up`, `screenshot`, `check` and `prove_regression` work on the `cumulocity-ui-toolkit` pilot, on UI SDK 5, with Cypress or Playwright tests. The toolkit's issue loop stays as it is until phase 3 replaces it ([D13](docs/decisions.md#d13-phase-1-ends-without-switching-the-toolkits-issue-loop)). Phase 2: `@cumulocity-iot/c8y-ui-apply` checks an agent run's `result.json` and git bundle and writes them to GitHub ([docs/result.md](docs/result.md)); the GitHub App is registered and installed on the first repositories ([docs/github-app.md](docs/github-app.md)). Phase 3 has the agent pack with `triage` and `fix` ([docs/pack.md](docs/pack.md)) and the reusable workflow ([docs/workflow.md](docs/workflow.md)), which has no egress allowlist yet; a command on the agent's pull request starts a rework round that answers the review. `cumulocity-ui-toolkit` calls it: its first successful `triage` and `fix` runs were on December 3, 2026. Nothing here is ready for production use yet.

| Phase | Content |
|---|---|
| 1 | Workbench: `preview_up` and `prove_regression`, then `screenshot` and `check`, piloted in `cumulocity-ui-toolkit` |
| 2 | Result file, git bundle, separate apply job, App tokens |
| 3 | Agent pack and reusable workflow (`triage`, `fix`) |
| 4 | Second pilot repository |
| 5 | Remaining playbooks: `feature`, `propose`, `review`, `migrate`, `setup` |
| 6 | Evaluation set and metrics |

## Layout

```
packages/workbench/   @cumulocity-iot/c8y-ui-workbench: MCP server that previews an app on the emulated tenant and proves regressions with e2e runs
packages/apply/       @cumulocity-iot/c8y-ui-apply: result.json, the agent's git bundle, the apply job's check and writes, and playbook resolution
pack/                 the agent pack: run prompt, playbooks triage and fix, roles, guardrail hooks (a Claude Code plugin, not published)
docs/usage.md         using the agent: playbooks, starting a run, the result, review and merge, an example
docs/decisions.md     decisions taken and why
docs/prove-regression.md  the rules of prove_regression
docs/result.md        result.json and the apply job
docs/discovery.md     the repository profile and its corrections in .c8y-agent/config.yml
docs/pack.md          the agent pack: playbooks, roles, hooks, and how a run starts
docs/workflow.md      the reusable workflow .github/workflows/run.yml: calling it, triggers, jobs, versions
docs/github-app.md    registering the GitHub App
docs/pilot-sessions.md  agent sessions on real issues, and what they changed
```

Next: the egress allowlist of the agent job.

## Versions

One version line for everything in this repository, released by semantic-release from conventional commits:

- The packages are published to GitHub Packages: `@cumulocity-iot/c8y-ui-workbench` and `@cumulocity-iot/c8y-ui-apply`.
- The tag `v<version>` versions the reusable workflow and the agent pack: `run.yml` installs the packages of the release at its own commit. From 1.0, a moving major tag lets repositories call `run.yml@v1`; while the version is 0.x, they pin an exact tag.

Development and release steps: [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[Apache-2.0](LICENSE)
