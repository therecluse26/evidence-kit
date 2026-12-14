# evidence-kit

Every pull request gets evidence that the change works, posted on the PR where
reviewers already are, without anyone checking out the branch. It is built for
coding agents running unattended, so there is no human approval step: the agent
records the evidence, reviews it itself, and posts it.

| Change | Evidence on the PR |
|---|---|
| UI behavior | Inline demo video, recorded headless, with captions, cursor, zoom and redactions |
| Visual / layout | Screenshots per breakpoint, or a Before / After table |
| Performance | A/B benchmark table: base vs. this branch, same machine, interleaved runs, p-value |
| Bug fix | The new test failing on the base commit and passing on this branch |
| CLI / API / migration / build | The command, its masked output and exit code |
| Docs only | "No evidence needed" with the reason |

All of it lands in one `## Evidence` comment, refreshed in place on every push.
The comment is written for a reviewer who has not read the code: a plain
verdict first ("**1 claim failed.** 2 claims are proven."), a table of claims
with their results (Proven / Failed / Not proven / Measured), and then one
short section per claim with the video or images and what they show. Commands,
output and statistics are collapsed under "Technical details". Claims and
reasons follow writing rules based on ASD-STE100 Simplified Technical English
(`skills/prove-pr/references/writing.md`), and evidence-kit warns about text
that breaks them.
A CI gate sets an `evidence` commit status you can make required.

