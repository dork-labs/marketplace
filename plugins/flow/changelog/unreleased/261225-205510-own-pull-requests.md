---
bump: patch
---

- Flow now counts only pull requests from your repository's own branches. One from a fork doesn't use up the open pull request limit (`pr.maxOpen`), isn't matched to a work item, and isn't listed by `flow prs`.
