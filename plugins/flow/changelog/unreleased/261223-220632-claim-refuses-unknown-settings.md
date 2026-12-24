---
bump: patch
---

- `flow claim` and the drain now claim nothing while `config.json` has a setting flow doesn't know at the top level or directly in `ownership`, and names it. A misspelled `claimUnassigned: false` used to fall back to `true` and let flow claim unassigned work. `flow inbox` likewise hands over no comments while one sits at the top level or directly in `comments`. Update flow, or correct the name.
- Flow now reads a setting's name with a dot in it, such as `"lnad.preArm"`, as one name, so a misspelled block name like that still stops the arm, the open and the drain, and a key like `"qaLabel.//"` is no longer taken for a `//` note.
