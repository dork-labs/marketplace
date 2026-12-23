# Security gate

Status: **advisory, not enforced.** The checks run on every pull request and
merge-queue run, but no ruleset requires them and nothing waits on them: a PR
merges on the required checks in `CLAUDE.md` "CI". This page describes the
label-era gate as built. DorkOS Security retires it once this repo has the cloud
lens and a required `pr-gates`-style check (`CLAUDE.md` "CI").

Packages in this repo install into every user's DorkOS: hooks, commands,
skills, extensions and scripts agents run. A change to any of them needs
DorkOS Security's approval for that exact commit. The gate is ported from
dork-labs/dorkos at `dc0d70b316`, with Security's path list for this repo.
`security-gate.mjs` and its `security-label-at-head.test.mjs` are verbatim from dorkos at
`231e9798f4` (DOR-3710's wait, #3464, and its poll log, #3466). `security-label-at-head.mjs`
and `security-review-initialize.yml` are verbatim too. dorkos #5394 (`bbe91b58de`, moving the
verdict off `pull_request_target`) is ported: `security-verdict-target.mjs`, its test and
`security-review-request.yml` are verbatim, and the initializer is verbatim except that it has no
`issues: read` (dorkos's queue sign-off, which this repo doesn't have). `security-verdict.mjs`
differs in one function, `runVerdict`, which fails closed when its lists won't load and finds the
PR to judge through `security-verdict-target.mjs`. dorkos #5605 (the re-run step picks only the judged
PR's own `security-gate` run) is ported too: `security-gate-rerun.jq` and its test are verbatim. `security-gate.test.mjs` swaps
dorkos's path-list tests for this repo's, and `security-marketplace.test.mjs` is
this repo's own. Take later changes from dorkos rather than forking them here.

## What counts as a security path

`SECURITY_PATH_PATTERN` in `workflows/security-gate.yml` is the only list. In
short: **everything under `plugins/`, with no exemptions**: code, test folders, docs,
a plugin's README, CHANGELOG, LICENSE and NOTICE, and a file or symlink directly under
`plugins/`. A plugin PR that changes only a doc needs the label too.
Also: the catalog files; `.github`, `.agents`, `.dork`, `scripts`, `tools`; the root
`REVIEW.md` and `.mcp.json`; and `package.json`, lockfiles and npm config anywhere.
Agent config counts at any depth, inside `specs/` too: `.claude`, `.codex` and
`.opencode` (as a folder, or a symlink with that name), `opencode.json`, `CLAUDE.md`,
`AGENTS.md` and `GEMINI.md`. Only the whole name matches, so `MY-AGENTS.md` and
`.claude-plugin/` under `specs/` don't. A path with a `.`, `..` or empty segment always
counts. Both sides of a rename count.

**Don't bring back the test-folder exemption or the scan that guarded it.** This list
used to exempt test folders and root docs, and `security-manifest-paths.mjs` read each
plugin's files to take the exemption away from any test folder something pointed at.
Security's review of DOR-3713 (2026-11-03) replaced both, for three reasons:

- **It saved no labels.** `skills and manifests` made every change to a package that
  already declares a version raise it in `plugin.json` (now: add a change note inside the
  package, also a security path), so a plugin PR needed the label anyway. All seven packages here declare one, and none of the
  last 60 commits touching `plugins/` changed exempt paths alone. A brand-new package skips
  the bump, so one that adds only exempt files is the case that now costs a label.
- **It needed new spellings at every review.** Each adversarial pass found another way to
  reach a test folder or a root doc: symlinks, `${ROOT%/*}`, `dirname`, `"commands": "./"`,
  `;plugins/w`, a nested `node_modules`, a name that starts like another plugin's. The list
  of what it couldn't see kept growing.
- **It could wedge the gate.** It parsed any JSON a manifest named, from the base commit.
  A merged manifest that names a commented `tsconfig.json` would make it refuse every later
  PR, including the one that fixes it. That never happened on main, but nothing stopped it.

`/flow:self-test` also runs flow's `engine-tests/` through vitest when dev dependencies are
installed, so those were never only tests.

