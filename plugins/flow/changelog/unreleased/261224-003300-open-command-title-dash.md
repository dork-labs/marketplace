---
bump: patch
---

- With `land.openCommand` set and `{title}` as an argument of its own, `flow pr` refuses a PR title that starts with `-`, so the repo's opener can't read it as an option such as `--draft`. Nothing runs, and the message says to change the title. Inside `--title={title}` such a title stays the value, so CONFIG.md now suggests that form where the opener takes it (DOR-5759).
