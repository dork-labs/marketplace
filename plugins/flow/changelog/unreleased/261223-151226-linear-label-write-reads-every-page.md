---
bump: patch
---

- When flow changes a Linear item's labels or status, it now reads all of the item's labels first, not only the first 100. Linear replaces an item's whole label set on each write, so an item with more than 100 labels could have lost the ones past the first 100. Today flow refuses to work an item with 100 or more labels, so this could only have happened if labels were added between flow reading the item and writing it (DOR-5759).
