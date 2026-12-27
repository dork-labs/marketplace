# DorkOS Marketplace

## What This Is

The official DorkOS marketplace repository — a catalog of packages (agents, plugins, skill-packs, adapters, shapes) that extend DorkOS. Currently at marketplace version 0.1.0, listing 6 packages in `.claude-plugin/marketplace.json`, all in `plugins/`. Serves as both the canonical regression fixture for the marketplace validator and the publication hub for DorkOS packages.

This repo is also the workspace for the `dork-os-marketing` agent, which handles DorkOS marketing tasks.

## What DorkOS Is

DorkOS is a workspace for people and agents: DMs, group DMs, channels and threads, where your agents join your team chat and take on real work. That is the category, not the lead. The canonical strategy is `../dorkos/meta/positioning-202610/00-overview.md`; where this section and that file disagree, that file wins.

**The message stack** (use it wherever a tagline or description of DorkOS is wanted):
1. **"You, Multiplied."** The tagline, hero surfaces only.
2. **"Build and run your business with an agent team."** The title and main headline.
3. **"Your agents join your team chat, take on real work, and build the custom tools your company runs on."** The supporting line.

**What sets us apart, always in this order:**
1. **Mini apps.** Ask for a tool your business needs, and your agents build it inside DorkOS. Today these are extensions an agent builds and a person approves; docs say "mini apps (the app calls them extensions)".
2. **Built for founders.** Not general purpose. Ready-made founder mini apps and goals are roadmap: say "coming" or leave them out.
3. **Ownership.** Your agents, tools, files and data stay yours, wherever they run.

**Who it is for:** the founder (primary), semi-technical, building a big or complex business mostly with agents; Kai (secondary), the developer running many agents across many projects.

**Manifesto line:** "Intelligence doesn't scale. Coordination does." (essays only, never a headline)

**Never in user-facing prose:**
- "mission control" or "cockpit". Say "the DorkOS app", "the app" or "one window".
- Retired framing: "operating system for AI agents", "one place for every AI agent you run", "Claude Code, Codex and OpenCode side by side" as the pitch, "local first" (say "ownership" or "yours"), "generative UI" (say "mini apps").
- "On your computer" or "open source" in a headline: DorkOS Cloud runs on our servers too. Plain factual notes (MIT license, install steps) are fine.
- Agents as "equals" or "peers", "equal accounts", "no human required", or agents running the place. "Co-workers" and "teammates" are fine.
- Discord as the DorkOS community. The community will be the DorkOS Community Space, which is not built yet: never claim it works or link to it.
- Anything that is not built yet as if it works. Runtimes (Claude Code, Codex, OpenCode) are a docs fact, never the headline.

**Related products:**
- **Loop** — a separate product, the autonomous improvement engine (github.com/dork-labs/loop)
- **Wing** — vision only, with no code yet; never market it as "coming soon"

**Key facts:**
- MIT licensed; runs on your own computer, with DorkOS Cloud as an optional hosted layer; telemetry is off unless you turn it on
- Runs Claude Code, Codex and OpenCode agents; speaks MCP
- Tech stack: TypeScript, React 19, Vite 6, Express, SQLite, Turborepo monorepo
- Website: https://dorkos.ai
- GitHub: https://github.com/dork-labs/dorkos
- npm: `dorkos`
- Contact: hey@dorkos.ai
- Creator: Dork Labs and its founder
- Current version: v0.98.0 (check `git tag` in the dorkos repo; this line goes stale)

## Repository Structure

```
marketplace/
├── CLAUDE.md                # This file
├── README.md                # Project overview
├── .claude-plugin/
│   ├── marketplace.json     # CC-standard marketplace index (all plugins listed)
│   └── dorkos.json          # DorkOS sidecar (type, layers, icon, pricing per plugin)
├── .claude/
│   ├── skills/<name>/       # This repo's entry points (/git-commit, /worktree-create, …)
│   └── hooks/               # Guards (git, process, admin merge)
├── .dork/
│   ├── agent.json           # Agent manifest for this project
│   ├── SOUL.md              # Agent personality traits
│   └── NOPE.md              # Agent safety boundaries
├── decisions/               # This repo's decision records, <YYMMDD-HHMMSS>-<slug>.md (dorkos ADR 0312 ids)
├── scripts/                 # Fixture-pinned guard and gate scripts (run by scripts-test.yml)
├── specs/<slug>/            # Design docs for a change: 01-ideation, 02-specification, 03-tasks.json
├── tools/schema-check/      # The `skills and manifests` gate
└── plugins/<name>/          # One folder per package; marketplace.json is the list
```

