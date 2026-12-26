# `/flow` configuration

Your `/flow` settings live in your project, in `.agents/flow/`. This folder in the
plugin holds only the templates, the schema and this guide. Settings split in two:
team policy is committed and shared by everyone on the repo, and this machine's
credentials and overrides are never committed.

## The config triad

| File                                                      | Committed?       | Purpose                                                                                                         |
| --------------------------------------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------- |
| `.agents/flow/config.json`                                | yes              | Shared team defaults. Pure behavioral policy: stages, autonomy, gates, dispatch, and so on. Carries NO secrets. |
| `.agents/flow/config.local.json`                          | no (git ignores) | Per-machine secrets and overrides. Holds your tracker credentials plus any field you want to override locally.  |
| `.agents/flow/.gitignore`                                 | yes              | Written by flow. Makes git ignore `config.local.json` and the pause flag, `paused.json`.                        |
| `config.example.json`, `config.local.example.json` (here) | from the plugin  | The templates `/flow:init` fills in.                                                                            |

### Getting started

Run `/flow:init`. It writes both files for you. By hand:

```bash
node --experimental-strip-types "<flow-root>/scripts/config-files.ts" scaffold
# prints { "ok": true, "committed": "…/config.json", "local": "…/config.local.json", "localCreated": true, … }
# then edit config.local.json (created readable by you alone, never overwritten) and fill in your values
```

`scaffold` first does what `prepare` does: it creates the `.agents/flow/` folders, keeps
the local file out of git in each (a `.gitignore` in your checkout; in a worktree, the
main checkout's folder through the repo's `.git/info/exclude`, so it never blocks a
merge there), and asks git to prove it before you put a token in it. Then it creates
`config.local.json` at the exact `local` path it prints: in a git worktree that is the
main checkout's folder, not the one you are standing in.

Delete any block in `config.local.json` you do not need. If your host already
supplies tracker auth (for example through a connected MCP server or CLI
connection), you can omit `secrets.trackerToken` entirely and keep only the
account handle.

## Where the files live, and why

Plugin hosts replace a plugin's folder when they update it. Claude Code installs
each version into its own cache folder, so anything written inside the plugin is
left behind on the next update. Your settings therefore never live in the plugin.

The project is the one place that works everywhere:

- **It survives every update**, under DorkOS, Claude Code, or anything else.
- **Team policy can be committed** with the code it governs.
- **Each project keeps its own settings**, even when one flow install serves
  several projects (each names its own tracker team).
- **Scripts can find it** from the project folder alone. Claude Code's
  `${CLAUDE_PLUGIN_DATA}` is none of these: it is one folder per user shared by
  every project, it is never in the repo, and the shell commands a skill runs
  cannot see it.

`scripts/config-files.ts` is the one place that decides which files flow reads.
It looks in this order, and the first `config.json` wins:

1. **Your checkout's** `.agents/flow/`.
2. **The main checkout's** `.agents/flow/`, when you are in a linked git worktree.
3. **Inside the plugin** (settings from flow before 0.8.0): its own `config/`
   folder, or, right after a Claude Code update, the previous version's folder.
   Both files are read from the same folder. A folder whose settings were already
   moved to a project is skipped.

`config.local.json` is looked up the same way (1 then 2) on its own. If none of
these has a `config.json`, flow is not configured yet and `/flow` sends you to
`/flow:init`.

New files go where they are read from: `config.json` next to the one in use, or
in your current checkout for a fresh setup (it is committed, so it travels with
the branch); `config.local.json` next to the one in use, or in the main checkout.
It is ignored by git, so it would never reach a new worktree; in the main
checkout every worktree finds it.

### Moving settings out of the plugin

The first `/flow` or `/flow:init` after updating runs
`config-files.ts migrate`. It copies `config.local.json` byte for byte (readable
only by you) and then `config.json` into `.agents/flow/`, pointing the copy's
`$schema` at the published schema so your editor still checks it.

- **A plugin installed inside your project** (DorkOS installs at project scope)
  holds that project's settings, so they are copied without asking.
- **A plugin anywhere else** (Claude Code's plugin cache, a `--plugin-dir`
  checkout, a DorkOS install for your whole user) may serve several projects, so
  the settings in it may be another project's, tokens included. flow shows you the
  folder, tracker, team and workspace it found and asks whether they are this
  project's. Only a yes copies them (`migrate --confirm`). A no is remembered in a
  `DECLINED_BY` file in that folder, so this project is never asked again, and it is
  set up fresh with `/flow:init`. Until someone answers, flow does not use the
  settings at all: a scheduled run stops and says a person must run `/flow` to
  confirm, rather than act on another project's settings.

After a move, the old folder gets a `MIGRATED_TO` file naming your project, so
another project on the same install is never handed your settings; it is told
where they went and set up fresh. The copy never overwrites a file already in
`.agents/flow/`: if one differs, it stops and names both files, and flow keeps
reading the old ones until you decide. The old files are never deleted; delete
them yourself once no project needs them. Commit `.agents/flow/config.json` and
`.agents/flow/.gitignore`.

