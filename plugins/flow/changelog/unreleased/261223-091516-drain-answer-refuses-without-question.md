---
bump: patch
---

- Answering in DorkOS on a drain run that stopped without a question (for example, the worker reported it was blocked) now refuses and posts nothing. It used to post your words and say the work goes on, though the drain never picked them up, so the run stayed stopped. Reply on the item in your tracker, from an account other than the one flow posts as. If you and flow share one account, hand the item back with `flow release <id>` so the drain starts it over. The same goes for a run whose only question is from an earlier stop (DOR-3795).
- The Flow panel no longer offers an answer box or "Fix it" on those runs, since flow would refuse what you sent. Their rows open the project page, which links to the item, and say to reply there. The row for a run that stopped without a question also says to run `flow release <id>` to start it over.
- When the drain passes over a reply on such a run, its warning now says the same, instead of telling you to answer from DorkOS.
