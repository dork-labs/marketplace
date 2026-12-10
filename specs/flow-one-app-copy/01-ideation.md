# One copy of Flow's DorkOS app (DOR-3539)

Status: built. The DorkOS half merged as dork-labs/dorkos#5484 (03aec40546), with Security's deep pass and the designer's OK; the flow half ships as flow 0.105.0.

## The problem

Every per-agent install of flow carries a full copy of flow's DorkOS app (`plugins/flow/.dork/extensions/flow`). With five agents on flow there are five copies, DorkOS logs "More than one installed plugin carries 'flow' (×5)", and the copies can be on different versions.

## What the code does today

Read on dorkos `origin/main` 3554098460 (2026-12-10) and marketplace `origin/main` 25d00a0.

- **Placement.** A project install lands at `<project>/.dork/plugins/<name>`, a global one at `<dorkHome>/plugins/<name>` (`marketplace/flows/install-plugin.ts:393-400`, `lib/install-roots.ts:42-48`). Staging copies the whole package tree in one `fs.cp` (`lib/stage-package.ts:86-125`), so `.dork/extensions/<id>` always travels with it. `compileStagedExtensions` compiles it (`lib/staged-extensions.ts:61-121`) and `activate` enables it by id, which switches it on for every agent (`install-plugin.ts:367-369`). The preview already warns about that (`preview/conflict-detector.ts:205-216`).
- **The warning.** `mergePluginRecords` in `extensions/extension-precedence.ts:181-186` logs it whenever more than one plugin carries an id, even when all copies are the same version from the same source. It is a server log line, not a UI notice.
- **Which copy runs (DOR-2527, spec `flow-multiproject` §9.2).** Core and directly installed copies first, then among plugin copies: copies from the approved trusted origin, newest semver wins (row 4); else a copy approved by path (row 3); else copies from a trusted source, newest wins (row 4b); else global first, then sorted project root, then plugin name (row 5). Losers from the same origin come back from `GET /api/extensions` with `shadowedBy`, but the client drops them (`client/.../extension/lib/running-copies.ts:21-25`) and nothing shows them.
- **The running app uses its own plugin's engine.** The extension resolves `flowRoot` as its own plugin folder (`extension/server.ts:204-205`) and runs `<flowRoot>/scripts/flow.ts`, so the winning copy's engine already serves every project. Each project's CLI reports its own version from its own `plugin.json` (`scripts/_shared.ts:93-106`). Nobody shows the two side by side.
- **Package format.** No option exists to skip the extension half or to install it globally only. `layers` is informational and nothing reads it (`packages/marketplace/src/manifest-schema.ts:136-137`). `extensions: [...]` is ignored by install, which walks the folder. `requires: ["plugin:<name>"]` exists and the preview resolves it against `<dorkHome>/plugins/<name>` (`preview/permission-preview.ts:303-321`).

So this cannot be done in the package alone without a split. See the options.

## Options

### A. Split flow into two packages (packaging only)

`flow` keeps the CLI, skills, commands and hooks with no extension. A new `flow-app` package carries the extension, installed for all agents.

- No DorkOS change.
- But the app calls flow's engine scripts from its own folder, so `flow-app` must ship a second copy of `scripts/` (generated, with a drift check in CI), or the app gets rewritten to call each project's own CLI. The first doubles what ships and what Security reviews. The second is a large refactor of the app server.
- Two packages and two install cards for one product. Existing per-agent installs lose the app on update until someone installs `flow-app`.

### B. A package says "my app is installed for all agents only" (DorkOS core change) — **the pick**

A new optional manifest field, `extensionScope: "global"` (name open to review). When a package with that field is installed **into a project**, DorkOS leaves `.dork/extensions/` out of the copy. A global install of the same package still carries it. Flow sets the field.

- The one copy is the global flow install, at `<dorkHome>/plugins/flow`. Per-agent installs carry only the CLI half.
- Precedence, discovery and approval rules stay as they are. Fewer copies reach them.
- A project install never writes anything outside its project. That is the main reason for this pick over C.
- As a side effect, uninstalling flow from one agent no longer turns the app off for every agent.
- An older DorkOS ignores the field and installs as today, so nothing breaks.

### C. A project install updates the shared copy (DorkOS core change) — rejected

Same as B, but a newer project install also replaces the global copy. That makes an install into one agent change what runs for every agent, with no card that says so. It also upgrades the global skills and commands as a side effect. Rejected; B's update rule below covers the need with an explicit step instead.

### D. Only quiet the warning — rejected

Log once and only when copies differ. It removes noise but leaves five copies and mixed versions. It doesn't meet the ticket.

## The pick: B

**It needs a DorkOS core change.** It also needs a small change in this repo.

### DorkOS (dorkos repo)