The same move, under the same question, carries a tracker adapter an older flow
generated into the plugin into `.agents/flow/adapters/<tracker>/` (see
[`tracker` names an adapter](#tracker-names-an-adapter-not-a-supported-product)).
Commit that folder too. An adapter holds no credentials, so it gets no
`MIGRATED_TO`: other projects on the same install are still offered it, each asked
for itself, and the question shows its name and first lines. A no is remembered in
the adapter folder's `DECLINED_BY`; if flow then has no adapter for this project,
its error names that folder, so you can copy it in if the answer was wrong.

To use settings that already moved in another project too, copy that project's
`.agents/flow/config.json` into this one (and write this machine's
`config.local.json`), or delete the folder's `MIGRATED_TO` file to be offered them
again. To be asked again after saying no, remove this project's line from
`DECLINED_BY`.

### The pause flag

`/flow:pause` writes `.agents/flow/paused.json` in the project's main checkout (the
same file from every worktree), and `/flow:resume` removes it. It is this machine's,
so the same `.gitignore` (or `info/exclude`) keeps it out of git. Every scheduled
tick, the tracker tick, `/flow continue` and `/flow auto` check it first and stop, so
it works under any scheduler and a plugin update cannot undo it. It is not a setting:
nothing in `config.json` turns it on. On DorkOS, when the schedule tools are
available, `/flow:pause` also switches this project's `flow-drain`, `flow-groom` and `flow-triage`
schedules off and records their ids in the flag (`hostSchedules`), so `/flow:resume`
switches back on exactly those.

## Precedence

When the engine resolves a config value, later layers override earlier ones:

```
environment variable  >  config.local.json  >  config.json  >  schema defaults
```

1. **Environment variables** (highest). The right place for secrets in CI or
   ephemeral environments where writing a file is undesirable. The engine reads
   `FLOW_`-prefixed variables (for example `FLOW_TRACKER_TOKEN`,
   `FLOW_TRACKER_ACCOUNT`), and they win over both files.
2. **`config.local.json`** (per-machine). Deep-merges over `config.json`. Use it
   for your credentials and for any local override (for example forcing
   `autonomy.default` to `manual` on your own machine).
3. **`config.json`** (committed). The shared team defaults.
4. **Schema defaults** (lowest). Every field has a resolved default declared in
   the schema, so any field absent from all of the above still resolves to a
   sensible value.

### How secrets and overrides coexist

The behavioral policy schema lists every key flow knows, so it flags unknown
keys: editors underline them, and flow's config check reports them as warnings
(it ignores them rather than rejecting the file). It deliberately contains no
credential fields, so the loader handles `config.local.json` in two parts:

- The `secrets` block is read out-of-band as adapter credentials. It is never
  passed through the policy schema, so it can hold whatever your tracker adapter
  needs.
- Every other key (for example `identity`, `autonomy`) deep-merges over
  `config.json` and is validated against the policy schema like the committed
  file.

## `tracker` names an adapter, not a supported product

`tracker` is a **slug**, not a fixed list. It names the adapter every stage skill
and command routes its tracker reads and writes through. So the value has exactly
one job: name a directory. It must be lowercase letters, digits and dashes,
starting with a letter (`^[a-z][a-z0-9-]*$`).

The default is `linear`, the **reference adapter shipped in this repo**
(`skills/linear-adapter/`). Any other value names an adapter `/flow:init`
generated for you: init picks the tracker with you, writes it into your project at
`.agents/flow/adapters/<tracker>/SKILL.md`, and does not finish until that adapter
passes the conformance harness. Commit it: it is your team's code. Setting
`tracker` to `github` or `jira` is therefore a setup step, not a request for
support that has to be added upstream.

`scripts/config-files.ts` decides which adapter is read, first found wins, and
prints it as `adapter.path`:

1. **Your project's**: `.agents/flow/adapters/<tracker>/SKILL.md` in this checkout,
   then in the main checkout when this is a git worktree. It may override a shipped
   adapter on purpose.
2. **Shipped**: `<flow-root>/skills/<tracker>-adapter/SKILL.md`, for a tracker flow
   ships an adapter for (`linear`).
3. **Legacy**: before 0.9.0, `/flow:init` wrote a generated adapter into the plugin's
   own `skills/` folder, where an update erased it. flow still reads one found there
   (or in the previous version's folder in Claude Code's plugin cache) until the first
   `/flow` moves it into the project, under the same rules as settings: without
   asking when the plugin is inside the project, only after a person confirms when it
   is somewhere several projects may share, and never at all by a headless run until
   someone has. Unlike settings, it is never locked to the first project that copies
   it.

Nothing loads the project's adapter as a harness skill (no harness reads
`.agents/flow/`); flow reads it by that path.

The slug is deliberately permissive for that reason. Before, this field was a
closed list containing only `linear` — so a tracker init had just recommended,
generated and verified could not be written into the config it was generated for,
and the only workaround was editing plugin source that the next plugin update
overwrote.

## Schema and editor validation

`config.json` references `config.schema.json` through its `$schema` key, which
gives editors inline validation and autocomplete for the behavioral policy. The
key is the schema's published URL
(`https://raw.githubusercontent.com/dork-labs/marketplace/main/plugins/flow/config/config.schema.json`),
because a path into the plugin would not resolve from your project and would name
one machine's install folder in a committed file. `/flow` itself checks the file
against the copy of the schema in the plugin you have installed.

`config.schema.json` is **generated**, not hand-written. The authoritative schema
is the engine's `config-schema.ts` (the Zod source of truth); the JSON Schema
artifact is produced from it. Never hand-edit `config.schema.json`. To change the
config shape, edit the Zod schema and regenerate the JSON Schema artifact.

The schema describes the file you write, not the config the loader resolves from
it: any field with a default may be left out, and takes that default. A
`config.json` written by an older flow therefore stays valid when a newer flow adds
a field. An unknown key doesn't make the file invalid either, except as below.
Flow ignores it at any depth and warns with its path, so a misspelled field isn't
dropped silently. Editors still underline it, because the schema lists every key
flow knows. The exceptions guard against a misspelled stricter setting falling
back to a looser default. An unknown key inside `gates.circuitBreaker`,
`involvement.calibration`, `autonomy` or `selfImprovement.selftest` stops the
load. Elsewhere, read commands keep working, and the action a block governs
refuses. Flow doesn't arm or open a PR while one sits directly in `gates` or
`involvement`, or in `land`, `pr`, `gates.review` or `review`. The drain, its
reviewer and a hand-off don't start a session while one sits directly in `drain`.
A self-improve run doesn't start while one sits directly in `selfImprovement` or
in `selfImprovement.retro`, and `flow intake` reads nothing while `intake` or
`connection.intake` holds one. `flow claim` and the drain claim nothing while one
sits directly in `ownership`, and `flow inbox` hands over no comments while one sits
directly in `comments`. An unknown key at the top level, such as a
misspelled block name, refuses all of these. A `//` note never does, at any depth.

