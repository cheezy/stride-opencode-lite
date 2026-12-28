# stride-opencode-lite — agent notes

> **Scope note.** This file was started by the plugin-wiring task to record the
> hook trigger design that task chose. The documentation task that writes the
> full `AGENTS.md` should **append** to it rather than rewrite it — the trigger
> table and the design record below are the wiring's own contract, and the
> tests assert the table matches the implementation.

## Hook triggers

| Section | OpenCode event | Trigger | Blocking |
|---|---|---|---|
| `before_task` | `tool.execute.before` | a skill-activation tool, skill name exactly `stride-opencode-lite-task-explorer` | yes |
| `after_task` | `tool.execute.before` | a skill-activation tool, skill name exactly `stride-opencode-lite-task-reviewer` | yes |
| `after_goal` | `tool.execute.after` | tool `edit` or `write`, basename exactly `goal.md`, payload contains `## Completion Summary` | no |

## Why these triggers

### The problem

stride-lite fires its two blocking sections off an **Agent dispatch**, keyed on
`subagent_type == task-explorer` / `task-reviewer`. That trigger cannot be
ported literally: OpenCode dispatches subagents by `@mention`, which emits no
`tool.execute.*` event, so there is nothing to intercept. A trigger had to be
chosen rather than translated.

The phase split, by contrast, was not a choice. Throwing inside
`tool.execute.before` aborts the tool call, and `tool.execute.after` fires after
execution and can never roll one back. So the two blocking sections must live in
the before phase and the advisory one in the after phase — the requirement that
blocking sections block and the advisory one does not is satisfied structurally,
not by convention.

### The chosen trigger

The native **skill-activation tool** — matched against every spelling the full
OpenCode plugin records (`skill`, `activate_skill`, `loadSkill`, `load_skill`) —
with the activated skill's name compared by exact string equality. This is a structural 1:1 with stride-lite's
`subagent_type`: the same discriminator in the same position, naming the same
two roles, on a different host.

### Rejected alternatives

| Alternative | Why rejected |
|---|---|
| Literal `Agent` / `subagent_type` port | Mechanically impossible — OpenCode has no interceptable Agent-dispatch tool call. |
| Matching a `bash` command pattern | An unbounded false-positive class on a **blocking** hook: any shell command resembling the pattern would abort a user's tool call. |
| A write to a task file | Conflates file mutation with a lifecycle point, and cannot distinguish `before_task` from `after_task`. |
| An explicit sentinel file the agent writes | The throw would abort the sentinel write, not the dispatch it stands for — blocking would be nominal rather than real. |
| Matching only the single tool name `skill` | Risks a **dormant hook**: the full OpenCode plugin records four skill-activation spellings, and matching one would leave the hook silently inert on a host emitting another. Widening costs almost nothing because the skill *name* is the real gate. |
| Sniffing the prompt text | Pattern matching on free text, on the blocking path. Same objection as bash matching, with a larger surface. |

### False-positive bound

**Blocking sections.** The path is exact string equality on two fields — the
tool name must be one of the four skill-activation spellings, and the skill name
must equal one of the two constants. The tool name alone can never fire a hook,
which is why widening that list does not widen the bound. No pattern, prefix, or substring match reaches it. The only way to
trigger one without being in the workflow is to activate one of those two named
skills directly, which is a deliberate act. Nothing else in a session can reach
the throw.

**Advisory section.** `after_goal` searches the resolved **arguments** record
for the heading, across every field rather than a named one. The field-agnostic
part is deliberate: the SDK documents no field names for the `edit` and `write`
arguments, so pinning one would give silent **false negatives**, and a missed
advisory hook surfaces nowhere at all.

The search deliberately stops at the arguments and does **not** cover the whole
event. The after phase's `output` is `{title, output, metadata}` — the tool's own
application output — so searching the event would let a heading that a fetched
document, a generated report or a rendered diff merely *contains* decide that a
goal had completed. That would key the trigger on a string untrusted content can
cause to appear. Both trigger tools carry the written text in their arguments,
so narrowing the search costs no legitimate match.

One false positive remains and is accepted: an edit that *removes* the heading
still carries that text in its arguments, so it fires. The section cannot block,
so the cost is one extra advisory run rather than an aborted call.

**Skill names are normalised before comparison** — trimmed, and stripped of a
namespace prefix drawn from a literal allow-list (`stride:`,
`stride-opencode-lite:`), because OpenCode may namespace a skill by its owning
plugin. Comparing the raw value would leave both blocking hooks dormant on such a
host.

The allow-list is what preserves the bound. Stripping an arbitrary `prefix:`
would let the blocking path fire on an unbounded family of names — `evil:<trigger>`
would route — so the bound rests on the allow-list *and* the equality, not on the
equality alone. A near-miss test pins that foreign namespaces route to nothing.