Videos and images are uploaded with `gh --attach` to GitHub's own attachment
storage, so they play inline and cost no git storage. UI recording and
rendering use [open-capture](https://github.com/Shubhamsaboo/awesome-llm-apps/tree/main/plugins/open-capture),
pinned to one commit and fetched on first use.

## Install

As a Claude Code plugin (skill, hooks and the open-capture MCP server):

```
/plugin marketplace add therecluse26/evidence-kit
/plugin install evidence-kit@evidence-kit
```

Or locally: `claude --plugin-dir /path/to/evidence-kit`.

The CLI works on its own too, for any agent or a plain CI job:

```bash
npm install -g github:therecluse26/evidence-kit   # provides `evidence-kit`
```

Requirements: Node 22+, git, GitHub CLI 2.99+ (for `--attach`), ffmpeg for
video, and Playwright with Chromium for UI capture. Recordings use the repo's
own Playwright when it has one; `evidence-kit ui install` installs the Chromium
that matches it (after the repo's dependencies are installed), or a separate
Playwright when the repo has none. `evidence-kit doctor` checks all of it.

## Set up a repository

```bash
evidence-kit init --ci                # add --with-agent for the unattended agent workflow
```

This writes, without overwriting anything already there (`--force` does):

- `.evidence.json`, and `.evidence/` in `.gitignore`;
- `.claude/settings.json` with `extraKnownMarketplaces` and `enabledPlugins`,
  so Claude Code offers to install the plugin for everyone who opens the repo
  (merged into an existing file; an explicit `false` for the plugin is kept);
- the pull request evidence rule (`templates/CLAUDE.md.snippet`) in a marked
  section of `AGENTS.md`, so other agents follow it too. Claude Code reads
  `CLAUDE.md`: put `@AGENTS.md` in it, or paste the snippet there;
- with `--ci`, `.github/workflows/evidence-gate.yml`; with `--with-agent`,
  `.github/workflows/evidence-agent.yml`.

Then:

1. Edit `.evidence.json`: base branch, `setup` (e.g. `npm ci`), `test`
   command, how to start the app for UI evidence, and any named benchmarks.
2. Commit it all to the default branch. The gate reads its settings from the
   default branch's `.evidence.json`.
3. Create the `no-evidence` label (`gh label create no-evidence`), used to
   skip the gate on a PR.
4. Once the gate has run on one PR, require the `evidence` status in a ruleset
   or branch protection. Require the status, not the `evidence-gate / gate`
   job: the job passes whenever it could write the status, and the status is
   what flips to green when evidence is posted. GitHub only lists a status as
   selectable after it has reported once.

A repo with `.evidence.json` is opted in: the plugin's hook blocks
`gh pr create` until the branch has evidence for its current commit.

## How the agent uses it

The `prove-pr` skill drives this; by hand it looks like:

```bash
evidence-kit classify                       # what kind of evidence does this diff need?

evidence-kit ui record --flow .evidence/flows/filters.mjs --url http://localhost:3000/projects \
  --claim "Choosing Archived shows only archived projects" --files src/StatusFilter.tsx
evidence-kit set <id> --status PROVEN --reason "final frame shows only archived projects"

evidence-kit bench --claim "Export of 100k rows is ≥20% faster" \
  --cmd "node bench/export.mjs 100000" --expect lower --min-change 20 --runs 12

evidence-kit regress --claim "Empty CSV no longer crashes (#412)" --tests tests/empty-csv.test.ts

evidence-kit run --kind cli --claim "--format csv prints a header" --expect-output "^id,name" -- \
  ./bin/tool export --format csv --limit 3

gh pr create --fill
evidence-kit post
```

Run `evidence-kit --help` for every option. A UI flow is a small module:

```js
export default async function flow(page, h) {
  await h.redact("#account-email");
  h.caption("Pick Archived in the Status filter.");
  await page.getByLabel("Status").selectOption("archived");
  await h.highlight('[data-testid="results-count"]');
  await h.hold(1200);
}
```

## Running unattended

`templates/workflows/evidence-agent.yml` (installed by `init --with-agent`) is
an example job that runs Claude Code headless on each non-draft PR with this
plugin, records the evidence and posts it. It needs two secrets.

The first one signs in Claude Code. Set one of these:

- `CLAUDE_CODE_OAUTH_TOKEN` uses a Claude subscription (Pro, Max, Ultra, Team
  or Enterprise) in place of API billing. Make it with `claude setup-token` on
  your own computer. It lasts one year. Runs share the plan's usage limits with
  your own Claude Code use, so many PRs at once can use up a large part of the
  weekly limit. The token belongs to the person who made it, so for a shared or
  organization setup, use an API key.
- `ANTHROPIC_API_KEY` from the Claude Console. Runs are billed at API prices.

If both are set, the job uses the subscription token. It passes only one of
them to Claude Code, because in a headless run an API key wins over a
subscription token.

The second secret is for posting:

- `EVIDENCE_GH_TOKEN`, a personal access token used for posting. GitHub's
  attachment upload accepts OAuth logins and personal access tokens (classic
  or fine-grained) and rejects the Actions `GITHUB_TOKEN` and other GitHub App
  installation tokens. Ideally the token belongs to a dedicated bot account
  added to the repo as a collaborator with Write access. A fine-grained token
  needs Contents, Pull requests and Issues read/write on the repo. With a
  token that cannot attach, `post` still posts all text evidence and marks the
  media as not attached.

Adapt its commented "App dependencies and services" step for whatever the app
needs (its dependencies, a database, seed data), and `.evidence.json` → `app`
for how the agent starts the app itself. Keep the dependencies before the
Browser step, so the browser matches the repo's own Playwright. The job needs gh 2.99+ for `--attach` and upgrades gh if the
runner's copy is older.

The gate itself only needs the built-in `GITHUB_TOKEN`. It reads its settings
from the default branch's `.evidence.json`, so a PR cannot loosen its own gate.

## What it will not do

- Fake a result. Benchmarks, regression checks and transcripts get their status
  from the run; videos and screenshots stay NOT-EVIDENCED until the agent has
  looked at the preview frames and marked them.
- Commit media. Recordings live in `.evidence/` (gitignored) until posted.
- Start your app. The agent starts it from `.evidence.json` → `app`; if the app
  cannot run in that environment, UI claims are reported as NOT-EVIDENCED.

## Layout

```
.claude-plugin/   plugin and marketplace manifests
.mcp.json         open-capture MCP server (pinned checkout)
bin/              evidence-kit CLI, open-capture MCP launcher
lib/              capture, benchmark, regression, rendering, posting, gate
hooks/            session note, gh pr create gate, post-push reminder
skills/prove-pr/  the agent workflow and per-kind references
templates/        .evidence.json, agent rule snippet, flow example, workflows
tests/            node --test suites (npm test)
```

## License

MIT
