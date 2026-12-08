# The agent pack

The agent pack is what the agent runs with: the run prompt, the built-in playbooks, the roles, and the guardrail hooks. It lives in [`pack/`](../pack), is versioned by the repository's tag `v<version>`, and is not published as a package: the reusable workflow checks out this repository at its own commit (`job.workflow_sha`) and loads the pack from there (D18).

```
pack/
  .claude-plugin/plugin.json   the Claude Code plugin "c8y-ui-agent": roles and hooks
  run.md                       the run prompt: task, trust, roles, tools, evidence, commits, result.json
  playbooks/triage.md          built-in playbooks: frontmatter, then the steps
  playbooks/fix.md
  agents/developer.md          role c8y-ui-agent:developer
  agents/verifier.md           role c8y-ui-agent:verifier
  hooks/hooks.json             PreToolUse: hooks/guard.mjs; PostToolUse and PostToolUseFailure: hooks/clock.mjs
  hooks/guard.mjs
  hooks/clock.mjs
```

## Playbooks

A playbook is one Markdown file: optional YAML frontmatter, then the instructions.

| Field | Default | Meaning |
|---|---|---|
| `description` | Required, except with `extends` | When to use the playbook |
| `name` | The file name | The command (`@c8y-ui-agent <name>`) and the label (`agent:<name>`): lowercase letters, digits, hyphens |
| `extends` | None | `builtin`: add the body to the built-in playbook of the same name, as "Repository rules"; the fields set here replace the built-in's |
| `evidence` | `observed` | The minimum evidence: `static`, `observed`, or `regression` |
| `result` | `pull-request` | `pull-request` or `comment` (the status comment only) |
| `gate` | `none` | Only `none` so far |

`gate: plan`, `gate: choice`, `result: review`, and `models` come with the playbooks that need them (phase 5); until then they are errors, not ignored.

Resolution, by `c8y-ui-apply playbooks` and `c8y-ui-apply playbook <name>` (packages/apply/src/playbook.ts):

