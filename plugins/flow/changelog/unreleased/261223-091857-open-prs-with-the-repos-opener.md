---
bump: minor
---

- If your repo opens pull requests with its own script, name it in `land.openCommand` in the committed `config.json`, for example `["scripts/open-pr.sh", "--title", "{title}", "--body-file", "{bodyFile}"]`. `flow pr` then opens every PR through that script instead of `gh pr create`, and leaves the open-PR limit and auto-merge to it. Flow runs the script only when it is the same file as on your default branch, and stops with the script's output if it fails. `flow sweep` no longer arms that repo's PRs, and the drain only turns auto-merge back on where the script had turned it on; a person's `flow review --approve` with `mergeOnApproval` can still arm one. Unset, nothing changes.
