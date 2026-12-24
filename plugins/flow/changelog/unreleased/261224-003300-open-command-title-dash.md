---
bump: patch
---

- With `land.openCommand` set and an argument that starts with `{title}`, `flow pr` refuses a PR title that starts with `-`, so the repo's opener can't read it as an option such as `--draft`. The opener doesn't run, and the message says to change the title. Inside `--title={title}` such a title stays the value, so CONFIG.md now suggests that form where the opener takes it (DOR-5759).