`config.local.json` and its `.example` intentionally do not reference
`config.schema.json`: the `secrets` block lives outside the strict policy schema,
so pointing the local file at the schema would flag those fields as errors. The
policy fields you override there are still validated once the loader merges them
over `config.json`.

## The review rubric is a file, not a config value

Two blocks decide how much scrutiny a change gets on its way past a human, and
they are easy to confuse because both are called `review`:

| Block          | When it fires                          | What it controls                                                          |
| -------------- | -------------------------------------- | ------------------------------------------------------------------------- |
| `review`       | in VERIFY, **before** the PR is opened | The adversarial machine review: on/off, which PRs (`adversarialOn`: `deep-or-security` or `every-pr`), which rubric, how many reviewers. |
| `gates.review` | **after** a human approves             | The auto-merge ladder: CI, conflicts, re-approval.                        |

`review.rubric` (default `REVIEW.md`) is a **path to a file**, not the rubric
itself. It resolves against the repo root; outside a repo it resolves against the
current directory, and an absolute path is used as-is. Keeping the rubric in a file rather than in config is deliberate:
a rubric is prose that grows with the repo — its hard rules, its severity
calibration, the things its CI already enforces — and prose belongs in a file a
person edits and reviews, not in a JSON string. `/flow:init` scaffolds one from
`<flow-root>/templates/review-rubric.md` when the path does not exist yet, with
placeholder sections for you to fill in. If the file is missing at review time,
the reviewer still runs, on general review discipline alone; it degrades, it does
not block.

`review.reviewers` (default `1`) is how many independent reviewer agents each
review dispatches. Raise it for changes with a wide blast radius; every extra
reviewer costs another full read of the diff. Their findings are **pooled, not
polled**: any blocking finding blocks unless it is rebutted, so a second reviewer
who misses a defect never cancels out the one who found it.

## Model tiers are committed; model names are not

The `models` block is split down the same line as everything else here, and for
the same reason.

| Half              | Lives in            | Holds                                                                                                   |
| ----------------- | ------------------- | ------------------------------------------------------------------------------------------------------- |
| `models.tiers`    | `config.json`       | Which class of delegated work runs on which tier: `implementation`, `review`, `analysis`, `mechanical`. |
| `models.bindings` | `config.local.json` | Which real model each tier means **on this machine**: `workhorse` and `fast`.                           |

Tiers are roles, not models. `workhorse` means "the strong general-purpose model
this machine can reach"; `fast` means "the cheap quick one". Which models those
are depends on the machine, the harness, and what a vendor is shipping this
month — none of which belongs in a file everyone on the repo shares. So the
committed half names no model, and the plugin ships **no** default binding.
`/flow:init` asks you to rank the models your harness can reach and writes the
answer to `config.local.json`.

The defaults put the three judgment classes (`implementation`, `review`,
`analysis`) on `workhorse` and `mechanical` work — searches, scaffolds, renames,
log triage — on `fast`. Mechanical work has a checkable answer, so a cheaper
model that gets it wrong gets caught; a weak reviewer just misses things quietly.

Nothing here fails closed. A machine with only one model binds both tiers to it
and the policy becomes a no-op. A missing binding falls back to whatever model
your harness would have used anyway, and the run says that it did — a silent
fallback would look exactly like a policy that worked.

## The `drain` block

`drain` sets how `flow drain` runs several items at once. Every field has a
default, so a config that never mentions it keeps the one-item tick.

| Field                  | Type, default                                                    | Meaning                                                                        |
| ---------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `parallel`             | whole number ≥ 0, `0`                                            | Workers at once. `0`: the scheduled tick carries one item itself.              |
| `maxLoadPerCpu`        | number > 0, `1.5`                                                | No new session starts while the 1-minute load per CPU is at or above this.     |
| `maxLivePerAccount`    | whole number ≥ 1, `2`                                            | Sessions (worker or reviewer) on one account at once. Accounts with fewer get new work first. |
| `maxReviewRounds`      | whole number ≥ 1, `5`                                            | Review verdicts before an item parks for a person.                             |
| `warnMarginPct`        | number 0–50, `10`                                                | How close to a usage ceiling, in percent, counts as a warning.                 |
| `windDownGraceMinutes` | whole number ≥ 1, `20`                                           | How long a warned worker has to checkpoint before flow writes one for it.      |
| `stallAfterMinutes`    | whole number ≥ 10, `60`                                          | How long an item's session may show no progress before flow acts: a session that went away restarts once, a quiet one parks, and one waiting on you is listed as waiting. A single command that runs that long in silence (a long test suite) counts as quiet, so raise it if your work has those. Twice this long without a drain pass, `flow status` says nothing is watching the items. |
| `refreshStaleUsage`    | `true` or `false`, `true`                                        | Before giving out work, probe a Claude Code account whose weekly usage reading is stale, at most once an hour per account, and use it if the reading comes back fresh. Each probe spends a little of that account's 5-hour window. The main account (role `main`, `default`, or this computer's own sign-in) is never probed: a stale one waits until you use it or run `flow usage probe`. If the probe fails or the reading is still stale, the account gets no work. `false`: a stale account waits until it is used or you run `flow usage probe`. |
| `pollSeconds`          | whole number ≥ 10, `60`                                          | Seconds between passes when `flow drain` runs on its own.                      |
| `waitIfResetWithinMinutes` | whole number ≥ 0, `60`                                       | When an account's limit resets this soon, wait for it instead of moving the item. `0` never waits. |
| `modelFallback`        | `{ runtime: [model, ...] }`, `{}`                                | When only one model's allowance runs out, the models to continue on, in order (names from `models.bindings` or model ids). Empty: off. |
| `armAutoMerge`         | boolean, `false`                                                 | Whether flow arms the PRs the drain opens, once Security's check is green on each one's head. |
| `host`                 | `auto` \| `cli` \| `cmux` \| `dorkos`, `auto`                    | Where sessions start. About this machine: set it in `config.local.json`.       |
| `permissionMode`       | `default` \| `acceptEdits` \| `bypassPermissions`, `acceptEdits` | The mode sessions start in. About this machine: set it in `config.local.json`. `bypassPermissions` also needs a person's approval in DorkOS (Flow's **Allow unattended bypass**), for 30 days or until the settings change; without it, sessions start in `acceptEdits`. |

