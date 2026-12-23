---
bump: minor
---

- If your repo opens pull requests with its own script, name it in `land.openCommand` in the committed `config.json`, for example `["scripts/open-pr.sh", "--title", "{title}", "--body-file", "{bodyFile}"]`. Update flow on every machine first: an older flow opens PRs with `gh pr create`. `flow pr` then opens every PR through that script instead of `gh pr create`, and leaves the open-PR limit and auto-merge to it. Flow runs the script only when it is the same executable file as on your default branch, and stops with the script's output if it fails. `flow sweep` no longer arms that repo's PRs, the drain only turns auto-merge back on where the script had turned it on, and `flow review --approve --by person` with `mergeOnApproval` can still arm one. Unset, nothing changes.
