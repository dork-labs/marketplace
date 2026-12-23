---
bump: patch
---

- Flow now ignores a setting it doesn't know anywhere in `config.json`, with a warning, instead of refusing the whole file, so a config written for a newer flow no longer stops an older one.
- Flow still won't arm or open a pull request while the top level, `land`, `pr`, `gates.review` or `review` holds a setting it doesn't know, and names the setting, because a misspelled stricter setting would otherwise fall back to a looser default. `flow intake` reads nothing while `intake` holds one. Update flow, or correct the name.
- Flow stops loading its settings, naming the key, when an unknown key sits beside `gates.planApproval`, `gates.circuitBreaker`, `involvement.calibration.proceedSilentlyWhen`, `autonomy`, `drain.permissionMode` or `selfImprovement.selftest.liveBudgetUsd`. These blocks used to drop such a key without a word, so a misspelled stricter limit fell back to its default. An invalid value's error now also shows the value.
- A correction to the 0.110.0 note: a flow older than 0.110.0 stops on a config that sets `land.openCommand`, rather than opening PRs with `gh pr create`. Update flow on every machine first.