1. `packages/marketplace/src/manifest-schema.ts`: add optional `extensionScope: z.enum(['global'])`. The sidecar mirrors it if the sidecar carries the other DorkOS-only fields.
2. Staging: on a project install of a package with the field, `stagePackageContents` leaves out `.dork/extensions/**`, matched case-insensitively (on macOS `.DORK/Extensions` is the same folder). `compileStagedExtensions` and `activate` then find nothing, so they need no change. Update reuses the same staging, so it follows the rule too.
3. Integrity: **no skip is needed, so none is added.** The installed-files record is computed from the staged tree (`transaction.ts`, `writeInstalledFiles(stagingDir, …)`), so files that were left out are never recorded and can't read as missing. Anything that later appears under `.dork/extensions/` is an unrecorded file at an effect-bearing path, so `verify-install` reports it as `added`. A planted folder also changes the install's folder digest, which the project record in `<dorkHome>/marketplace/project-installs.json` (outside the project) keeps. That copy then loses its trusted origin and can't run without its own approval. The legacy re-stage (`stageInstalledCommit`) needs no change: it only runs for installs with no record, and those all predate the field. This replaces the `extensionsOmitted` record-flag idea from Security's first read: with no skip, there's nothing for a flag to key.
3b. Update of a project copy that used to carry the app: the new copy has no `.dork/extensions/`, and today `disableDroppedExtensions` would call `disable(id)`. That works by id, so it would turn the app off **for every agent**. When the app was left out by scope, the update only forgets approvals recorded for a copy inside that project folder and leaves the id enabled.
4. Preview, on a project install of such a package, replaces conflict rule 7 with one line saying where the app comes from:
   - no global copy: the app isn't installed for all agents yet;
   - global copy on the same version: nothing to say;
   - global copy on a different version: both versions, and that updating "for all agents" is how to match them.

   The global copy's version is read from its existing install record. No new store.

   The permission preview stops listing the left-out app's extensions, secrets and hosts for such a project install, since none of it lands.
5. Tests for each of the above.

**Size: M**, one PR, about 1.5–2 days including tests. No new JSON store, so no `AGENT_ID_STORES` entry. No change to discovery, precedence or approval.

### Flow (this repo)

1. Set `extensionScope: "global"` in `plugins/flow/.dork/manifest.json`. Raise flow's version in every file that declares it. Add a CHANGELOG entry and a README line in the install section: install Flow for all agents to get the app, and per agent for the CLI only.
2. The app's server reads each flow project's installed flow version (the project's `.dork/plugins/flow/.claude-plugin/plugin.json`, falling back to the global copy) and its own version, and sends both to the UI.
3. Version display (below).

**Size: S–M.**

### The update rule

A per-agent install never changes the shared app.

- **Newer per-agent install:** the preview says the app for all agents is on an older version, and that updating Flow for all agents matches them. That update is the ordinary global update, with its own card. The app also shows the difference (below).
- **Older per-agent install:** same, the other way round. Nothing is blocked; the app's engine already serves every project today.
- **No global install:** the per-agent install works as a CLI. The preview says the app isn't installed for all agents yet.

### Where the versions show

In Flow's own app. Copy and placement from the designer's read (2026-12-10). The two halves always get these names: **the app** (Flow's screens in DorkOS, shared by all agents) and **flow's commands** (the CLI in each agent's project). Versions take a `v`.

- **Flow home:** one muted `text-xs` line at the foot of the page: `App v0.105.0 · shared by all agents`.
- **Each project row** (Flow home and the all-projects lens), only when it differs: a muted meta item `Commands v0.104.4`, no amber. Tooltip and screen-reader text: `This project's flow commands are on v0.104.4. The app is on v0.105.0.`
- **Project settings:** always `App (all agents)  v0.105.0` and `Commands in this project  v0.104.4`. When they differ, one more line: `Update Flow for this agent to match the app.` (commands older) or `Update Flow for all agents to match.` (app older), linked to Marketplace → Installed filtered to Flow if that route exists.
- **Install preview** (per-agent install), no warning tone:
  - no shared copy: `This installs flow's commands for this agent only. Flow's app comes with installing Flow for all agents.`
  - shared copy older: `Flow's app for all agents is on v0.104.0. This agent gets v0.105.0. Update Flow for all agents to match them.`
  - shared copy newer: `Flow's app for all agents is on v0.105.0. This agent gets v0.104.4.`
  - same version: nothing.
- **README:** `Install Flow for all agents to get the app. Per agent, it adds only flow's commands.`

`/flow:status` gives the same comparison in text, with the same names. "All agents" matches the Marketplace's scope label ("All agents (global)").

## Moving existing installs

Today's per-agent copies keep their extension until each one updates. To get to one copy: install Flow for all agents once (one card, plus the app approval DorkOS asks for a new path), then update each per-agent install, which drops its copy. While copies remain, today's precedence still picks one, and the new global copy wins row 4 when it is the newest.

## Gates before building

1. **Size go** from the DorkOS PM for the M core change.
2. **Security** reads this design. It changes what a project install places and which copies exist. It doesn't change how DorkOS picks the copy that runs.
3. **Designer** checks the version copy and placement.

## Open questions

- The field name and shape: `extensionScope: "global"`, or a more general `layerScope` keyed by layer. The pick keeps it to extensions; nothing else needs it today.
- Should the "more than one installed plugin" log stay as it is? It will fade as copies go. Leaving it is the smallest change.