Which accounts the drain may use, and whether it moves an item to another account
by itself when one runs out, is not here: that is `handoff` in the machine's
`fleet.json`.

## The `land` block

`land` says what flow checks before it arms auto-merge on a pull request, how
it opens one, and whom it names on a PR it opens. Flow reads the checks (`preArm`,
`securityCheck`, `securityWorkflow` and `securityPaths`) and `openCommand` **only from the committed `config.json` on the repository's
default branch**, as GitHub names it, fetched fresh from `origin`; never from the
PR's branch, your working tree or `config.local.json`. A PR that changes them is
still held to the default branch's version, and opened by the default branch's
`openCommand`; its own takes effect once it merges. The two reviewer handles are account handles, so they go in
`config.local.json` like every other handle; flow reads them from this
machine's settings (`config.local.json` over `config.json`).

```jsonc
"land": {
  "preArm": [
    { "paths": ["apps/client/**"], "run": "bash scripts/ci/browser-tests.sh", "timeout": 20 },
    { "paths": ["apps/**"], "wait": "workflow", "workflow": "browser-shards.yml", "timeout": 45 }
  ],
  "openCommand": ["scripts/open-pr.sh", "--title", "{title}", "--body-file", "{bodyFile}"],
  "securityCheck": "pr-gates",
  "securityWorkflow": ".github/workflows/pr-gates.yml",
  "securityPaths": {
    "globs": ["apps/server/src/routes/**", ".github/**"],
    "pattern": null
  }
}
```

and in `config.local.json`:

```jsonc
"land": { "reviewer": "octocat", "securityPaths": { "reviewer": "acme/security" } }
```

