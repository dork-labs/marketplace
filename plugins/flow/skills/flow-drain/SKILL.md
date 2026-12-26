---
name: flow-drain
display-name: /flow drain ready queue
description: Claim eligible Flow work and carry it to review; scheduled tick or terminal drain.
schedule:
  cron: "0 * * * *"
  timezone: America/Los_Angeles
  enabled: false
  max-runtime: 2h
  permissions: acceptEdits
  scope: project
  projectFile: .agents/flow/config.json
metadata:
  flow-needs:
    - 'Bash(node --experimental-strip-types "${CLAUDE_PLUGIN_ROOT}/scripts/config-files.ts")'
    - 'Bash(node --experimental-strip-types "${CLAUDE_PLUGIN_ROOT}/scripts/flow.ts" note --kind friction:*)'
    - 'Bash(node --experimental-strip-types "${CLAUDE_PLUGIN_ROOT}/scripts/flow.ts" next:*)'
    - 'Bash(node --experimental-strip-types "${CLAUDE_PLUGIN_ROOT}/scripts/flow.ts" prs:*)'
    - 'Bash(node --experimental-strip-types "${CLAUDE_PLUGIN_ROOT}/scripts/flow.ts" show:*)'
    - 'Bash(node --experimental-strip-types "${CLAUDE_PLUGIN_ROOT}/scripts/flow.ts" inbox --json)'
    - 'Bash(node --experimental-strip-types "${CLAUDE_PLUGIN_ROOT}/scripts/recovery.ts":*)'
    - 'Bash(node --experimental-strip-types "${CLAUDE_PLUGIN_ROOT}/scripts/involvement.ts":*)'
    - 'Bash(node --experimental-strip-types "${CLAUDE_PLUGIN_ROOT}/scripts/flow.ts" autonomy:*)'
    - 'Bash(git worktree list --porcelain)'
    - 'Read(${CLAUDE_PLUGIN_ROOT}/**)'
    - 'Read(.dork/flow/**)'
    - 'tracker:read'
---

`<flow-root>` is two folders above this file's `realpath`. `flow <verb>` means
`node --experimental-strip-types "<flow-root>/scripts/flow.ts" <verb>`.

Read [runtime fallbacks](../runtime-guide.md) first.
Scheduled runs and `/flow continue` stop after one tick; `/flow auto` uses **Auto**.
Schedules remain off until approved.

## One tick

**Refused tool:** `<flow-root>/skills/flow-drain/refused-tool.md`.

0. **Pause check, before anything else.** Run
   `node --experimental-strip-types "<flow-root>/scripts/config-files.ts"`. If the check cannot run or its output cannot be read, stop: never act without knowing
   whether flow is paused. When its
   `paused` is not `null`, report "flow is paused (since `<pausedAt>`); `/flow:resume`
   lifts it" and stop, touching nothing else. When it says `"ok": false`, report its
   first error and stop. Otherwise the tracker adapter is the `SKILL.md` at its
   `adapter.path` (inside it, `<flow-root>` means the output's `flowRoot`).
1. **Identity.** Resolve it once per tick with the adapter's `getCurrentUser`; never
   hand an oracle the literal `"auto"`. Re-read an item's state through the adapter
   before acting on it.
2. **Recovery.** Read `.dork/flow/flow-state.json`; drop records whose item is closed.
   For each `agent/claimed`, started, not `agent/needs-input` item, probe its worker and
   worktree and run `node --experimental-strip-types "<flow-root>/scripts/recovery.ts"`.
   `resume`: re-attach the worktree at HEAD and resume its `sessionId`. Otherwise act on
   its `kind` per `--help`. Skip runs with `drain`
   set: `flow drain` recovers its own.
2a. **Ships waiting on checks.** For each run with `shipWait` set:
   `flow review <id> --approve --by reviewer-agent --json`, never `--wait`. `"verdict":
   "pending"` or exit 4 (forge/tracker down): next tick. Other refusals or
   `armRefused`: `assignToHuman(item)`.
3. **Inbox.** Before claiming anything new, un-park answered `agent/needs-input` items:
   `flow inbox --json` only (never `getInbox`), acting as
   `<flow-root>/skills/tending-tracker/SKILL.md` says: resume with `--resume <sessionId>`.
3a. **Sweep.** `flow sweep --json`; report each unarmed PR's `detail`.
3b. **Land first.** `flow next --json`'s `land`: rebase, re-gate, answer review, push;
   skip it while it waits on a person.
4. **Dispatch.** Take `flow next --json`. A non-null `makeReady` comes first:
   `<flow-root>/skills/flow-drain/unready-top.md`. Then a scheduled firing with
   `drain.parallel` at 1 or more runs `flow drain --tick` and stops. Otherwise:
   - Empty `picked`: at `atPrCap` or `atWipCap`, offer no triage; at `atPrCap` name
     `prCap.holding` (or its `error`). `starved`: report "Queue starved:
     0 ready, <M> shapeable: run a triage pass?" and offer `/flow:triage` or stop. Else
     the queue is drained.
   - Otherwise provision `picked[0]`'s worktree and claim it:
     `node --experimental-strip-types "<flow-root>/scripts/flow.ts" claim <id> --session <session id> --worktree <path> --branch <branch> --json`
     (Claude Code and Codex supply `--session`).
   - Move stages with `flow stage <id> <stage> --json` up to its review gate (REVIEW),
     and past it only when the reviewer agent may answer it (`verifying-work` step 7).
     DONE is `flow done`, after the gate approved.
   - At each decision run `<flow-root>/scripts/involvement.ts` with `"stop"` from
     `flow autonomy --kind questions --json`; its `answeredBy` says who answers. A live
     terminal asks inline with `AskUserQuestion`, never a parked tracker comment.
   - At each stage boundary, if the item carries `agent/paused`: advance it no
     further, run `flow release <id> --to none --json`, leave the worktree, move on.

Stop at the review gate (unless the reviewer agent answered it) or a genuine question.

## Auto

Never on a scheduled firing: the scheduler repeats ticks itself.

1. **Pause check.** Run step 0 of `<flow-root>/skills/flow-drain/SKILL.md` (above).
   Stop whenever it says to stop.
2. **Start.** Write `.dork/flow/auto-run.json` (not `flow-state.json`) =
   `{ "active": true, "ready": <eligibleCount>, "shapeable": <shapeableCount>, "startedAt": "<ISO>", "pid": <pid>, "sessionId": "${CLAUDE_SESSION_ID}" }`,
   counts from `flow next --json`. If `sessionId` still reads as a `${…}` placeholder,
   say the drain will stop after each item.
3. **Each iteration.** **Pause check.** Run step 0 of
   `<flow-root>/skills/flow-drain/SKILL.md` again. Stop whenever it says to stop; then
   claim nothing more and keep the sentinel, `active` set to `false`. A pause with an
   `until` ends by itself, so delete the sentinel instead and say "paused until <until>;
   run `/flow auto` after that". Otherwise run one
   tick and write the new `ready` and `shapeable` counts.
4. End early with `<promise>ABORT</promise>`, cleanly with `<promise>PHASE_COMPLETE:auto</promise>`.
5. **Stop.** Drained or aborted: delete the sentinel.

`/flow:pause` halts every tick through the pause flag step 0 reads. A scheduler is
switched off where it is scheduled.
