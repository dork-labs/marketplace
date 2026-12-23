---
bump: patch
---

- Flow now ignores a setting it doesn't know anywhere in `config.json`, with a warning, instead of refusing the whole file, so a config written for a newer Flow no longer stops an older one.
- Flow still won't arm or open a pull request while `land`, `pr`, `gates.review` or `review` holds a setting it doesn't know, and names the setting, because a misspelled stricter setting would otherwise fall back to a looser default. Update Flow, or correct the name.
- A correction to the 0.110.0 note: a Flow older than 0.110.0 stops on a config that sets `land.openCommand`, rather than opening PRs with `gh pr create`. Update Flow on every machine first.
