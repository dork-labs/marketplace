---
name: verifying-work
description: The /flow engine's VERIFY stage — trace recent work for correctness, run the verification gate, review a deep or security-path branch adversarially before its PR opens, gather proof-of-completion scaled to the change, attach it to the work item under a deliberately chosen closing or non-closing reference, and hand off to the human-review gate. Use when running /flow:verify or advancing a work item into the VERIFY stage.
---

# Verifying Work — the VERIFY stage

`<flow-root>` is two folders above this file's `realpath`. `flow <verb>` means
`node --experimental-strip-types "<flow-root>/scripts/flow.ts" <verb>`.

VERIFY proves, with evidence, the change does what the spec asked, then parks at
the review gate; it never declares the work done. Tracker writes
(`attachEvidence`, `assignToHuman`, `comment`, `transition`) go through the adapter at
`adapter.path`.

**In a `flow drain` run** (its worker brief says so), skip this skill's review and PR
steps: run `flow report <id> pushed` and stop; the supervisor takes it on.

## 1. Correctness trace

For each file and function changed since the base: what it does, its callers and
callees; trace the logic and fix what is wrong. It is your only self-review.

## 2. The verification gate

**No completion claim without fresh evidence:** run the proving command in this pass
and read its whole output. Scale to the change: tests (0 failures), lint, typecheck,
build. Check the VCS diff; never trust an agent's "success".

**A bug fix ships a proof test** (`proof-test.md` here), recorded before step 4 and
again after each fix commit.

## 3. Advisory review — only when `review.adversarial` is false

A fresh reviewer reads the diff against the task and the project's standards. Advisory: unfixed
findings become `## Left out` lines.

## 4. Adversarial review — before the PR exists

With `review.adversarial` true (the default): only a `review:deep` item or a diff touching
a security path (match `land.securityPaths` and `BUILTIN_SECURITY_GLOBS` in
`scripts/land/arm-decision.ts`), or all when `review.adversarialOn` is `every-pr`; else
skip it, saying so. No PR opens until it converges. Run it before the evidence.

- Dispatch `review.reviewers` (default 1) fresh reviewers, **never the agent that
  implemented the change, from its own context**.
- Each reviewer's model: the `review` class (Delegation Policy, `executing-specs`).
- Give each **the diff, the rubric and the intent**: the base/head SHAs; the
  `review.rubric` file (default `REVIEW.md`; relative to the repo root, else the
  current folder; absolute as is); the item's description or its `03-tasks.json` task;
  for a bug, its proof record. Never your account of what you did.
- **When the reviewer agent may ship** (`flow autonomy --kind ship --json` says
  `reviewer-agent`), the reviewer must be a session of its own, not a subagent here: a
  subagent shares this session, and only another session's verdict is token-bound. Start
  it with `flow report <id> review-launch --sha <head> --json`; it gets its own worktree
  and token and records its verdict with `flow report <id> verdict --token …`. Stay in the
  turn until that verdict lands (`review.verdict` in `.dork/flow/flow-state.json`); one
  written any other way does not count.
- Pool findings from all reviewers: **any blocking finding blocks unless rebutted.**
- **Converge:** fix what is justified, rebut in writing what is wrong, re-review the new
  diff, until a pass finds nothing blocking. Unfixed non-blocking findings become
  `## Left out` lines.
- Record each pass: `flow journal record review --item <id> --round <n> --sha7 <sha>
--verdict clean|changes`, with finding counts.
- A fix made here invalidates step 2: re-run the gate before step 5.

**Degradation.** Never review your own branch from your own context. The run report and
review-status line disclose each floor:

- **No rubric file:** resolve `review.rubric` to a path and check it first. If missing,
  review on general discipline (correctness, blast radius, data loss, secrets, tests),
  print
  `no rubric at <resolved path> — reviewing without one; run /flow:init to scaffold it`,
  and name the same resolved path in the evidence comment and review-status line.
- **`review.adversarial` false:** skip this step and say so.
- **No second agent:** review in a fresh context handed only the diff, rubric and
  intent, and record it ran degraded.

