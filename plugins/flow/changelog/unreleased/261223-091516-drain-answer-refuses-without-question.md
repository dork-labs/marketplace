---
bump: patch
---

- Answering in DorkOS on a drain run that stopped without a question (for example, the worker reported it was blocked) now refuses and posts nothing. It used to post your words and say the work goes on, though the drain never picked them up, so the run stayed stopped. Reply on the item in your tracker, from your own account, instead. The same goes for a run whose only question is from an earlier stop (DOR-3795).
- When the drain passes over a reply on such a run, its warning now tells you to reply in the tracker from your own account, not to answer from DorkOS.
