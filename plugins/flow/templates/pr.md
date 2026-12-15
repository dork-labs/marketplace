<!--
  /flow PR template — the VERIFY stage fills this and opens/updates the PR at
  the human-review gate (spec §13, §5). The review gate is ALWAYS ON: VERIFY
  attaches the ProofShot-style evidence bundle, opens the PR, transitions the
  work item to the review state, assigns the human, and stops.

  Fill the {placeholders}; drop a row that genuinely does not apply (and say
  why). The "Proof of completion" section is load-bearing — a PR without it is
  not review-ready, and the "Adversarial review" row is never dropped: a review
  that was skipped or ran degraded has to say so where a human will read it.
  Tracker I/O (linking, assigning) flows through the tracker adapter, never a
  tracker string here.

  The optional `agent:provenance` line at the bottom is the machine-readable
  record of where this change came from — schema version, harness, surface,
  account, chat, and (under DorkOS) agent and space. Its
  shape is defined once, in docs/provenance.md; this template only carries it,
  and this PR-body stamp is the one place the signature is written ONCE PER RUN
  rather than per write. Emit only the fields
  the run actually determined and drop the line entirely when it determined none:
  an omitted field is honest, an invented one sends the next session chasing a
  worker that never existed. It is the one thing here a machine parses, so every
  value is JSON-escaped and any value that cannot be escaped safely is left out
  rather than shipped broken. Never an email address in any field — this body can
  be world-readable and permanent.
-->

## Summary

{1–3 sentences: what changed and why. Describe the user-facing outcome, not just
the diff.}

## Linked work item

{The 1:1 tracker anchor for this change, by identifier. ID-only back-link; the
filesystem (spec/ADR) holds the prose.

**Pick the form on purpose** — merge automation is diff-blind, so this line is
where "is the item finished?" is actually recorded:

- this PR **completes** the item → a closing form, e.g. `Closes PROJ-123`
- this PR is **partial** (one of several) → a non-closing form, e.g.
  `Refs PROJ-123`, and keep the identifier out of the PR title

On a partial PR, re-check the item's state after this merges: a branch name
carrying the identifier can close it even with a non-closing body reference.}

## Test / validation summary

| Check               | Result                                                  |
| ------------------- | ------------------------------------------------------- |
| Unit / integration  | {e.g. `pnpm test` — N passing}                          |
| Typecheck           | {`pnpm typecheck` — clean}                              |
| Lint                | {`pnpm lint` — clean}                                   |
| Acceptance criteria | {each of the work item's `## Validation criteria`, met} |
| Adversarial review  | {ran / skipped-by-config / degraded — rubric: `PATH`}   |

## Proof of completion

> Per the `evidence` config (spec §13). Attach what an interactive/CLI VERIFY run
> can produce; if a class resolved to no capture, say so rather than faking proof.

- **UI / visual:** {link to the annotated GIF (`gif_creator`, interactive) or the
  `apps/e2e` WebM (`recordVideo`, unattended) for the touched surface}
- **Temporal / flow:** {link to the recording for any multi-step behavior}
- **Logic:** {test-pass summary / the relevant `__tests__` run}
- **Gaps:** {any evidence class that could not be captured, and why — never invent
  proof}

## Left out

{One line per review finding below a Must that this PR does not fix. Never a
security finding in a public repository. None: drop this section.}

## Notes

{Assumptions logged during EXECUTE/VERIFY (the calibration trail, spec §5),
or anything the reviewer should weigh. The plan-approval gate is off
by default, so plan assumptions surface here at the review gate.}

---

🤖 Generated with [Claude Code](https://claude.com/claude-code)

<!-- Provenance: the line below ships `v` (always 2) plus `surface`, which any run can
     determine. Add `harness`, `account`, `chat` (`dork:chat:<id>`) and — in a DorkOS
     turn only — `agent` and `space`, if you actually determined them, in the order
     v, harness, surface, account, agent, chat, space. Those are the WHOLE wire format
     a PR body carries: `worktree`, `branch` and the worker id stay in flow-state.json —
     an absolute worktree path is /Users/<real name>/… and this body can be public forever,
     and the PR already shows its own branch.
     JSON-escape every value, and drop any field you cannot escape safely — this line
     is machine-parsed, so one stray quote invalidates all of it. Nothing to say? Delete
     the line rather than shipping empty placeholders. `account` is a short non-PII handle
     for the HARNESS account, never an email address and never the tracker account. In a
     PUBLIC repo: cut the chat id to 8 chars. Never add `host` or `turn` to a PR body:
     `host` is never a hostname, and its install reference is for private trackers
     only (a stock macOS hostname is Firstname-Lastname-MacBook-Pro.local). Never add
     `sessionId`, `resumeUrl` or `instanceId`: version 2 has none. Readers also
     accept the legacy `flow:provenance` name; emit `agent:provenance`. Full spec:
     docs/provenance.md. -->
<!-- agent:provenance {"v":2,"surface":"{surface}"} -->