**What backs this up.** The `skills and manifests` check refuses a hook or MCP server
beyond the package's own scripts, any local `source` other than `./plugins/<name>`, and
every symlink under `plugins/`. It's what keeps a package inside its own folder, and this
list no longer reads manifests, so have Security read any loosening of it.

**When you review a plugin PR,** refuse any pointer from a plugin to files outside
`plugins/`: a manifest or script that references a path outside `plugins/`.

## How approval works

**While `SECURITY_APPROVAL_BOT_USER_ID` is `'0'` the gate runs label-at-head**
(Security and the PM, 2026-10-30). No App exists for this repo yet. Security
approves a head by adding `security-reviewed`. It counts only if a person added <!-- merge-wording-allow: describes the advisory gate's code -->
it after the last push; a new push voids it, and so does a `hold` label. Any
other id switches to App mode, where only a `security-review` status from that
bot passes. Garbage refuses. The job summary names the mode.

Two checks read that, and they are not the same:

- **`security-review`, a commit status, is the verdict.**
  `security-review-initialize.yml` (main's copy, checks out `refs/heads/main`,
  runs no PR code) writes it from main's lists on every push and label change:
  `success` for no security paths or a label that covers the head, `failure`
  otherwise, naming why. It also posts one on each merge group. It starts on
  `workflow_run`, when the PR's `security-review-request.yml` run finishes, and reads
  the PR live, so a late run still judges the newest head. Then it re-runs this
  PR's newest `security-gate` run on that head if it didn't pass, never another
  PR's run at the same commit (`security-gate-rerun.jq`). A PR into any branch but main
  isn't judged: its request run doesn't start, so it gets no new status, and one
  retargeted from main keeps its old one. A dispatch on it writes `failure`, "base
  is not main".
- **To judge a PR again with no push** (a missing or stale verdict, `security-gate`
  saying "verdict not yet written"):
  `gh workflow run security-review-initialize.yml -R dork-labs/marketplace -f pr=<number> -f sha=<head sha>`.
  It runs main's copy, judges nothing unless the PR's head is still that sha, and
  needs write access. A fork PR gets a verdict only this way.
- **`security-gate`, a workflow check, is what the queue enforces.** Its scripts
  come from the base commit and it never writes. Its YAML, with the lists and the
  mode, comes from the merge commit until the ruleset below pins it to main. On an
  open PR with nothing wrong except a
  label not yet added it **waits**: the check is green and the log says "Waiting
  for Security". A stale label, a bot's label or `hold` fail it at once. Once the labels
  it can see cover the head, a PR into main waits up to 90 seconds for a finished
  `security-review` on that head, newer than the last change to `security-reviewed`, <!-- merge-wording-allow -->
  `security-deep-reviewed` or `hold`, the last push, force push or base change, and the
  event that started this run. A fresh `success` passes, a fresh refusal fails, and if time runs out it
  fails and gives the dispatch above, then a rerun of `security-gate`. Each read during that wait logs a `security-review poll <n>:` line. In the
  merge queue it never waits, and every queued PR needs its label at its exact head.

So a green `security-gate` on an open PR doesn't mean reviewed. Read
`security-review`.

**`security-deep-reviewed`** is the second label dorkos's code asks for, added
the same way. A PR that adds, changes, renames or removes any workflow file, or
edits the gate's own files, needs it: a workflow with `statuses: write` can post
`security-review` itself, and in the queue the workflow file comes from the merge
commit. `SECURITY_DEEP_PATH_PATTERN` is this repo's P0 list (Security, 2026-11-03):
`.github/workflows/`, `.github/scripts/security-*` and `scripts/security-*`. So both
checks ask for the label: `security-review` won't say `success` without it, and
`security-gate` waits for it on an open PR and refuses without it in the queue,
whatever that status says. Only Security adds it.

Flow's arm guard reads this label only on a PR someone labelled `review:deep`. This gate
never reads `review:deep` and goes by the paths above, so flow can still arm a P0 PR that
has no `review:deep`, and this gate then refuses it.

**Known gaps:**

