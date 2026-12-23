---
bump: minor
---

- An agent's question on an item with 99 labels is no longer half-saved. The `agent/needs-input` label made it 100, more than flow can read back from Linear. Flow then stopped with the question and label on the item but not on the run. Now the question is saved on the run too, and flow says why it can't go on: remove some labels from the item (DOR-3809).
- When flow can't read an item because it has 100 or more labels, the message now says so and tells you to remove some, instead of only saying Linear didn't give all its labels.
- When `flow drain` skips a run because something went wrong with it, `flow status` now lists it under Drift with the reason, until a pass gets through it. It used to show only as a warning in that pass's output, so a run could be skipped on every pass without anyone noticing. `flow status <id>` shows it too, even for an item with too many labels to read. The Flow panel doesn't show these skips yet.