| Field | Type, default | Meaning |
| --- | --- | --- |
| `preArm` | list, `[]` | Checks to run before arming, each only when the PR touches one of its `paths`. No entries: only the guard's own checks below. |
| `preArm[].paths` | globs | `**` any folders, `*` within one folder, `?` one character. Repo-relative: no leading `./` or `/`, no trailing `/`. Matched in any case, the way macOS's case-insensitive disk opens a path (`SRC/App.ts` for `src/app.ts`, `ß` for `ss`), and fullwidth letters too. |
| `preArm[].run` | command | The fallback for a repo without CI; prefer `wait: workflow` wherever there is CI. Runs in a fresh, clean checkout of the reviewed commit, made in a scratch repository that reads only your repository's objects (never the worker's worktree, its git config, attributes, filters or replace refs; removed afterwards). No shell: words split on spaces, quotes group them, and `; & \| < > $` or a backslash are refused. A minimal environment: a fixed PATH (node's own folder, then `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`, `/bin`, `/usr/sbin`, `/sbin`; call anything else by its absolute path), TMPDIR, TZ, TERM, the locale, `CI=true` and an empty scratch HOME, no tokens. The checkout has no installed dependencies, so a command that needs them is a committed script that installs them; list it as a security path. A non-zero exit refuses to arm, with the output in the message. |
| `preArm[].wait`, `.workflow` | `"workflow"`, a workflow file name | Dispatches `gh workflow run <workflow> --ref <pr-branch> -f sha=<reviewed commit> -f nonce=<random>` and waits for that one run. The workflow must take `sha` and `nonce` inputs, put the nonce in its `run-name`, and fail unless it checked out `sha`. |
| `preArm[].timeout` | minutes 1–360, `30` | How long the check may take before flow refuses. |
| `openCommand` | argv list, `null` | The repository's own pull request opener. Set: `flow pr` opens every PR through it and never runs `gh pr create`. See [Opening a PR the way the repo says](#opening-a-pr-the-way-the-repo-says). |
| `securityCheck` | check name, `pr-gates` | The check run that carries Security's sign-off. Flow arms a PR only when the newest check run with exactly this name on the PR's current head finished with `success`. Check runs only, never commit statuses. A green run on an older head does not count, so after a push the check must pass again. Flow only reads it, and never re-runs or sets it. `docs/security-label.mdx` has the details. |
| `securityWorkflow` | workflow file path, `.github/workflows/pr-gates.yml` | The workflow that reports `securityCheck`, as a path from the repository root: `.github/workflows/<file>.yml` or `.yaml`, no folders below it. Only a job of a GitHub Actions run of exactly this file counts, so a check an app reports can't be named here. The same check name from another workflow, or from another app, never counts; Flow prints one line for each such check run it skipped and journals them (`security.ignored`), without changing whether it arms. A path, not a workflow id or display name. Why to require it with a ruleset: `docs/security-label.mdx`, "What it proves". |
| `securityPaths.globs`, `.pattern` | globs, `[]`; a regular expression, `null` | This repo's security paths, matched as written and also in any case like the built-ins (the pattern with the `i` and `u` flags, or just `i`; write it in plain ASCII). Package manifests, lockfiles and `.agents/flow/config.json` always count, in any case, and `.github/workflows/**` and `.github/actions/**` do too while any `wait: workflow` entry exists. They decide whom a new PR names (`securityPaths.reviewer`) and what VERIFY's adversarial review covers. They no longer decide an arm. |
| `securityPaths.label` | label | Deprecated since 0.107.0, ignored. Flow reads no label for Security's sign-off. |
| `securityPaths.labelOn` | `"every-pr"` or `"security-paths"` | Deprecated since 0.107.0, ignored. |
| `headBoundGate` | `true` or `false` | Deprecated since 0.107.0, ignored. Security's check is always read at the current head. |
| `securityPaths.reviewer` | handle, `null` | Who flow names on a new PR that touches a security path (by the default branch's list), that flow means to arm, or when it cannot tell. Set it in `config.local.json`. |
| `reviewer` | handle, `null` | Who flow names on any other new PR. Set it in `config.local.json`. A handle is `user`, `@user` or `org/team`. |

### Opening a PR the way the repo says

Some repositories open every pull request with a script of their own, which
may add labels, cap open PRs, sign the body or turn on auto-merge.
`openCommand` names it, so flow uses it too. Update flow on every machine
before you set it: a flow older than 0.110.0 can't load a config that sets
`openCommand`, and stops. From this release, flow loads a config holding a land
key it doesn't know, with a warning, but won't arm or open a PR until flow is
updated.

```jsonc
"land": {
  "openCommand": ["scripts/open-pr.sh", "--title", "{title}", "--body-file", "{bodyFile}", "--base", "{base}"]
}
```

- **The command.** The first entry is a path from the repository root with at
  least one folder (`scripts/open-pr.sh`), never a bare command name: letters,
  digits and `. _ + - /`, no leading `-` or `/`, no `.` or `..` segment. A path
  must be a committed, executable file (mode 100755), the same as on the
  default branch, and neither a symlink nor reached through one. Flow checks
  only this file; the helpers it calls are the repo's concern. It runs the
  worktree's copy in place (so it finds those helpers), with no shell, in the
  item's worktree, for up to five minutes. A PR that changes its own opener is refused: open
  that one by hand, the way the repo says.
- **Placeholders.** Any later entry may hold `{title}`, `{bodyFile}` (a file
  holding the PR body), `{base}` (the default branch) and `{head}` (the work
  branch), alone or inside a word (`--base={base}`). Each is filled in once:
  a value is never read again for placeholders and never split into more
  arguments. Any other brace is refused. Where the opener takes it, prefer
  `--title={title}`: when an argument starts with `{title}`, `flow pr`
  refuses a title that starts with `-`, which an opener could read as an option.
- **The PR address.** Flow takes the first address of a pull request on this
  repository, on the forge's own host, in the command's output
  (`https://<host>/<owner>/<name>/pull/<n>`), then checks it against the
  forge's open PR for the branch. When that can't be listed, the printed PR's
  own head must be the reviewed commit. Another number, another head or no
  answer stops `flow pr`, and nothing is recorded.
- **What flow leaves to it.** `flow pr` skips flow's own cap (`pr.maxOpen`),
  never arms the PR, whatever `--arm` or `drain.armAutoMerge` say, and records
  whether the opener turned auto-merge on. `flow sweep` arms none of this
  repo's PRs: each comes back refused, `opener-owns-arm`. The drain only puts
  back an arm the opener turned on, or one flow itself took off for a review;
  it never arms a PR the opener left off, or one with no record of who opened
  it, and parks one the merge queue removed instead. `flow review --approve
  --by person` with `gates.review.mergeOnApproval` still arms through the
  guard; `--by reviewer-agent` is refused, `opener-owns-arm`. Flow still signs
  the body with its provenance line, which names the chat that did the work,
  so an opener should keep a signature already there.
- **When it fails.** A non-zero exit, a timeout or no PR address stops
  `flow pr`, with the command's output at the end of the message. Flow never
  opens the PR another way. Fix the opener and run `flow pr` again; if the
  opener did open one, flow finds and records it.
- **Known limit.** `flow prs --for`, `flow next` (`atPrCap`) and VERIFY's check
  before a new PR still count against `pr.maxOpen`, so set it to match the
  opener's own cap. There is no `{urgent}` placeholder yet, so an urgent (P0)
  item can't tell the opener to skip its cap.

Unset (`null`), flow opens the PR itself with `gh pr create`, under `pr.maxOpen`.
If flow can't read the default branch's config (after one more try at the
fetch), `flow pr` opens nothing, with or without an opener; a `land` setting
this flow doesn't know means the config is newer than flow: update flow.

When the default branch sets `openCommand`, the arm guard first refuses every
arm but `flow review --approve --by person` and the drain putting back an
opener's arm (`opener-owns-arm`), then checks the list below.

Before every arm (`flow pr --arm`, `flow sweep`, `flow review --approve` with
`gates.review.mergeOnApproval`, and the drain's re-arm), flow refuses when:

1. a required check failed or was cancelled. A check still running is fine:
   GitHub waits for it;
2. the PR's head is not the commit that was reviewed, or no full commit SHA was
   recorded;
3. the PR does not merge into the repository's default branch (`main`,
   `trunk`, whatever GitHub says it is), or flow can't read which that is. A
   stacked PR that targets its parent branch is refused until it targets the
   default;
4. the merge would not squash. With a merge queue on the default branch, its
   method must be squash, and flow arms with no method flag because the queue
   sets it. With no queue, the repository and its rulesets must allow squash,
   and flow arms with `--squash`. Settings it can't read refuse;
5. Security's check (`securityCheck`, default `pr-gates`) is not green on the
   PR's current head from its workflow (`securityWorkflow`, default
   `.github/workflows/pr-gates.yml`): the newest check run with exactly that
   name, from a run of exactly that workflow file, on the head commit must have
   finished with `success`. Never reported, or flow could not read it, refuses
   `security-check-missing`; reported only from other workflows or apps refuses
   `security-check-workflow-missing`; still running refuses
   `security-check-pending`; any other finish (failure, skipped, neutral,
   cancelled) refuses `security-check-failed`; a run read on a commit other than
   the head refuses `security-check-stale`. Because only the configured
   workflow's runs count, a second source of the same name no longer makes the
   read ambiguous; `security-check-ambiguous` is left for a forge that cannot
   tie a check to a workflow, and only a person clears that. A
   green run on an older head does not count. A red one is never sent to a
   worker as a CI failure. This holds for every PR and every arm, a person's
   `flow review --approve` included. These refusals clear on their own once
   Security signs off and the check goes green, so on a drain run
   `flow review --approve` hands the arm to the drain, which asks again each
   pass. Flow reads no label for this. Which sign-off makes the check pass is
   up to the repository: in DorkOS, `pr-gates` passes on the cloud Security
   lens's verdict or Security's signed review at the head;
6. a release freeze is on (`flow freeze on`);
7. it changes a workflow file or a local action (`.github/workflows/**`,
   `.github/actions/**`, Security's own workflow included), which refuses
   `workflow-changed`, or the forge can't give its whole file list, which
   refuses `files-unreadable`. Flow leaves it unarmed; arm it the way your repo says;
8. it comes from a fork;
9. it changes a dependency file (any built-in security path but flow's config)
   while another such PR into the default branch
   is in the merge queue or armed, or flow cannot read the queue to tell. A
   queued or armed PR with more than 100 changed files counts as one, and two
   arms at the same moment can still both see an empty queue. A queue flow can't
   read in full (over 100 entries, over 500 open PRs into the default branch, or a GitHub
   Enterprise Server too old to know merge queues) refuses every dependency PR;

and also when it is closed, a draft, labelled `hold`, `do-not-merge`, `wip` or
`blocked`, or a reviewer asked for changes. Then it runs the `preArm` entries
the PR touches, and refuses if one fails, then reads the PR and the freeze again
before it arms, and the merge settings with them. Only the drain runs `preArm` entries: `flow pr --arm` and
`flow review --approve` leave the arm to the drain when one applies. A red `security-review`, `security-gate` or `security-review-initialize` run sends no drain worker to fix it, and the drain doesn't arm while one is red, unless a later run of it succeeded. These are a guard rail for flow's own arms. The rules that hold for everyone belong on GitHub, in required checks and
rulesets.

## The `pr` block: the open-PR cap and stuck PRs

Committed team policy. Every field has a default:

```jsonc
"pr": { "maxOpen": 8, "staleDays": 3, "maxBehind": 20 }
```

| Field | Type, default | Meaning |
| --- | --- | --- |
| `maxOpen` | whole number, `8` | The most open pull requests the repository may have from its own branches (forks don't count). At the cap, `flow pr` and `/flow:verify` open no new one unless the item is urgent (P0), and the refusal names the PRs holding the slots; `flow next` says `atPrCap` and picks only urgent work. With `land.openCommand` set, `flow pr` leaves the cap to that opener; the rest still count against `maxOpen`. |
| `staleDays` | whole number, `3` | An open PR older than this many days is stuck: `flow prs`, groom and triage ask its owner to ship it, split it or close it. |
| `maxBehind` | whole number, `20` | An open PR more than this many commits behind its base is stuck the same way. |

**Where the count comes from.** Flow reads every open PR with one fixed, read-only
call: `gh pr list -R <owner/name> --state open --limit 1000 --json number,title,url,createdAt,author,headRefName,headRefOid,baseRefName,isDraft,labels,autoMergeRequest,isCrossRepository`.
Only PRs from the repository's own branches count. A PR from a fork never counts
toward `maxOpen`, never ties to an item, and isn't in `flow prs`.
The tracker snapshot carries no PR links, so a PR belongs to an item when the
item's identifier is a whole token of its branch name or title (`dor-12-fix` and
`Fix it (DOR-12)` are DOR-12's; `dor-123` is not). Flow names every branch it
makes after the identifier. A count that cannot be read counts as the cap: flow
opens nothing new rather than guess. A checkout with no GitHub `origin` has no cap.

**Work in progress counts open PRs.** An open item with an open PR counts toward
`autonomy.wipCap` until that PR merges or closes, whatever its tracker state or
claim label. Only an item still open in the tracker counts this way; a PR whose
item is closed still counts toward `maxOpen`.

**How far behind** is one `gh api repos/<owner/name>/compare/<base>...<head>` read
per PR, in `flow prs` only. A count that cannot be read flags the PR as stuck.

## The review route: `light`, QA and design

`review` also says which review steps a PR needs. Flow works it out from the
paths the PR touches (`flow pr` reports it as `route`; `flow sweep` reads it):

```jsonc
"review": {
  "designPaths": ["apps/client/**", "apps/site/**", "packages/ui/**", "docs/**"],
  "lightPaths": ["apps/client/src/locales/**"],
  "qaLabel": null
}
```

- **Security** is on every route. Nothing takes it off.
- **QA** is on unless the PR is `light`. It holds an arm only when `qaLabel`
  names the label your QA adds; with no label (the default), the sweep doesn't
  wait for one. A PR is `light` when every path it touches is a dependency
  manifest or lockfile, docs (`*.md`, `*.mdx`, `docs/`), a test, CI (`.github/`),
  or one of `lightPaths` (copy: string tables, content). Agent prose (`SKILL.md`,
  `AGENTS.md`, `CLAUDE.md`, `REVIEW.md`, `commands/`, `skills/`, `agents/`,
  `.claude/`, `.agents/`, `.dork/`) is behaviour, so it is never light, and so are
  dependency files that are code (`patches/`, `.pnpmfile.cjs`, `.yarn/releases/`,
  `.pnp.cjs`, `setup.py`, the Gradle and Maven wrappers). `package.json` counts as
  light although its `scripts` can run on install: that skips QA only. A light
  PR still gets Security's read, and flow still arms it only once Security's
  check (`land.securityCheck`) is green on its head.
- **Design** is on only when the PR touches `designPaths`. It runs at PR open,
  from the diff, alongside Security, and does not wait for QA. A copy-only PR under
  a design path is light with the design read on. The design read is a note:
  it never holds an arm.
- A file list the forge cannot give whole is never light, and turns design on
  whenever `designPaths` is set.

| Field | Type, default | Meaning |
| --- | --- | --- |
| `designPaths` | globs, `[]` | The paths that send a PR to the design step. Empty: no design step. |
| `lightPaths` | globs, `[]` | More copy paths that count as light, on top of the built-ins. |
| `qaLabel` | label or `null`, `null` | The label that says QA passed the PR's current head, for a repo whose QA signs off with one (say `qa-go`). `null`: the sweep never waits for a QA label. Flow only reads it. |
| `designLabel` | label | Deprecated since 0.107.0, ignored. The design read never holds an arm. |

**The sweep** (`flow sweep`, and every drain pass) arms each open PR that is
cleared but unarmed: every required check green and, only when its route has a
QA step (not `light`) and `qaLabel` is set, that label added by a person **after** the PR's current
head arrived: the PR's last force-push when it left that head, else the first
check suite a push to the PR's branch made for it. These are server times a
commit's own dates cannot move; a suite a workflow makes when a label is added
does not count; a head whose arrival flow cannot tell is not cleared. A label
from before a push covers an older commit; the reviewer reads the range-diff and
adds it back, which is how an OK carries over by diff. Flow never moves a label
itself. A cleared PR is armed only when the arm guard allows, at exactly that
head, so Security's check must be green there too; every other unarmed PR is
listed with why. Like
`flow pr`, it arms only when `drain.armAutoMerge` is on or you pass `--arm`;
otherwise it says what it would arm. It leaves `land.preArm` checks alone: a PR they apply to is
reported `pre-arm-deferred`.

## `selfImprovement`: how flow checks and records itself

This block is committed team policy. Every field has a default, so a config that
leaves it out gets exactly this:

```jsonc
"selfImprovement": {
  "journal": { "enabled": true, "maxBytes": 5000000, "keep": 3 },
  "retro": { "window": "7d", "maxItemsPerRun": 5, "project": null, "labels": [] },
  "selftest": { "liveBudgetUsd": 2.0 }
}
```

**`journal`** is a small record of how flow's runs go, one line per event, in
`.dork/flow/journal.jsonl` in the project's main checkout, so every worktree writes
one file. flow keeps that folder out of git through the repository's
`info/exclude`, never a committed file.

- It holds only short, fixed fields: which command ran and how it ended, stage
  changes, review verdicts, CI results, and the one-sentence notes agents write
  with `flow note`. It never holds comment bodies, prompts, diffs or tracker
  descriptions. Free text has tokens, email addresses and your home folder
  removed before it is written.
- When the file reaches `maxBytes` it is renamed `journal.1.jsonl`, older files
  move up one, and anything past `keep` is deleted.
- `enabled: false` turns every write off, `flow note` included. Put it in
  `config.local.json` to turn the journal off on your machine only.
- A journal that cannot be written (a full disk, a read-only folder) prints one
  warning and never fails the command that was writing it.

`flow journal tail` prints the newest lines; `flow journal record` adds a review,
CI or handoff event by hand.

**`retro`** is the periodic review of the journal: how far back it reads
(`window`, a number and `h`, `d` or `w`), the most tracker items one run may file
(`maxItemsPerRun`), and the project and extra labels those items get.

**`selftest.liveBudgetUsd`** is the most one run of the self-test's live tier may
spend, in US dollars.

## The `intake` block: where new work comes from

The configured team is always an intake source. `intake.sources` adds tracker
intake queues (`{"kind": "tracker", "id": "support-queue"}`, read by TRIAGE's Path C)
and GitHub repositories whose open issues triage captures
(`{"kind": "github", "repo": "owner/name", "labels": [], "limit": 30}`). It can name
team ids, so the list belongs in `config.local.json` beside `connection.team`. The older `connection.intake` queues read as tracker sources, with a
warning to move them. Last-read marks, the `flow intake` read and how issue text is
handled: [`../docs/intake.mdx`](../docs/intake.mdx).

## `groom`: bare labels the audit accepts, and when a Could expires

The backlog audit (`flow audit`, invariant GRM-12) fails any label without a
`family/` prefix, because flow cannot tell what a bare label means. When your team
keeps one on purpose, say a label mirrored from GitHub, list it:

```jsonc
"groom": { "unnamespacedLabels": ["cloud-contract"] }
```

Only the listed labels pass; every other bare label still fails. Each entry must
be a bare label: not empty, no `/`, no space at either end. The default is `[]`.

`couldExpiryDays` is how long a waiting Could (priority 4, in a backlog or
unstarted state, not claimed) may go untouched before the audit (GRM-16) asks the
groom to close it as canceled, with the comment "Closed after N days as a Could.
Reopen it if it matters." It takes a whole number of days above 0; the default is
`60`.

`neverExpireLabels` lists the labels that keep a Could open however old it is,
so security work ranked Could is never closed for being old. A name matches a
label without regard to case, whole or as a family's leaf (`security` matches
`Security` and `area/security`). The default is `["security",
"needs-security-design"]`; each name must be non-empty and listed once, and `[]`
lets every Could expire.

```jsonc
"groom": { "couldExpiryDays": 45, "neverExpireLabels": ["security", "legal"] }
```

## The work order: `dispatch.ladder`, `dispatch.orderKeys`, `projects`, `order`

`flow order` prints the work order: projects in rank, then issues best first,
each with the reasons for its place. It reads only tracker fields: priority,
state, labels, estimate, due date, blocking relations, and each project's
status, priority, target date and relations.

```jsonc
"dispatch": { "ladder": "v2", "orderKeys": ["dueDate", "projectRank", "unblocks", "size", "age"] },
"projects": { "startedCap": 6 },
"order": {
  "pinSetters": ["<tracker account id>"],
  "personLabel": "owner/someone",
  "views": { "issues": "<issue view id>", "projects": "<project view id>" },
  "maxWrites": 300
}
```

- `dispatch.ladder` is which list `flow next` picks from. `v1`, the default,
  is the older ranking, and only items labelled `agent/ready` count. `v2` picks
  from the work order. The open-PR cap, the WIP cap, readiness and the
  `agent/ready` label then only decide what may start now. An item they stop
  stays in the order, listed under `held` with the reason. An item with no
  estimate still ranks, last on size, and is not ready. When the best item the
  agent may start is not ready, `flow next` names it in `makeReady` and starts
  nothing below it: the drain readies it through triage, or parks it with a
  question (`agent/needs-input`), and only then moves on.
- `dispatch.orderKeys` orders items inside one band (pinned, Urgent, release
  gate, Must, Should, Could). The keys are `dueDate` (earliest first),
  `projectRank`, `unblocks` (more first), `type` (Bug, then Improvement, then
  Feature), `size` (smaller first) and `age` (older first). The issue number
  breaks the last tie. Each key may appear once. Urgent items skip
  `projectRank`.
- `projects.startedCap` is how many projects may be Started at once; the default
  is `6`. flow never changes a project's status. Over the cap, it names the
  lowest-ranked Started projects so a person can pause or finish one, and the
  audit (GRM-18) reports it with each Started project's flags. Projects
  with the `order.personLabel` label don't count toward the cap.
- Projects rank by, first to last: the `pin` label, priority (none last,
  flagged `needs a priority`), what waits on them, the estimates left on their
  open issues (an unsized issue counts as the largest size), then age. A
  project's target date never moves it and is never required; a real outside
  deadline goes on the issues as a due date. A project
  that waits on an unfinished project is flagged `can't start: waits on <P>`,
  its issues wait too, and the project in its way moves up to its place.
  `flow order --projects` prints only this list.
- `order.pinSetters` lists the tracker accounts allowed to add the `pin` label.
  The audit (GRM-17) flags a pin added by anyone else, and a pin with no comment
  starting `pin:` that says why. The default `[]` checks only the reason. A pin
  added from outside the team never counts, whatever this lists.
- `order.personLabel` is a `group/name` label, like `owner/someone`, for work a
  person keeps for themself. An item with it, or in a project with it, stays
  out of the agent order and is listed apart, under "Out of the agent order".
  It has no default: unset, nothing is kept out.
- `order.views.issues` and `order.views.projects` are the ids of two saved
  tracker views, ordered by hand (Linear: a custom view set to Manual order,
  with no grouping). `flow order --write-order` writes the order into them:
  the ranked issues the issue view shows, best first, and the Started then
  Planned projects. Anything else the view shows (a blocked item, one waiting
  for triage, a new one) goes after them, in the order it had. It moves only
  the items whose place changed, so a second run writes nothing.
  `flow order --check-order` reads both and exits 1 when either is out of
  order, naming the first item in the wrong place. Each run saves its result
  to `.dork/flow/order-views.json`, which `flow status` shows. Unset,
  both stop and say what to set. On Linear the order is the workspace-wide
  `sortOrder`, so writing it also moves the same issues and projects in every
  other view ordered by hand.
- Two things write the views: the hourly `flow-order` schedule and, under
  `dispatch.ladder: "v2"`, the drain after a pass that claimed work. A rule
  in your project's settings that allows `flow order --write-order` allows it
  for every session there. What limits the writes is flow itself: the
  adapter writes the position field and nothing else (on Linear, one of
  flow's fixed mutations, a `sortOrder`-only `issueUpdate` or
  `projectUpdate`), only for your team's issues and projects (another team's
  project in the view is left alone and never counts as out of order), and
  at most `order.maxWrites` a run, in batches of 10 with a one-second pause
  between them.
- `order.maxWrites` (default `300`, at most `1000`) is the most positions one
  write run changes. When the views need more, the run writes the first ones
  from the top, says how many are left ("Wrote 300 of 512 positions…"), saves
  that for `flow status`, and exits 1. Exit 1 here is not a failure: the
  views are not in order yet, and the next run writes the rest.

## `fleet`: the account setup reminder

When this computer has two or more accounts for one tool that flow could spend
(work, client and kept-out ones don't count) and none of them is in rotation, `flow status`, `flow fleet` and `flow next` end with one
line suggesting `flow accounts setup` (see `docs/use-all-your-accounts.mdx`). The
line never appears with `--json` and never changes an exit code.

```jsonc
"fleet": { "nudge": true }
```

Set `nudge` to `false` to turn the line off; the default is `true`. It is about
this machine, so `config.local.json` is a good home for it. flow has no
user-level config: outside a project nothing turns the line off, and it goes away
once setup is done. Which accounts flow may spend is not here: that is the
machine's `fleet.json`.

## Why `config.json` has no secrets

`config.json` is committed and shared, so it must stay free of tokens, API keys,
and account handles. The behavioral policy schema reflects this: identity
resolves at runtime (`agent: "auto"`, `reviewer: null`) rather than shipping a
real account, and there is no credential field anywhere in the committed config.
Anything secret or machine-specific belongs in `config.local.json` (gitignored)
or in a `FLOW_`-prefixed environment variable.

The same rule covers the **tracker-connection coordinates**. `connection.team`
(`key` + `id`) and `connection.workspace.slug` are non-secret, but they are
deployment-specific, so the committed default ships them as `null` placeholders —
a real team id in the shared template would re-hardcode the very agnosticism the
adapter is built to preserve. `/flow:init` discovers the real values and writes
them to `config.local.json`. Only `connection.transport` (which access path is
primary — `cli` or `mcp`) is shared policy and stays in the committed file. The
concrete tracker adapter reads all of these from config rather than naming a team
or workspace inline.