Anything a person or agent invokes by name in this repo is a skill in `.claude/skills/<name>/`, never a file in `.claude/commands/` (the older format). Name an entry point that replaces a command `area-verb` (`git-commit`, `worktree-create`); a colon is reserved for plugin skills such as `/flow:*`. This follows ADR-261213-003832 in the dorkos repo (DOR-2146).

## Package Types

| Type | Description | Examples |
|------|-------------|---------|
| **agent** | Full AI agent with persona, skills, tasks | none in the catalog yet |
| **plugin** | Claude Code extension with commands/hooks/UI | flow, safety-hooks |
| **skill-pack** | Bundles of reusable SKILL.md expertise files | writing-pack, marketplace-dev, ephemeral-infra |
| **adapter** | Integration bridge for external services | none in the catalog yet |
| **shape** | A bundle of packages, extensions, agents and schedules that sets DorkOS up for one job | linear-ops |

## Key Manifests

- **marketplace.json** — CC-standard registry. Lists all plugins with name, source path (`./plugins/<name>`), description, author, license, category, tags.
- **dorkos.json** — DorkOS sidecar (ADR-0236). Adds type, layers, icon, pricing, featured status per plugin.
- Each plugin has its own `.dork/manifest.json` and `.claude-plugin/plugin.json`.

## Validation

```bash
dorkos package validate       # Validates individual package manifests
dorkos marketplace validate   # Validates the full registry (CC compat + sidecar schema)
```

## CI

The first three checks below are required on `main`. Those three run on every pull request, every
merge-queue run (`merge_group`) and every push to `main`, with no `paths:` filter and no
job-level `if:`. That is what lets a
check be required: a required check that skips a PR, or never reports on the queue's run,
leaves the PR waiting forever. Keep it that way, or un-require the check first.

- `flow-tests.yml`, check **`flow plugin`** (required). Checks that
  `plugins/flow/config/config.schema.json` still matches the Zod schema it is generated from,
  then runs the flow plugin's typecheck, tests and format check. No other plugin has its own
  checks yet.
- `not-held.yml`, check **`not-held`** (not required yet; it becomes required through an
  organization ruleset pinned to main's copy). Fails while the PR carries `hold`,
  `do-not-merge`, `wip` or `blocked`, on `pull_request` and `merge_group`, so auto-merge at
  open can't merge a held PR. A hold is checked when the PR enters the queue and on every
  label change; one added while the PR is already queued may not take it out, so to stop a
  queued PR also turn auto-merge off (`gh pr merge --disable-auto <n>`) or remove it from the
  queue. It runs main's `scripts/not-held-check.sh` (fixtures:
  `scripts/test-not-held-check.sh`). `hold-reason.yml` (advisory) flags a held PR with no
  `hold:` comment.
- `schema-check.yml`, check **`skills and manifests`** (required). Repo-wide. Validates every
  plugin's `SKILL.md` frontmatter and `schedule:` blocks, plus the marketplace/sidecar/package
  manifests, against the real DorkOS Zod schemas, downloaded from the public dorkos repo at
  the commit pinned in `tools/schema-check/upstream.json`. It exists because DorkOS
  deliberately degrades a broken `schedule:` block to no schedule at all, so a one-character
  typo used to ship a scheduled task that silently never runs (DOR-1519). Read
  `tools/schema-check/README.md` before touching a schedule block or bumping the pin.
  It also fails when a package's `.dork/manifest.json`, `.claude-plugin/plugin.json` and
  root `package.json` versions disagree, or the manifest has a version and `plugin.json`
  has none; and when a versioned package's files changed without adding a change note, or a
  version moved other than as a release of the notes it deletes (`npm run check:bump`;
  README, "Change notes"). A package that declares no version is exempt; declaring one opts in.
  And it fails on a broad `allowed-tools` rule in any package: a bare `Bash`, `Write` or
  `Edit`, an MCP wildcard or a tool on a server the package doesn't ship, an `Edit` path
  outside the project or to a file that runs later (a dot-file, `package.json`), or a
  `Bash` wildcard on anything but the package's own script (README, "Allow rules"). It
  also fails on a hook or MCP server that runs anything but the package's own script
  (README, "Hooks and MCP servers").
