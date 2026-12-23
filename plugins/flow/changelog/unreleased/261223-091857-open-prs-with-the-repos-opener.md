---
bump: minor
---

- If your repo opens pull requests with its own script, name it in `land.openCommand` in the committed `config.json`, for example `["scripts/open-pr.sh", "--title", "{title}", "--body-file", "{bodyFile}"]`. `flow pr` then opens every PR through that script instead of `gh pr create`, leaves the open-PR limit and auto-merge to it, and stops with the script's output if it fails. Unset, nothing changes.