### Known gaps

- **The two blocking triggers depend on the workflow-skill task shipping two
  distinct skills** under the names above. If it ships a single orchestrator
  skill instead, the two sections become indistinguishable and this contract
  must be revisited. No session-ordinal fallback is implemented: a stated
  limitation is better than a fabricated trigger. The constants are exported as
  `BEFORE_TASK_SKILL` and `AFTER_TASK_SKILL`, and the documentation tests compare
  them against the trigger tables — which hold the names literally — so a rename
  breaks a test rather than silently breaking routing.
- **Hook environment variables are not supplied.** stride-lite's bash script
  derives `HOOK_NAME`, `TASK_FILE`, `TASK_TITLE` and similar and exports them
  for the user's commands. The executor here takes no `env` option, so those
  variables are absent. Commands that reference them see empty values rather
  than failing.
- **The sections do not run at their moments in a real OpenCode yet.**
  `bun run test:host` works a goal with one task in both versions and notes which
  section ran when. Both load the plugin and run `after_goal`, but the case for
  the order of the sections is marked as failing, because no trigger matches the
  start of an agent. Whether ordinary
  unrelated tool use trips a hook has not been explored in a real session. The
  near-miss suite is an automated stand-in for that: it pins that reads, bash
  writes, wrong basenames, wrong skill names, foreign namespaces and
  wrong-phase events all route to nothing.
- **The advisory handler's `catch` is unreachable today** and is deliberately
  not covered by a test rather than covered by a fabricated one. It is kept as
  defence for the never-blocks contract should the parser or executor ever gain
  a throwing path.
- **The timeout is per command, not per section.** stride-lite's 60s budget
  covers a whole hook invocation; here each command gets its own 60s.

## What this plugin does not do

These are hard rules, not defaults.

- **No Stride API calls.** Nothing here talks to a server, and no code path may
  add one. A test scans the source of every plugin module for the forbidden
  tokens and pins what the entry module and both parts import.
- **Reads no credential or auth file.** No `.stride_auth.md`, no token, ever.
- **Keeps no environment cache and uploads no changed files.** Two things the
  full Stride plugin does that this port deliberately does not.
- **Reads one file for its commands** — the project's `.stride_lite.md` — and
  runs what the user wrote in it, verbatim. Besides it the plugin reads only the
  activation marker, and its own `package.json` for its version.