- `scripts-test.yml`, check **`script fixtures`** (required). Runs the fixture suites for
  the four `.claude/hooks` guards (git, process, admin merge, PR create), the wrapper that
  makes those guards refuse rather than skip when node is missing, the worktree git wrapper,
  the security gate, `scripts/open-pr.sh`, and the `not-held` and `hold-reason` checks, plus `scripts/check-merge-wording.sh`, which fails on retired merge
  wording anywhere outside history (`scripts/merge-wording/allowlist.txt`).
- `pr-gates.yml`, check **`pr-gates`** (not required yet). Security's gate, ported from
  dorkos `contributing/ci.md` "Merging": it fails until Security has signed off at the PR's
  head, with either a signed review marker that verifies against main's
  `ci/security/allowed_signers`, or claude[bot]'s pass verdict comment for that exact head,
  read by main's `scripts/security-verdict-check.sh` (the `security-verdict` status is
  display only and never counts). Once the Claude GitHub App and the
  `CLAUDE_CODE_OAUTH_TOKEN` secret are on the repo, it becomes required through an
  **organization ruleset "Require workflows to pass" rule pinned to main's
  `.github/workflows/pr-gates.yml`**, never as a named status check: a PR could add its own
  job with that name. A pull request from
  another repository that changes CI, scripts, agent config, the catalog, any package under
  `plugins/`, a package manifest or a lockfile needs the signed review; the cloud verdict
  alone does not count for it. Dependabot PRs get no secrets, so no cloud review, and also
  wait for the signed review. A `security-reviewed` label is never a sign-off. It runs main's
  copy of `scripts/pr-gates-check.sh` (fixtures: `scripts/test-pr-gates-check.sh`).
- `move-released.yml`, on a push to `main` only (never a check on a pull request). Moves the
  `released` branch forward to the newest `main` commit where no package has a change note
  waiting and every versioned package that differs from `released` has a higher version. One
  job picks the commit with a read-only token; a second one, the only job here with
  `contents: write`, runs nothing from the repository and never forces. It never creates the
  branch: a person does that once (`tools/schema-check/README.md`, "The released branch").
