---
bump: patch
---

- When flow changes a Linear item's labels or status, it now reads all of the item's labels first, not only the first 100. Linear replaces an item's whole label set on each write, so an item with more than 100 labels could have lost the ones past the first 100. Today flow stops before it gets that far (it won't work an item with 100 or more labels), so nothing was lost; this makes sure a later change can't lose them either (DOR-5759).
