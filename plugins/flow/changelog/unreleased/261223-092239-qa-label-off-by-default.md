---
bump: minor
---

- Flow no longer waits for a QA label by default. `review.qaLabel` now defaults to none, so the sweep arms a cleared PR on its required checks and Security's check alone. If your QA signs off with a label, or you relied on the old `qa-go` default, set it: `"qaLabel": "qa-go"`. `review.designLabel`, already ignored, defaults to none too. (DOR-5204)
- Flow no longer arms a PR that changes a workflow file or a local action (`.github/workflows/`, `.github/actions/`), or whose whole file list it can't read. Flow leaves it unarmed; arm it the way your repo says. (DOR-5204)
- Under `dispatch.ladder: "v2"`, triage, the groom and DONE may ready a Should or Could that passes the six readiness rules: the work order decides what starts first. `v1` keeps the old rule, where only a Must is readied. (DOR-5208)
- The docs say "DorkOS schedules" where they said Pulse, and leave out server internals. The `autonomy.seat` value stays `pulse`. They also say `/flow auto` keeps going through a Claude Code hook, and that other runtimes use the scheduled drain. (DOR-5208)