- The built-in playbooks are `pack/playbooks/*.md`. Each sets `description`, `evidence`, and `result`.
- The repository's are the regular `.md` files of `.c8y-agent/playbooks/` in a checkout of the default branch; symbolic links are skipped. A file with a built-in's name must set `extends: builtin`: replacing a built-in is not supported yet. Two files with the same name are an error.
- `playbooks` in `.c8y-agent/config.yml` switches playbooks off: `playbooks: { triage: false }`. A name that is no playbook is reported.
- A repository file with errors is left out, and `playbooks` lists the error; `playbook <name>` fails with it. An invalid `config.yml` fails both.
- `c8y-ui-apply playbook <name> --prompt <file>` writes the run's system prompt: `run.md`, then the playbook's name, description, evidence, result, and body. Its step outputs `evidence` and `result` come from the default branch, not from the agent (D16): the apply job's `check --playbook-result comment` rejects a pull request from a playbook such as `triage`. The apply job uses the evidence level for one thing (`--playbook-evidence`): above `static`, a pull request shows the agent's e2e runs first, or says that the result names none ([result.md](result.md#the-e2e-block), D24). The level itself is not checked by code yet: `prove_regression`'s verdict reaches the apply job only through the agent's `result.json`.

## Roles

| Role | Where | Changes code | Model |
|---|---|---|---|
| Orchestrator | The main session: `run.md` and the playbook as appended system prompt | No | The workflow's `--model` |
| Developer | `c8y-ui-agent:developer` | Yes: code, tests, local commits | The orchestrator's (`inherit`) |
| Verifier | `c8y-ui-agent:verifier` | No: read tools, the shell for checks, the workbench without `prove_regression` | `sonnet` |

The orchestrator runs `prove_regression` itself and gives the verifier the base commit, the acceptance criteria, the verdict, and its own observations (what it reproduced, and how), never the developer's report. The verifier has no edit tools; the shell is not restricted, so "does not change files" is an instruction.

Two rules of the roles come from tests that read a page during an animation (#35). A check that reads the page once (an accessibility scan, a measured size) runs on the resting state, and a value that changes between runs is a timing problem of the test: the developer fixes the wait, not the product code, and allows no finding for it. A workaround for a cause that other tests share goes into the shared helper, not into one test. The verifier reports a change that misses either rule.

## Hooks

`hooks/guard.mjs` runs before every `Bash`, `Edit`, `Write`, `MultiEdit`, and `NotebookEdit` call and denies, with the reason for the agent:

- `git push`, changes to git remotes (`git remote add|set-url|…`, `git config remote.*`, `git config url.*`), `git pull`, `git merge`, and the GitHub CLI `gh`: the apply job writes to GitHub, and rejects merge commits.
- `git add` or `git stage` with `-A`, `.`, `--all`, `:/`, or `*`: builds and previews leave output in the checkout (`dist/`), so the agent stages files by name.
- Edits of `.github/` and `.c8y-agent/` at the checkout's root, and of agent instructions at any depth (`.claude/`, `AGENTS.md`, `CLAUDE.md`, `CLAUDE.local.md`, `.mcp.json`), case-insensitive. The root is Claude Code's project directory (`CLAUDE_PROJECT_DIR`), whatever directory the agent is in. Files outside the checkout, such as `result.json`, are allowed.

These are some of the changes the apply job rejects, not all: it also checks `.npmrc`, lockfiles, the `protect` list, and more ([result.md](result.md)).

`hooks/clock.mjs` runs after every tool call, also a failed one (`PostToolUseFailure`), because near the deadline the agent often runs failing tests. From 20 minutes before the deadline in `C8Y_UI_AGENT_DEADLINE` (set by the workflow, [workflow.md](workflow.md#the-agent-job)), it adds the minutes left to the agent's context: start no new round, commit what is done, write `result.json`; from 8 minutes, write it now. Subagents get it too, and are told to commit and report back. Without the variable it says nothing. A tool call that runs past the deadline, such as a long `check`, gets no notice in time, so `run.md` asks the agent to check the time before long steps.

The guard splits a shell command line into simple commands at `;`, `&`, `&&`, `|`, `||`, newlines, parentheses, backticks, and `$(`, outside quotes, and skips here-documents, so a commit message that mentions `git push` is not a command. It reads past variable assignments and wrappers with their options (`env`, `sudo`, `timeout`, `nice`, `xargs`, …). It prevents mistakes that would cost the run; it is not a security boundary. The agent can reach the same effects another way (a script, an alias), and the security model does not depend on it: the agent job holds no credential, and the apply job checks every result (D2).

## A run

The reusable workflow ([workflow.md](workflow.md)) prepares a run directory outside the checkout and starts Claude Code in the checkout, with the pack and the repository's skills as plugins:

```
<run>/system.md          run.md and the playbook, from c8y-ui-apply playbook in the context job
<run>/context/issue.md   the issue thread, from the context job
<run>/context/pull-request.md  the agent branch's open pull request: body, review threads, reviews, conversation
<run>/context/request.md the words after the command, if a comment, review, or review comment started the run
<run>/profile.json       c8y-ui-workbench profile
<run>/mcp.json           the servers c8y-ui-workbench and c8y-web-sdk-knowledge
<run>/result.json        written by the agent
```

The task message is plain text with the seven fields that `run.md` describes: playbook, issue, pull request (`#<n>` or `none`), base, run directory, rounds, deadline (UTC). `run.md`'s E2E runs section asks for an e2e run of every app the pull request changes before the result, with the repository's own e2e command when `check` cannot run, and for one `e2e` entry per app in `result.json`: the apply job shows them first in the pull request and the status comment ([result.md](result.md#the-e2e-block)). `run.md`'s Out of time section tells the agent to plan for the deadline and, near it, to commit what is done and write a draft result with what is left: a run without `result.json` is lost. The issue thread and the pull request are never in the prompt: they are files that `run.md` marks as untrusted. With a pull request, `run.md`'s Rework rounds apply: the agent checks each review point against the code, answers points about the pull request itself with facts and leaves the decision to the maintainers, and answers in the review threads through `replies`. `mcp.json` names the servers as the verifier's tool list expects. `c8y-ui-apply` is on the `PATH`, for `validate`.