## 5. Proof of completion

Evidence is config-driven, never hand-picked: follow the `EvidencePlan` that
`selectEvidence` returns for the change `kind`, `liveSession` and the `evidence` block.

- **UI** (`kind: "ui"`): Playwright on the touched surface. `evidence.ui: "auto"` gives
  an annotated GIF (`gif_creator`) in a live session, a WebM (`recordVideo`) unattended;
  `"screenshot"` a still; `"off"` nothing.
- **Temporal:** `evidence.temporal` `"video"` (default), `"gif"` or `"off"`.
- **Logic:** `evidence.logic` `"test-summary"` (default), `"full-output"` or `"off"`.

v1 attaches links. A missing capture is a reported gap; never fake proof.

## 6. Attach the evidence and open the PR

Before a new PR, `flow prs --for <identifier>`; exit 5: open nothing, say why, stop.
Request its route's review steps (`docs/open-prs.mdx`). Every PR gets a fresh
`security-review` helper; its findings stay private.

`attachTo` (default `["pr", "tracker"]`) decides:

- **`"pr"`:** the bundle (test summary, recording links, the linked item) in a PR
  comment; the PR, new or updated, from `templates/pr.md` with its review-status line (gate ran,
  skipped or degraded; which rubric). Open it the way the repo says
  ([`land.openCommand`](../../config/CONFIG.md#opening-a-pr-the-way-the-repo-says) or
  its docs); never run a raw PR-create command yourself.
- **`"tracker"`:** `attachEvidence(item, evidence)` linking each artifact and the PR.

A `"none"` capture: say so.

### Provenance

The signature is defined in [`<flow-root>/docs/provenance.md`](../../docs/provenance.md);
do not redefine it here. Version 2 carries `harness`, `surface`, `account`, `chat`
and (DorkOS only) `agent` and `space`; never `host`, `turn` or `instanceId`. Emit `agent:provenance`, never the legacy name `flow:provenance`.

**The signature itself is per-write: every body written outward carries it, every
time.** The once-per-run cadence applies to **the PR-body stamp only**: its last line,
written here and not re-stamped on later pushes. The comment this stage posts
carries its own signature like any other outward write, beside the identity `marker`.
Add an `attachEvidence` link only for a resumable session URL.

It must be valid JSON (spec §6). With no provenance from EXECUTE, stamp what this
session knows (spec §5). If the repository is public, follow the spec's
public-repository rules: cut the chat id to 8 characters and omit `host`.

### Closing form

**Does this PR complete the item?** Merge automation is diff-blind.

- Yes: `Closes <identifier>` in the body.
- No: `Refs <identifier>`, and the identifier nowhere the tracker treats as closing,
  the title first.
- The branch name can close it too. After a partial PR merges, read the item's state;
  if automation closed it, `transition` it back to the remaining work's stage and say
  so. Recommend once turning off branch-name auto-close.

## 7. Hand off to the review gate

The review gate is always checked. VERIFY never advances to DONE.

1. `flow stage <id> review --checkpoint-file <f>`.
2. `flow autonomy --kind ship --json`. `answeredBy: person`: `assignToHuman(item)` and
   **stop**. Otherwise, when the launched reviewer recorded a clean verdict at the branch
   head: `flow review <id> --approve --by reviewer-agent --json`, never `--wait` (it
   outlives your command timeout). `"verdict": "pending"`: checks still running. Leave the
   item at the gate for the drain (`flow-drain` step 2a) only when `retryRecorded` is true
   and a scheduled drain or `/flow auto` will run; otherwise `assignToHuman(item)`. Any
   other refusal, `armRefused` or no clean verdict: `assignToHuman(item)`, stop.
3. REVIEW has no skill: never invent one, never approve without a clean check. After the
   PR merges, `/flow:done <issue>` closes the item.

No linked item or no tracker: skip the tracker steps and report the evidence inline.

**Calibration.** VERIFY is an execution stage: the ambiguous middle proceeds on the best
default and logs the assumption; the floor is still checked (`answeredBy`) via `needsInput`.