- Anyone with push can forge `security-review` from a workflow with
  `statuses: write`, and every agent here acts through one GitHub account, so a
  person-only label says who clicked, not who reviewed. Only the Security App
  closes this. **Never make `security-review` a required check while its source
  is GitHub Actions.** The check to require, after the live proof below, is
  `security-gate`.
- The P0 list is only as firm as the YAML it lives in. Until the ruleset below pins
  the workflow to main, a PR can edit its own copy of the list and so drop out of
  the deep label in the queue, as with every other list here.
- **No workflow may start on `pull_request_target`.** Since Dec 2, 2026 GitHub refuses
  to start it on a public repository unless an Actions policy allows it: every run
  ends in `startup_failure`, with no job and no reason. That is why no PR here got a
  `security-review` verdict from Dec 2 until this moved to `workflow_run`.
  `scripts/test-no-pull-request-target.sh`, in `script fixtures`, refuses a new one.
- A burst of label changes can still turn `security-gate` red until someone reruns it.
  A verdict run that started before the last label change can write its status just after
  that change, so it reads as fresh though it saw the old labels. It fails closed, and the
  window is a few seconds. The fix belongs in dorkos first.

## Turning it on (the owner)

This makes `security-gate` required, not `security-review`: anyone with write access
can forge that status.

1. Confirm the organization can use the ruleset rule **Require workflows to pass
   before merging**, and stop here if it can't. Add it as an **org** ruleset for this
   repo's `main` ("When the gate wedges" says why), on both `pull_request` and
   `merge_group`: source `dork-labs/marketplace`, path
   `.github/workflows/security-gate.yml`, ref `refs/heads/main`. Not a named
   status check: a PR could edit its own YAML to emit a passing job with that
   name. Start in Evaluate mode.
2. Remove any bypass from the `main` ruleset.
3. Prove it on GitHub (Security), in Evaluate mode:
   - one real security-path PR passes and one refuses, which shows the read-only
     token can read the timeline and the activity feed;
   - a throwaway PR whose YAML and script both `exit 0` still fails;
   - a real merge group with more than one entry is judged entry by entry.

   Dorkos's promotion doc also lists binding approvals to the original queued
   source SHA as unproven, and treats that as blocking. Carry that over.
4. Switch the rule to Active.
5. **Later, for App mode:** install the Security App on this repo and put its
   numeric bot user id in `SECURITY_APPROVAL_BOT_USER_ID`. dorkos's approval
   helper (`tools/security-approve/` there) is hard-wired to dork-labs/dorkos and
   its path list, so it needs a reviewed change first, or a tool of its own.

## When the gate wedges

What to do if a bad gate refuses every PR (Security, 2026-11-03).

**Today, while the gate isn't required:** a gate that refuses everything blocks nothing.
The fix queues normally.

**Once it's required, only the owner can unstick it:**

1. Set the **org** rule requiring `security-gate` to Evaluate. This is an owner setting,
   adds no bypass, and is one click to undo.
2. The fix merges through the queue with its labels and a read from Security or the deputy.
3. Set the rule back to Active. Security confirms it on one PR.

**Not the way out:** `gh pr merge --admin`, or any file or label that turns the gate off.

**After an incident:** a post in #dorkos naming the commit and who did what, a list of
everything that merged while the gate was bad, and Security re-reading those PRs.

**Why an org ruleset:** requiring `security-gate` must be an org rule. A repo ruleset can be
flipped by any agent's token, which holds the repo admin role through `repo`. An org rule
needs `admin:org`, which the agents' token on this Mac doesn't have (checked 2026-11-03).

## Bootstrap

The PR that adds the gate fails its own `security-gate` run, and a label can't
clear it: its base commit has no gate script yet, so the verifier fails closed.
`security-review-initialize.yml` judges a PR with main's copy, so a PR that changes
how it starts is judged by the old one: the PR that moved it off
`pull_request_target` got no `security-review` status of its own, because main's
copy still waited for an event GitHub no longer starts. That is expected. Its
fixtures run on the PR head in `script fixtures`. Don't add a head-source fallback
to clear it.