- `claude-code-review.yml` and `security-verdict.yml`, the cloud Security lens. The review
  reads same-repository, non-draft PRs against main's `ci/security/review-lens.md` and can
  post one thing, a pass or fail verdict for the head, through main's `scripts/review-gh.sh`.
  `security-verdict.yml` (main's copy, on `workflow_run`) mirrors that comment as the
  display-only `security-verdict` status and re-runs `pr-gates` after a pass. A PR that edits
  `claude-code-review.yml` gets no review (the action refuses), so it waits for the signed
  review. Needs the Claude GitHub App and the `CLAUDE_CODE_OAUTH_TOKEN` secret.
- `security-gate.yml`, checks **`security-gate`** and **`security-review`** (advisory, not
  required). They still run, but nothing waits on them: a red one never holds a PR and
  needs no label, and PRs merge on the three required checks above. This follows dorkos
  `contributing/ci.md` "Merging": Security reads a PR at most once, never a rebase, and
  never asks for a hold. DorkOS Security (2026-12-22) retires this label-era gate once this
  repo has the cloud lens and a required `pr-gates`-style check with the dorkos hand-sign
  cases (Dependabot; outside PRs that touch workflows or manifests). `/flow`'s own arm
  guard already reads `pr-gates` green at the PR's head, not a label (Flow 0.107.0, #221).
  `.github/SECURITY-GATE.md` describes the label-era gate as built.

## Landing changes

- **One checkout, one writer.** Several agents work this repo at once. Make every code change
  in its own worktree (`/worktree-create <branch>`, from `origin/main`), never in the shared
  `main` checkout, and never create a worktree from inside one. The `working-in-worktrees`
  skill has the mechanics.
- **Nothing lands on `main` except through a pull request and the merge queue**, squash-merged.
  Never push to `main` directly; force pushes and deleting `main` are refused. The queue runs
  the required checks again on your PR on top of `main` and everything ahead of it, then
  merges. Being behind `main` blocks nothing, so never update a branch to satisfy a gate.
  Never admin-merge: `.claude/hooks/merge-guard.mjs` refuses the admin flag on `gh pr merge`
  and the other direct-merge spellings.
- **Add a change note to what you change.** Any change under `plugins/<name>/`, a README or
  doc included, adds `plugins/<name>/changelog/unreleased/<YYMMDD-HHMMSS>-<slug>.md` with
  `bump: patch` or `bump: minor` and the changelog bullets, and leaves every version and
  `CHANGELOG.md` alone. Never raise a version on a branch: the release sets it
  (`decisions/261223-055000-package-versions-are-set-at-release.md`). Format:
  `tools/schema-check/README.md`, "Change notes". `skills and manifests` fails the PR otherwise.
- **One release PR a day, when any package has notes.** In a fresh worktree from
  `origin/main`, run `npm run release:packages` in `tools/schema-check` (`-- --dry-run` first),
  commit, push, and open it with `scripts/open-pr.sh`. It raises each version, writes each
  `CHANGELOG.md` section and deletes the notes.
- **Merge only what is ready for people to run.** DorkOS installs a package from the tip of
  `main`, not from its last release. The release is what offers an update to an install that
  is already on the current version; a fresh install, or an update from an older version, gets
  everything merged so far, released or not. So holding a release does not hold back a change.
- **Never push to `released` by hand.** `move-released.yml` moves it forward after a release.
  There are three exceptions, all for a person and all in `tools/schema-check/README.md`, "The
  released branch": creating it once; when GitHub refuses the workflow's push over a workflow
  file, moving it forward to the exact SHA the `pick` job printed, never forced; and putting it
  back on `main` if something else moved it off. Nothing installs from it yet: the rule above
  holds until the catalog entries switch to it, and before they do, the workflow must have
  moved it across a change to `.github/workflows/` in a real run. To undo a release, revert on `main` and release a higher
  version (`decisions/261227-050209-released-branch-moves-by-content.md`).
- **Open a PR with `scripts/open-pr.sh`**, never a bare `gh pr create`
  (`.claude/hooks/pr-create-guard.mjs` refuses that, and the REST and GraphQL creates):
  `scripts/open-pr.sh -C <worktree> --title "<type>(<scope>): <summary>" --body-file <file>`.
  `-C` reads the branch from that worktree, like `git -C`, so no `cd` is needed; give
  `--body-file` an absolute path (a relative one is read from your current directory). Push the
  branch first; the script refuses a head that isn't pushed. It adds the provenance line,
  applies every label at creation and reads the PR back. Until main requires `not-held` and
  `pr-gates` (an organization ruleset pinned to main), it opens the PR without auto-merge,
  names the gate that isn't required yet, and prints the command to arm it by hand
  (`gh pr merge <n> -R dork-labs/marketplace --auto --squash --match-head-commit <head sha>`).
  **Arm it only once `pr-gates` is green at that head**, which means Security has signed off
  on it. The required checks don't include `pr-gates` yet, so a PR armed earlier merges
  unsigned. A review of your own is not a sign-off, and a new push needs a new one. To check:
  `scripts/pr-gates-check.sh signoff <n> <head sha>`.
  Once main requires both gates, the script turns on auto-merge at open, pinned to the head,
  so the PR joins the queue and merges by itself once the required checks pass.
  `--draft` and `--hold "<reason>"` open it without auto-merge; `--hold` also posts the
  `hold:` comment. `scripts/open-pr.sh --help` has the rest (fixtures:
  `scripts/test-open-pr.sh`). A conflicting PR gets no CI at all, so merge `main` into the
  branch before you expect any.
- **`hold`, `do-not-merge`, `wip` and `blocked` stop a PR.** The `not-held` check fails while
  any of them is on it, on the PR and in the queue, but it stops a merge only once main
  requires it. Until main requires `not-held` and `pr-gates` (an organization ruleset pinned
  to main), `scripts/open-pr.sh` opens every PR without auto-merge and prints the command to
  arm it by hand; after, it arms at open. A hold always carries a reason: a comment
  starting `hold:` saying why and who lifts it (the advisory `hold-reason` check flags one
  without). `gh pr merge <n> -R dork-labs/marketplace --auto --squash --match-head-commit <head sha>`
  is for a draft marked ready, a hold lifted, or a PR opened before the gates were required,
  by whoever did it, and only once `pr-gates` is green at that head.
- **A merged PR closes the Linear ticket it names** in its title or branch name, or after
  `Closes`, `Fixes` or `Resolves` anywhere in the body. Name a ticket that way only when
  the PR finishes it; for partial work, use a descriptive branch name and a bare id or
  `Refs DOR-123` in the body.
- **Team agents:** the Dork Labs `landing-prs` skill says who acts on a PR and when.
- **Tracker routing.** Work for this repo is tracked in Linear team DOR (the same team as
  dorkos), and an item that lands here carries the **`repo/marketplace`** label (group `repo`).
  An item with no `repo` label lands in dork-labs/dorkos. This repo is public: nothing from a
  private repo belongs in a commit, a PR body or an issue here.

## Related Resources

Paths assume the dorkos repo is checked out beside this one, as `../dorkos/`.

- **Core codebase:** `../dorkos/` — The DorkOS monorepo (apps, packages, services)
- **Meta docs:** `../dorkos/meta/` — Brand foundation, personas, value architecture, website copy
- **Decisions:** `../dorkos/decisions/` — Architecture Decision Records
- **Contributing:** `../dorkos/contributing/` — Internal dev guides
- **Research:** `../dorkos/research/` — 370+ research reports
- **Website:** `../dorkos/apps/site/` — Next.js 16 marketing site + Fumadocs docs
- **Docs content:** `../dorkos/docs/` — MDX documentation for the docs site

## Brand & Marketing Context

### Target Personas
- **Kai Nakamura** (Primary) — 28-35, senior full-stack / indie hacker. Ships daily, runs 10-20 agent sessions/week. Frustrated by session isolation, agents forgetting context, can't run overnight.
- **Priya Sharma** (Secondary) — 30-40, staff engineer / technical architect. Manages architecture across services. Frustrated by context-switching, no cross-client session visibility.
- **Ikechi** (Secondary) — non-developer founder who ships apps by directing agents; an operator, not a programmer.
- **Lil** (Horizon, not a launch target) — privacy-first non-technical professional.
- **Jordan Wells** (Anti-persona) — wants a hosted chat app. The line is operator mentality (won't own and run their own system), not technical skill.
- **AI-Native Dev Shop** (ICP) — 1-10 devs, bootstrapped/seed-stage, already paying for Claude Pro/Team API.

### Brand Voice
- Confident, technical, minimal, sharp, honest
- "Built by dorks. For dorks. Run by you."
- Embrace "dork" as someone who cares too much about something most people don't care about at all
- Pro-human positioning: agents augment developers, not replace them
- No enterprise jargon, no AI hype, no "revolutionary" language

### Key Pain Themes (from customer research)
1. Terminal Isolation — agents stuck in terminal, can't manage remotely
2. No Background/Scheduled Execution — can't run overnight, Mac sleep problem
3. Agent Communication — agents can't notify or coordinate with each other
4. Session Memory/Context Loss — agents forget everything between sessions
5. Trust and Transparency — safety concerns with autonomous execution
6. Self-Hosted/Open Source Identity — developers want control and privacy

### Competitive Position
DorkOS is NOT: an agent, a wrapper, a hosted service, a replacement for Claude Code.
DorkOS IS: the infrastructure layer that makes agents autonomous — the coordination system, not the intelligence.

### Website Creative Process
Uses "The Panel" — 5 advertising/design legends as creative agent personas (Ogilvy, Jobs, Godin, Ive, Wieden) to develop copy through structured rounds. Decisions documented in `../dorkos/meta/website-copy/decisions.md`.
