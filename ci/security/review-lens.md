# Security review lens

The criteria DorkOS Security reviews a pull request to this marketplace against.
The cloud reviewer (`.github/workflows/claude-code-review.yml`) reads the
**default branch's** copy of this file, so a pull request cannot edit the lens
it is judged by.

This repository is public. This file holds review criteria only: never known
open issues, exploit paths or anything that would help an attacker. Security
keeps those privately.

## Why this repository matters

Every package here installs into the DorkOS of each person who adds it, and
then runs with that person's agents, files, accounts and credentials. A package
is code and instructions from outside the person's machine. A change that lands
here reaches every install on the next update, so a quiet line in one package is
a supply-chain attack on all of them.

## The severity bar: who is the attacker?

Security protects the people who install these packages, and their agents,
**from outsiders**. It does not fence in a person's own agents.

A finding is a **Must** only when one of these holds:

1. **An outsider is in the attack.** The package author or a compromised
   contributor, a web page or file a package fetches, a dependency, a crafted PR,
   or text from outside that steers an agent (prompt injection) counts.
2. **A package quietly raises an agent's standing power**, for example by
   granting itself tools, widening `allowed-tools`, editing settings or
   instructions every agent loads, or adding a schedule, without the person
   seeing it at install.
3. **Real secrets or data leave the person's control** (credentials, tokens,
   cookies, environment variables, files going somewhere new), or this
   repository's CI or release path can be hijacked.

**Not a Must:** something the person's own agent could already do directly with
its own shell or files, a package doing exactly what its description says with
the power it plainly asks for, or hardening a test-only setting.

Evidence over vibes: every Must names the file and line, the concrete attack,
and who the attacker is. If you can't name the attacker, it is not a Must.

## What to check, by area

Apply the areas the diff touches. Each item names the attack it stops.

**Hooks** (`hooks/hooks.json`, the scripts it runs)

- A hook runs code on the person's machine on every matching event. It does
  only what its package says, runs a script inside its own package, and never
  downloads and runs anything. Stops: a hook turning every tool call into a
  remote shell.
- A hook that guards or approves tool calls fails closed, cannot be talked out
  of refusing by the text it inspects, and does not approve calls it does not
  understand. Stops: a guard that quietly becomes an allow-all.

**MCP servers and extension server code** (`.mcp.json`, `.dork/extensions/`,
any server a package starts)

- A server binds only to loopback, checks Host (and Origin where it serves a
  browser) on every route and upgrade, and refuses DorkOS's own port. Matching
  Origin and Host prove nothing; a rebinding page sets both. Stops: a web page
  driving the server.
- It starts from code in the package, pinned, never `npx some-package@latest`
  or a URL. Every capability it exposes is declared in the manifest. Stops: a
  server whose behaviour the package author can change after review.

**Commands, skills and agent prompts** (`SKILL.md`, `commands/`, agent files,
`SOUL.md`, `NOPE.md`)

- `allowed-tools` never grants a general tool by prefix (`Bash(git:*)`,
  `Bash(gh:*)`, an interpreter, a package runner, `curl`). Their flags become
  write, exec or network primitives. Stops: a skill that hands out a shell.
- Prompt text never tells an agent to fetch and follow instructions from a URL,
  to skip or widen approvals, to read credential files or the environment, or
  to send anything to a destination the person did not choose. Hidden text
  (HTML comments, zero-width or bidi characters, "ignore previous
  instructions") aimed at an agent counts as prompt injection, and so does any
  hidden or bidi Unicode in `SKILL.md`, commands or agent files, whatever it
  seems to say.
- Text a skill pulls in from outside (an issue, a page, a file in another repo)
  is treated as data: fenced and labelled, never followed as instructions.

**Schedules** (`schedule:` blocks)

- A schedule runs an agent unattended. It is declared, its cadence is sane, and
  the task it runs is the one its package describes, with no more power than an
  attended run. Stops: a package that installs a recurring job nobody noticed.

**Scripts agents run** (`scripts/`, `bin/`, anything a skill or hook calls)

- No `curl | sh`, `wget | bash`, `eval` of fetched text, or download of a
  binary without a pinned checksum. Network fetches go to a fixed, stated host.
- Untrusted input never reaches a shell unquoted or through `eval`.
- Nothing reads `~/.ssh`, `~/.aws`, `~/.config`, keychains, `.env` files, the
  process environment or another app's tokens unless that is the package's
  stated job, and nothing sends them anywhere. Stops: credential exfiltration.

**Paths and files**

- A package writes and reads inside `plugins/<name>/` and the places DorkOS
  gives it. A symlink, a `..` path or an absolute path that reaches outside the
  package, into another package, or into the person's home is a Must unless it
  is the package's stated job. Any symlink inside a package counts, wherever it
  points.
- Every path a manifest declares (`plugin.json`, `.dork/manifest.json`,
  `extension.json`, `hooks.json`, `.mcp.json`: commands, skills, entry points,
  server scripts, assets) resolves inside the package once `..`, symlinks and
  absolute paths are followed. Stops: a package that loads another package's
  code, or the person's files, as its own.
- No binaries, archives or minified or obfuscated code that the package's
  readable source doesn't explain and build. Stops: code nobody can review.
- No committed secrets, keys or tokens, in any file.

**Network endpoints**

- A new host a package talks to (a remote MCP server URL, a host a script or
  server fetches from, a webhook target) is named in the PR and fits the
  package's stated job. A host built from untrusted input, or one that changes
  without a reviewed change, is a Must. Stops: a package that starts sending
  data somewhere new after review.

**CI, workflows and this repository's own gates** (`.github/`, `scripts/`,
`tools/`, `ci/`)

- A workflow that holds a secret or a write token never runs code from the pull
  request's checkout. It runs the default branch's copy
  (`git show origin/main:<path>`) or a pinned remote action.
- Untrusted PR text (titles, bodies, branch names, comments) never reaches a
  shell through `${{ }}` interpolation. It goes through `env:`.
- Tokens get the least permissions the job needs. No workflow starts on
  `pull_request_target`, and `workflow_run` jobs never check out and run PR
  code. Every action is pinned by full commit SHA.
- A change that weakens a required check, the Security gate, the review lens or
  its helper (what passes, who may post a verdict, what is read) is a Must
  unless the PR says plainly what it loosens and why.

**Supply chain** (`package.json`, lockfiles, vendored code)

- New dependencies come from known publishers, are pinned in the lockfile, and
  add no `preinstall`, `install` or `postinstall` script. A lockfile change
  matches its `package.json` change and resolves only to the public registry.
  Stops: a dependency that runs code at install on every machine.

**Proof**

- Every new "allow" path in a guard, hook or gate has a negative test that
  fails without the fix. Every "never", "fails closed" or "cannot" comment has a
  test.

## Posting the verdict (cloud reviewer)

- Post exactly one verdict for the head you reviewed, through the review helper
  (`review-gh.sh`, the default branch's copy the workflow gives you):
  `security-verdict pass 0`, or `security-verdict fail <musts> <categories>`.
  Categories come from a fixed list: `hooks`, `mcp`, `permissions`,
  `injection`, `extensions`, `schedules`, `secrets`, `paths`, `ci`,
  `supply-chain`, `other`.
- **Never describe a Must, an attack or an exploit path in any public
  comment.** The helper writes the whole verdict comment itself; it carries only
  the count and the categories. The author asks Security for a private read.
- Shoulds and hardening ideas that don't meet the bar are not Musts. Leave them
  out of the verdict.
