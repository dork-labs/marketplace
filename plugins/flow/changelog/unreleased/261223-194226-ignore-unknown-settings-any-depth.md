---
bump: patch
---

- Flow now ignores a setting it doesn't know anywhere in `config.json`, with a warning, instead of refusing the whole file, so a config written for a newer flow no longer stops an older one.
- Flow still won't arm or open a pull request while it finds a setting it doesn't know at the top level, directly in `gates` or `involvement`, or in `land`, `pr`, `gates.review` or `review`, and names the setting, because a misspelled stricter setting would otherwise fall back to a looser default. `flow intake` reads nothing while `intake` or `connection.intake` holds one. Update flow, or correct the name.
- Flow stops loading its settings, naming the key, when an unknown key sits inside `gates.circuitBreaker`, `involvement.calibration`, `autonomy` or `selfImprovement.selftest`. An unknown key directly in `drain` stops the drain, its reviewer and a hand-off from starting a session, and one directly in `selfImprovement` or in `selfImprovement.retro` stops a self-improve run from starting. An unknown key at the top level, such as a misspelled block name, stops all of these. A `//` note never does, at any depth. Read commands keep working. These settings used to drop such a key without a word, so a misspelled stricter limit fell back to its default. An invalid value's error now also shows the value.
- A correction to the 0.110.0 note: a flow older than 0.110.0 stops on a config that sets `land.openCommand`, rather than opening PRs with `gh pr create`. Update flow on every machine first.