- **Byte identity is a hard rule**, with its own section below: the two template
  blocks and the three vendored artifacts stay byte-identical to stride-lite's,
  and changing a pinned hash is a cross-port decision. See
  [The byte-identity promise](#the-byte-identity-promise-hard-rule).

## Tool name mapping

Skill and agent prose in this port was translated from stride-lite, which is
written against **Claude Code** tool names. A port must translate them rather
than carry them over — a skill body telling the model to use `Read` names a tool
that does not exist here.

| Skill reference | OpenCode tool |
|---|---|
| `Read` | `read` |
| `Grep` | `grep` |
| `Glob` | `glob` |
| `Bash` | `bash` |
| `Edit` | `edit` |
| `Write` | `write` |
| `Agent` | `@agent-name` (subagent mention) |

**The last row is not a rename, and it is load-bearing.** `Agent` is a tool
call; `@agent-name` is a mention, and a mention emits **no** `tool.execute.*`
event at all. That is precisely why the two blocking hook triggers are dormant
on this build: they key on a skill-activation tool call that an `@mention` never
produces. Anything that assumes an agent dispatch is observable to the hook
layer is wrong here.

## Installation and the installers

Installation is two steps, and each without the other fails silently:
registering the plugin in `opencode.json` starts the hook layer but creates no
skills; copying the artifacts makes them discoverable but fires no hook.
`install.sh` and `install.ps1` are step two.

Targets are `./.opencode/` (default) or `~/.config/opencode/` (`--global` /
`-Global`), holding `skills/`, `agents/`, `commands/` and `lib/`.

**Deliberate divergences from `stride-opencode-ideation/install.sh`**, which was
the structural model:

| Divergence | Why |
|---|---|
| `fixtures/` is not installed | A test corpus pinned to stride-lite with no runtime role. Ideation copies its own. |
| `AGENTS.md` is not installed | Ideation merges a managed block into the user's root `AGENTS.md`. This file is 600 lines of contributor notes, not consumer orientation. |
| No `git clone` fallback | Ideation's fallback triggers when the surface looks incomplete, which would silently repair a mutilated checkout by replacing it — and make the verification below unfalsifiable. |
| Unknown arguments are an error | Ideation ignores them, so a mistyped `--forse` installs anyway and reports success. |
| A real clobber refusal | Ideation has none for the bundle directories. |
| Verification that can fail | Ideation's is a count-and-print that cannot exit non-zero, which is not verification. |

Three properties of the refusal and the verification are load-bearing, and a
weaker version of each would satisfy the words while protecting nothing:

1. **The refusal is per path, not per directory.** `$DEST/skills` exists for
   anyone with any other skill installed, so a directory-level guard would make
   `--force` mandatory in practice.
2. **The refusal precedes every write.** A refusal that aborts mid-copy creates
   the partial install it exists to prevent.
3. **The verification re-enumerates independently of the copy**, and compares
   bytes. One that re-reads the copy's own list passes exactly when that list is
   wrong — the bug class it exists to catch. Same reasoning as `test/smoke.sh`'s
   two independently-coded extractors.

**The source-completeness limit, and why git is the answer.** Everything above
enumerates from the source tree, so it structurally cannot see a file missing
from the *source*: an absent file is never enumerated and "14 of 14 verified" is
true and useless. `git ls-files` is the independent record — a deleted file is
still tracked — so the installers cross-check against it and say plainly when
the source is not a checkout rather than implying a completeness they did not
verify.

**Windows verification status.** `install.ps1` is executed by the suite under
PowerShell 7 (`pwsh`) on macOS: its refusal, its `-Force` overwrite, its
verification and that verification's failure path, plus a parity test requiring
both installers to produce the identical installed path set. It has **not** run
on Windows, nor under Windows PowerShell 5.1, so `$env:USERPROFILE` resolution,
backslash paths, the 260-character path limit and execution policy are
unverified. Do not write "Windows support" anywhere without that qualification.

**Never use `Get-Content | Set-Content` in the PowerShell installer.** That
round-trip re-encodes and adds a BOM under 5.1, which would break the
byte-identity promise the fixtures pin. `Copy-Item` only, verified with
`Get-FileHash`.

## Repository layout

| Path | Holds |
|---|---|
| `src/` | The TypeScript plugin: the hook parser, the executor, and one part per OpenCode version. OpenCode loads `plugin.ts`, which must export only the default `{ id, server, setup }`; the shared routing and the OpenCode 1 part are in `index.ts`, the OpenCode 2 part in `v2.ts` |
| `lib/` | One markdown **spec** per pure helper — normative documentation, not code |
| `skills/` | Skill definitions |
| `agents/` | Agent definitions |
| `commands/` | Command definitions |
| `fixtures/` | The vendored stride-lite parity corpus — see the byte-identity rule |
| `test/` | Scaffold, packaging, smoke and installer tests (module tests are co-located in `src/`) |
| `test/host/` | The test in the real OpenCode programs, run with `bun run test:host`, and the unit tests of its runner |
| `install.sh` / `install.ps1` | Step 2 of the install: copy the artifacts to OpenCode's discovery paths |

## The `lib/` convention

`lib/` holds one markdown **spec** per pure helper — not executable code. Each
spec is the normative definition of a helper that a runtime then implements.

Four helpers are ported from stride-lite, and their specs are the contract:

| Helper | Purpose |
|---|---|
| [`parse_args`](lib/parse_args.md) | Extract the prompt and the `--requirements-dir` / `--output-dir` flags from argv |
| [`load_requirements_dir`](lib/load_requirements_dir.md) | Concatenate a requirements directory's text files, with headers |
| [`slugify`](lib/slugify.md) | Normalise a free-text prompt into a filesystem-safe slug |
| [`resolve_output_path`](lib/resolve_output_path.md) | Resolve a non-existent output path, suffixing `-2`, `-3`, … on collision |

### Transliterate without renaming

**The reference implementations in these specs are normative.** A runtime that
needs an executable helper transliterates the bash from the spec **without
renaming functions or changing exit-code semantics**. `parse_args`,
`load_requirements_dir`, `slugify` and `resolve_output_path` keep those names,
their stdout contracts, and their exit codes wherever they are implemented — a
port that renames them is a port that has broken the contract.

The defaults are part of that contract too: `docs/requirements` for the
requirements directory and `docs/implementation/PENDING` for the output base.

### Adding a new helper to `lib/`

1. Follow the format: **Contract table**, **Spec/Rules**, a bash **reference
   implementation**, **Examples**, and **Edge cases**.
2. Document inputs as a table, and state the stdout contract — including
   trailing-newline behaviour — alongside an exit-codes table.
3. Keep helpers **pure**: no global state, no network, no directory creation.
4. Write errors to stderr, prefixed `<helper_name>: <reason>`.
5. Update the repository layout notes in this file.

## Agents

| File | Mention | Mode | Temp | Tool grants | Purpose |
|---|---|---|---|---|---|
| `agents/stride-opencode-lite-create-decomposer.md` | `@stride-opencode-lite-create-decomposer` | subagent | 0.3 | *none* | Turns a prompt plus requirements text into a structured decomposition, inline only |
| `agents/stride-opencode-lite-task-explorer.md` | `@stride-opencode-lite-task-explorer` | subagent | 0.2 | read, grep, glob, edit, write | Enriches a task file with codebase context, writing an `## Exploration Report` into it |
| `agents/stride-opencode-lite-task-reviewer.md` | `@stride-opencode-lite-task-reviewer` | subagent | 0.2 | read, grep, glob, edit, write, and two git commands from the plugin | Reviews a task's changes against a task file, writing a `## Review Report` into it |

### Names

**Every agent's name starts with `stride-opencode-lite-`, like every skill's.** The
full plugin, stride-opencode, ships agents called task-explorer and task-reviewer
that do another job. While ours had the same names, ours could answer its workflow.
The command `stride-lite-init` has its name because `init` replaced OpenCode's own
`/init`. `test/names.test.ts` holds the names that are taken. The installers name
the files that earlier versions left under the old names, and delete none.

### `@mention` dispatch

Agents are invoked by `@mention`, using the filename stem, such as
`@stride-opencode-lite-task-explorer`. The full OpenCode plugin documents the same
convention for OpenCode 1.

**Two agents have the names that the hook triggers watch for, and mentioning one
still fires no hook.** The trigger table above keys on the activation of a *skill*
with that name, because an `@mention` emits no `tool.execute.*` event at all — that
is the whole reason the trigger had to be chosen rather than translated. The shared
name buys no wiring by itself.

### The tool grants

The grants are the security boundary of this layer. `test/agents.test.ts` checks the
rules, and the host test tries the limits in both OpenCode versions.

**Each agent file has one `permission` block that starts with `"*": deny`, and no
`tools` map.** The last rule that matches wins, so what an agent may use stands below
that entry. Tried beside the block, a `tools` map left an agent with no tools at all,
and a map names only the tools it knows. `"**": deny` stands beside the first entry
for a project whose own settings change the first one.

- **`stride-opencode-lite-create-decomposer` gets nothing.** It works from its input.
- **`stride-opencode-lite-task-explorer` has no shell.** Write access is itself a way
  to one, and this repository ships it. `routeAfter` in `src/index.ts` runs the
  commands in `.stride_lite.md` when an `edit` or `write` puts `## Completion Summary`
  into a `goal.md`. An agent that may write any file could write both. There are also
  git hooks, `package.json` scripts and an `opencode.json` that grants a shell.

  So the explorer's and the reviewer's `permission.edit` allows only `*.md`, and
  denies `goal.md` and every path with a name that starts with a dot. That is one rule
  for `.stride_lite.md`, in each spelling a Mac takes for the same file
  (`.STRIDE_LITE.md`, a long s, the ligature of s and t), and for `.opencode/`, whose
  agent and command files can grant or run a shell. OpenCode 1.19.6 asks that
  permission only about a patch's old file name, so the plugin stops every patch of
  these two agents that moves a file, and any agent's that moves one onto
  `.stride_lite.md`. Unit tests cover that, not the host test.

  Both versions also ask that permission about the name of a link and then write the
  file it leads to, so `checkAgentCall` refuses these two agents a write to a link or
  through a linked folder. It also refuses a path with `..` in it, which can go up from
  where a link leads, and one that starts with `~`, which OpenCode 2 replaces by the home
  folder, or with a name and a colon, which OpenCode 2 can read as the name of a
  machine. The host test covers links and `..`, and unit tests cover the other two.
  One way stays open, and the README names it: with `experimental.machines` on, a session
  of OpenCode 2 can move to another folder, and neither this check nor the edit rules then
  start from the project's folder (tried in 2.6.7).
- **`stride-opencode-lite-task-reviewer` has two git commands, and they come from the
  plugin.** Its file grants no shell, because an exact command in a permission is not
  exact in OpenCode: both versions also run it with something before it that can have
  git start a program, and OpenCode 1.19.6 lets a redirect write a file.
  `src/agent-limits.ts` adds the two commands to the agent when the plugin is loaded,
  and its `checkAgentCall` compares every shell call of the agent with them letter by
  letter. Their `-c core.fsmonitor=false` is there because git otherwise starts the
  program that a repository's settings name under that key. With `--no-optional-locks`,
  and for `diff` also `-c diff.autoRefreshIndex=false`, git does not write its index,
  which would start a `post-index-change` hook. `--no-optional-locks` holds in a
  submodule too, where the other option does not. `--submodule=short` is there because
  a repository can ask for the changes inside a submodule, and git then starts a
  second `diff` without `--no-ext-diff` and `--no-textconv`. A call that names a folder
  is refused too, since a git repository there could have settings of its own.
  OpenCode 2 lists the agents only after the plugins are set up, so `src/v2.ts` adds
  the commands at the first tool call.

  Do not add a wildcard or a third command to show the reviewer more: "read-only git"
  is not a safe class. The workflow's Step 6 writes the changes to
  `.stride-opencode-lite/review.diff` and names the file instead.

**Still open:** the limit to the one supplied `task_file_path` is prose, so both agents
may edit another markdown file, such as this one. OpenCode 2 offers both its tool
`opencode_worktree_remove`, whatever their rules say; with the plugin, `keepOwnTools`
takes it out of each request to the model, and `checkAgentCall` refuses every tool
that is not on the agent's own list there. An agent that is not
this plugin's has the limits its own definition gives it. The README's security model
says what else gets past the limits.

**A reading worth being able to overturn.** The task specified "task-explorer
declares read, grep and glob; task-reviewer declares those plus bash", while also
requiring both agents' append-or-replace contract be preserved — a contract that
cannot run without `edit` and `write`. Those grants are therefore included, on the
reading that the specification enumerates the read/search half of the tool
translation and that the constraint being drawn is about **execution** (`bash`),
which is what the pitfalls actually restrict. Note this is not a widening
relative to the source: stride-lite grants both agents `Edit` and `Write`, and
the literal reading would be a *narrowing* that leaves both agents able to
compute a report and unable to emit it. Recorded here so it can be reversed
deliberately rather than discovered.

## Skills

| Directory | Activates for | Writes | Source |
|---|---|---|---|
| `skills/stride-opencode-lite-create-goal/` | creating a goal, decomposing an initiative into tasks on disk | `<output-dir>/<slug>/goal.md` + `taskN.md` | stride-lite |
| `skills/stride-opencode-lite-create-task/` | creating one standalone task or defect | `<output-dir>/tasks/<slug>.md` | stride-lite |
| `skills/stride-opencode-lite-init/` | scaffolding `.stride_lite.md` | `./.stride_lite.md` | stride-lite |
| `skills/stride-opencode-lite-workflow/` | — | — | **stub**, owned by the workflow-port task |

**Naming is a hard rule.** A skill's frontmatter `name` MUST equal its directory
basename, and both MUST carry this plugin's identity (`stride-opencode-lite-*`),
because OpenCode's matcher keys on `name`. The sibling copilot port shipped
`stride-lite-*` directories after renaming its plugin and is paying to undo it.
Pinned by `test/skills.test.ts`.

**Frontmatter shape:** `name`, `description`, `license: MIT`,
`compatibility: opencode`, `metadata.category` / `metadata.version`.
`skills_version` is a Claude Code key and must not appear. (The workflow stub
predates this and still carries only `name`/`description` — owed to the
workflow-port task.)

### The byte-identity promise (hard rule)

The lite family promises that a goal directory created by one plugin can be
driven by another, **because the on-disk artifacts are byte-identical**. This is
a hard rule with three subjects, each enforced by named stages in
`test/smoke.sh`:

| Subject | Invariants | Enforced by |
|---|---|---|
| The `taskN.md` template block | 81 lines, 1531 bytes, 14 `## ` headings, sha256 `f5ff7db2802fbe5c9ac4d8ffafddc45ea09bdbca55541aed02f54552567cfedd` | the two-extractor parity stages + the hash pin |
| The `goal.md` template block | 33 lines, 7 `## ` headings, sha256 `63b444f8cb7c84b0a2d8ec39ceafc8e7d74c8e80433f530e5adf7168b4273234` | the `goal.md template` stages |
| The three vendored fixtures | the sha256s recorded in `fixtures/README.md`, taken from stride-lite `ffb670b` | the `fixtures:` stages |

**Changing any pinned hash is a cross-port decision.** `stride-lite`,
`stride-copilot-lite` and this port land the change together, in the same change
set. If you are updating a hash to make a test pass, stop — that is the failure
the pin exists to surface, not noise to silence. The `taskN.md` template is
reproduced verbatim in **both** create skills, so a change to it lands in both
files in the same commit.

**Criterion-3 deviation, recorded because it is load-bearing.** W2042 asked for a
check that renders the templates and diffs the result against the fixtures. That
is not achievable offline. `fixtures/expected-output/goal.md` and `task1.md` are
hand-authored simulations of a real create-goal run — `goal.md` says so in its
own body — and reproducing them from the placeholder templates requires a model
to author the substituted prose. A deterministic renderer written to close the
gap would be a second copy of the fixtures' answers, and diffing a fixture
against a generator seeded from that fixture asserts nothing. stride-lite does
not attempt it either. What is enforced instead is the table above, plus a
**conformance** stage: each fixture carries its template's `## ` headings in the
same order, derived from the template at check time rather than hardcoded.

**What this proves:** the artifacts and the templates are the same bytes across
ports, and each shipped artifact is a valid rendering of the template beside it.
**What it does not prove:** that these skills, driven by a live model, emit these
exact bytes. Only a run with a real model can establish that; it is on Known
gaps.

**FAIL vs SKIP.** Every promise has an offline form that always runs; the live
cross-check against stride-lite is strictly redundant confirmation, and only
redundant confirmation may skip. A skip that removes the *only* evidence for a
claim is a FAIL. So a vendored file of ours going missing FAILs; stride-lite not
being checked out SKIPs; and stride-lite present with a fixture path missing
under it FAILs, because that is upstream restructuring we must be told about.
`require_fixture()` and the upstream stage are deliberately separate functions —
a single `check_file --strict` is how those two verdicts get merged by accident.

**Never re-brand a fixture.** `expected-output/goal.md` names
`/stride-lite:create-goal` in its body; that is upstream's bytes and must stay.
Any future repo-wide foreign-token scan must exclude `fixtures/`.

`test/smoke.sh` enforces it, and is built to not be vacuous — the sibling port
shipped a single-extractor version that compared one extraction against another
produced the same way, so when both came back empty, empty equalled empty and the
check passed while guarding nothing. This one uses two **independently coded**
extractors (an awk state machine against a sed window pipeline, different anchors
and different toolchains), a separate non-empty precondition per side, structural
completeness checks that catch truncation and over-capture, a sha256 pin, and two
negative controls.

Two mutations must turn it red, and both are exercised by `test/smoke.test.ts`:
changing `<task.description>` to `<task.desc>` in the create-task copy fails
byte-identity **and** the sha pin; deleting create-goal's closing fence fails the
structural checks. The sha pin is what carries "byte-identical to stride-lite's"
for a consumer, who will never have stride-lite on disk — the cross-check against
it **SKIPs** with a stated reason when absent, and is never credited as a pass.

`test/smoke.sh` runs under `bun test` via `test/smoke.test.ts`. A `.sh` the test
runner never invokes is free to rot, and a parity check nobody runs guards
nothing. Test seams `STRIDE_SMOKE_SKILLS_DIR`, `STRIDE_SMOKE_COMMANDS_DIR`,
`STRIDE_SMOKE_FIXTURES_DIR` and `STRIDE_LITE_ROOT` exist for that wrapper and
default to the real paths.

It also carries the **command-file** stages, and they are there for a reason
`test/commands.test.ts` cannot satisfy on its own terms: each reads TWO trees and
requires them to agree — every activated skill name must resolve to a directory
under `skills/`, and each create command's documented defaults must match
`lib/parse_args.md`, which owns them. A check that compares a command against a
map in its own test file proves nothing, because the map is edited alongside the
command. Both stages have negative controls, in-script and in the wrapper.

### Init divergences from stride-lite

- **The host-execution story is rewritten, not translated.** The source describes
  Claude Code's harness, `hooks.json` and an `exit 2` that stops a dispatch. Here
  the plugin fires sections from `src/index.ts`, and a blocking section's failure
  throws from `tool.execute.before`, aborting the tool call; `after_goal` runs in
  `tool.execute.after` and can never roll one back.
- **The hook-context-variable promise is inverted.** The source's template
  comments advertise `HOOK_NAME`, `TASK_FILE`, `TASK_TITLE` and friends.
  `src/hook-exec.ts` takes no `env` option, so this plugin supplies none and a
  command referencing one sees an empty value. Saying so is the fix; translating
  the promise would have shipped a documented falsehood.
- **The clobber guard now tests `-L` as well as `-e`.** `test -e` dereferences, so
  a `.stride_lite.md` that is a **dangling** symlink reads as *absent*, the skill
  takes the no-collision branch, and a plain `>` redirection follows the link and
  writes outside the working directory — which the skill promises never to do.
  Both the refusal branch and the `--force` branch are now symlink-aware. The same
  hole exists in stride-lite and should be fixed at source.

### Known gaps

- **The manual test is owed.** `bun run test:host` shows that both OpenCode
  versions list the four skills and give each of them to a scripted model that
  asks for it by name. Nothing here establishes that the
  activation descriptions route the intended prompts, or that create-goal and
  create-task do not collide: that needs a real model.
- **The byte-identity promise is unconfirmed against a live run.** The checks
  establish that the templates and artifacts are the same bytes across ports, not
  that these skills, driven by a model, emit those bytes. That needs a
  create-goal run with a real model.
- **The bidirectional interoperability test has not been run.** Driving a goal
  directory created by stride-lite through this port's workflow, and one created
  here through stride-lite's, is what would show the promise holds in practice.
  The fixtures assert it; nothing has exercised it.
- **`lib/` placement is asserted, not known.** The installers copy `lib/` to
  `<config-dir>/lib/` because the skills reference those specs by relative path,
  but that is not an OpenCode discovery path and nothing here establishes that
  the reference resolves from there in a live session.
- **A fixture that is byte-identical but semantically stale is undetectable
  here.** If both ports drift together, every pin still passes. No offline check
  can see this — it needs a human noticing the corpus no longer reflects what the
  skills produce. Recorded rather than papered over with a check that cannot
  work.
- `select_workflow_branch.md`, `task-enricher` and `hook-diagnostician` remain
  unported, and **no ported skill dispatches them**. The workflow skill references
  them only as unported: Step 1a performs the sparse check itself and routes a
  sparse task to the `full` matrix row rather than enriching it, and Steps 2, 5
  and 8 surface the plugin's structured failure JSON instead of triaging it. The
  Step 3 decision matrix is normative on its own — stride-lite's own text says not
  to shell out to `select_workflow_branch.md` — so nothing dangles. All three are
  owed to a follow-up.
- **The two blocking hook triggers are dormant on today's build.** `src/index.ts`
  fires `before_task` / `after_task` on the activation of *skills* named
  `stride-opencode-lite-task-explorer` / `-task-reviewer`. This port ships the
  explorer and reviewer as **agents**, dispatched by `@mention` — and a mention
  emits no `tool.execute.*` event, so those two sections never fire and the Step 3
  and Step 6 dispatches run unhooked. `after_goal` does not depend on them, and
  runs in both versions. Two thin
  activation skills, or a marker-gated trigger in `src/index.ts`, would close it;
  the workflow-port task deliberately shipped neither rather than widen into the
  wiring's contract. The workflow skill states the dormancy in its own hook
  contract, and never records those hooks as having run.
- **Two Bash-scope hardenings in the workflow skill**, both making it agree with a
  control this repo already ships: its entries are stated as exact invocations
  rather than prefixes (so no entry covers another `git -c`, or `-C`, `--exec-path`
  and `--config-env`), and its diff capture carries `--no-ext-diff
  --no-textconv` and the options before `diff` that the reviewer's own command has.
  That list is prose guidance, not a gate: a skill's frontmatter has no permission block.
- `## email` in the scaffolded config is inert data `src/parser.ts` correctly
  never reads.

## Commands

| File | Activates | Argument hint |
|---|---|---|
| `commands/create-goal.md` | `stride-opencode-lite-create-goal` | `<prompt> [--requirements-dir <path>] [--output-dir <path>]` |
| `commands/create-task.md` | `stride-opencode-lite-create-task` | `<prompt> [--requirements-dir <path>] [--output-dir <path>]` |
| `commands/stride-lite-init.md` | `stride-opencode-lite-init` | `[--force]` |

**Commands are thin shells, and that boundary is the point.** A command parses
`$ARGUMENTS`, activates its skill, and surfaces the skill's stdout. It holds no
decomposition, no slugification, no path resolution and no file writing. A
command that starts making decisions has to be kept in sync with a skill that
already makes them, and the two will disagree.

Two consequences worth stating, because both are easy to get wrong:

- **A command must not pre-validate or default an argument its skill already
  owns.** Defaulting the prompt here would make the layers disagree about what an
  empty invocation means.
- **A command must not restate its skill's flow as a checklist.** A copy of the
  steps goes stale the first time the skill changes, which is why the step prose
  in all three is count-agnostic — it names what the skill does, never how many
  steps it takes.

**OpenCode command frontmatter carries only `description`.** Claude Code's
`allowed-tools` and `argument-hint` keys have no OpenCode equivalent, so the
usage line lives in the description and in the body's Step 1 rather than in a
frontmatter key.

### Adding a new command

1. Create `commands/<name>.md` with a `description` frontmatter key, a single-`#`
   title, `## What to do` with numbered `### Step` subsections, a `## Defaults`
   table when the command has defaulted flags, and `## What this command does NOT do`.
2. Create the matching skill. The skill owns the orchestration; the command file
   stays a thin shell.
3. Document it in README.md under `## Commands` with at least one copy-paste example.
4. Add it to the repository layout notes and the table above.

### The activation-marker gate

`src/gate.ts` reads `.stride-opencode-lite/.orchestrator_active` before any hook
section runs. The workflow skill writes it at Step 0 and clears it on every exit
path, including the review-cap stop and each hard-error stop.

**It is coordination, not a security boundary.** It stops a project's
`.stride_lite.md` sections firing during ordinary work that merely touches a
trigger. Writing the marker is a one-line shell command, so it is trivially
forged — treat it as a mode switch and never as an access control. The security
boundaries in this plugin are the agents' `permission` blocks and
`src/agent-limits.ts`, not this.

**It fails open, deliberately, and differs from the full plugin here.** With no
marker, a stale one (older than four hours) or an unreadable one, no section runs
and **the triggering tool call proceeds untouched**. The full Stride plugin's
gate fails closed and throws, because there it also guards direct skill
activation. Failing closed here would mean that merely installing this plugin
starts breaking ordinary edits in any project that is not mid-workflow.

**The path and the override are distinct from the full plugin's**
(`.stride/.orchestrator_active` and `STRIDE_ALLOW_DIRECT`) because a project may
have both installed, and a shared path would let one plugin's workflow arm the
other's hooks. This port uses `STRIDE_OPENCODE_LITE_ALLOW_DIRECT=1` to bypass the
gate for plugin debugging and scripted CI.

A crashed run leaves its marker behind, which is exactly what the freshness
window bounds — an existing marker is never taken as evidence of a live session.

### Deliberate divergence from stride-lite

`lib/load_requirements_dir.md` is **not** byte-identical to its stride-lite
source, and that is intentional.

The source spec claimed that `find -L` "follows symlinks for regular files, but
symlinked directories are NOT followed beyond the first level — this caps the
recursion depth and avoids cycles." That claim is false about the spec's own
normative implementation: `find -L` descends into symlinked directories to
arbitrary depth. Verified empirically. The consequence was that a runtime
transliterating the bash inherited an unbounded filesystem read *while believing
it was contained* — a symlink inside the requirements directory could pull any
file the invoking user can read into a prompt.

This port therefore:

- states what `find -L` actually does, rather than what the source claimed;
- adds a **containment check** that resolves each candidate — including a
  symlinked final component, up to **8 hops** — and skips anything landing
  outside the resolved directory. A chain still unresolved at the cap is skipped
  outright rather than measured, because a partially-resolved path can sit
  inside the directory while the kernel follows the rest out of it. The cap is
  well below every platform's `SYMLOOP_MAX` (32 on macOS, ~40 on Linux) so it
  binds first and is reachable. Symlinked files pointing *inside* still work,
  which is the behaviour the source meant to describe;
- downgrades the `=== path ===` markers from "an unambiguous boundary" to what
  they are: a readable separator that file content can forge, with the assembled
  block called out as untrusted data.

**stride-lite carries the same defect and should be fixed at the source, after
which this file and the byte-identity check should be reconciled.**

**A second, smaller divergence: the agents carry a secrets instruction the
sources do not.** Security requires all three agents be told never to copy
credentials, tokens or secret-bearing lines into their reports. None of the three
stride-lite sources contains any such instruction — verified by grep for
`secret|credential|token|redact|api key|password`, which returns zero hits across
all three. So this is an **addition**, not a preservation: one bullet per agent,
in each file's existing rules section, placed away from the Review Report's JSON
block so the structured keys stay untouched. stride-lite should gain the same
instruction at source.

**Scoping the byte-identity exemption.** Do **not** blanket-exempt this file —
that would silently accept any future unintended drift in the one helper that is
now security-relevant. Exempt exactly these regions, and require byte-identity
for the rest of the file:

- the symlink bullet in **File selection rules**;
- the two symlink bullets and the unreadable-directory bullet in **Edge cases**;
- output-format rule 2 and the two `===`-marker pitfalls;
- the containment block and the resolved-base lines inside the **reference
  implementation**.

`test/load_requirements_dir.spec.test.ts` pins the behaviour those regions
describe, by extracting and running the spec's own bash. It is the check that
covers what byte-identity no longer can, and it is where a regression in this
control surfaces. The other three helper specs remain faithful ports and are
fully in scope for byte-identity.

### What was deliberately not ported

**Two agents are not ported.** stride-lite's `agents/` holds five;
`hook-diagnostician.md` and `task-enricher.md` are not among the three here. The
same two-phase pattern applies as for `lib/`: the sibling lite port's initial
release shipped exactly these three agents, and those two arrived later bundled
with the workflow-skill steps that dispatch them. A grep of the three ported
agents found **zero** references to either, so nothing dangles. The workflow-port
task owns them.

**Assumptions that task owes a reconciliation.** The agent bodies now name
`stride-opencode-lite-create-goal` and `stride-opencode-lite-create-task`, whose
real names a later task fixes; and `stride-opencode-lite-task-reviewer` cites a workflow-skill step
that does not exist yet, though the rule it cites is spelled out inline where it
is used, so nothing is lost while the citation dangles.

stride-lite's `lib/` also contains `select_workflow_branch.md`. It is **not**
part of this set. It is consumed by the workflow orchestrator skill, and in
stride-lite's sibling ports it arrived with that skill rather than with the
initial four helpers — so it belongs to the workflow-port task, not here. It is
not host-specific; it is simply sequenced later.
