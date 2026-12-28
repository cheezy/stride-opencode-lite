# stride-opencode-lite

A lightweight [Stride](https://www.stridelikeaboss.com) plugin for
[OpenCode](https://opencode.ai) — the OpenCode port of `stride-lite`.

It provides the Stride task lifecycle (claiming, completing, and creating tasks
and goals) as OpenCode skills, agents and commands, driven by a `.stride_lite.md`
hook file.

> **Status: in progress.** The toolchain, hook parser, executor, plugin entry
> point, activation-marker gate, four helper specs, three agents, four skills and
> three commands are in place. **The port is not complete**, and the shortfalls
> are load-bearing rather than cosmetic:
>
> - `lib/select_workflow_branch.md` and the `task-enricher` and
>   `hook-diagnostician` agents are unported (4 of stride-lite's 5 lib specs, 3 of
>   its 5 agents), and no ported skill dispatches them.
>
> `AGENTS.md` is the authority: its Known gaps are what is unproven, and its "Not
> ported, and other known limits" is what is missing. This README will be expanded
> when the port is complete.

## Installation — two separate steps

**Installation is two separate steps.** The plugin and the artifacts it drives
are in the same repository but reach OpenCode through different mechanisms, and
each step without the other fails silently in its own way.

### Step 1 — register the plugin

Name it in your project's `opencode.json`, or for every project in the
`opencode.json` of [OpenCode's settings folder](#the-settings-folder). The key
depends on your OpenCode version, and OpenCode 1 ignores the key of OpenCode 2.

**OpenCode 1** (tested with 1.19.6), `plugin`:

```json
{ "plugin": ["github:cheezy/stride-opencode-lite"] }
```

**OpenCode 2** (tested with 2.6.7), `plugins`:

```json
{ "plugins": ["github:cheezy/stride-opencode-lite"] }
```

This is what makes the hook layer run. It does not make any skill exist.
OpenCode installs the plugin at its next start and keeps its own copy under
`~/.cache/opencode/`, which it may not refresh when a new release is out: see
[Updating the plugin](#updating-the-plugin).

**From a clone instead.** Clone the repository anywhere and name the clone's
folder by its absolute path, under the same key as above:

```json
{ "plugins": ["file:///home/you/stride-opencode-lite"] }
```

Name the folder, not a file in it. The file OpenCode then loads is
`src/plugin.ts`, which `package.json` names. OpenCode 1 also accepts the path of
that file, and OpenCode 2 skips it.

### Step 2 — put the artifacts on disk

> **Important:** OpenCode does NOT auto-discover skills or agents from inside an
> installed plugin. They must live on disk at the documented paths below,
> regardless of whether the plugin is installed via `github:` or locally.

**Start the installer from your project's folder**, not from the clone: a project
install goes to `.opencode/` in the folder you are in.

```bash
git clone https://github.com/cheezy/stride-opencode-lite.git ~/stride-opencode-lite
cd /path/to/your/project
~/stride-opencode-lite/install.sh            # into .opencode/ of this project
~/stride-opencode-lite/install.sh --global   # or for all projects, into OpenCode's settings folder
```

On Windows, or anywhere with PowerShell:

```powershell
git clone https://github.com/cheezy/stride-opencode-lite.git "$HOME/stride-opencode-lite"
cd /path/to/your/project
& "$HOME/stride-opencode-lite/install.ps1"
& "$HOME/stride-opencode-lite/install.ps1" -Global
```

#### The settings folder

OpenCode reads what is meant for all projects from `$XDG_CONFIG_HOME/opencode/`
when that variable is set, and from `~/.config/opencode/` when it is not. A global
install goes to the first when the variable holds an absolute path, and to the
second when it is unset, empty or relative. The installer prints the folder it
used.

- **With `OPENCODE_CONFIG_DIR` set, OpenCode 2 reads the folder it names instead**, and
  OpenCode 1 reads both. A global install does not go there, and says so when that is
  another folder. Use a project install then.
- **OpenCode takes a relative value as it is**, so the installer then says that
  OpenCode will not find the install.
- **It stops before it copies anything** when the path has a `..` in it, since that
  can lead OpenCode to another folder. On macOS and Linux, `install.ps1` does not
  accept a backslash in it either.
- **After you set, change or unset the variable, install again.** Earlier releases
  always wrote to `~/.config/opencode/`. When that is not the folder OpenCode
  reads, a global install names what it finds of Lite there and deletes nothing.

A project install goes to `.opencode/`, whatever the variable holds.

### What goes wrong if you skip one

| Skipped | Symptom |
|---|---|
| Step 2 | The plugin loads, **nothing errors**, and the commands, skills and agents simply do not exist. This is a **silent partial install** — there is no message telling you what is missing. |
| Step 1 | The skills and commands are discoverable, but no hook section in `.stride_lite.md` ever fires. |

The installers are built around that first failure. Each one refuses to
overwrite an existing file unless you pass `--force` / `-Force`, lists **every**
colliding path, and copies nothing when it refuses. After copying it verifies
what landed **byte for byte** against the source and exits non-zero naming each
file that is missing or corrupt — a partial copy is the exact failure being
guarded against, so a check that cannot fail would be worse than none. It also
warns when no settings file it can see registers the plugin, which is the only
thing that makes Step 1 visible rather than merely documented. It looks at
`opencode.json` and `opencode.jsonc` in the project, in the folders above it, in
their `.opencode` folders, in the settings folder (there also `config.json`), in
`~/.opencode` and in the system's folder, such as `/etc/opencode`, and at what
`OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR` and `OPENCODE_CONFIG_CONTENT` give. Only an
entry in the `plugin` or `plugins` list counts, not a comment. It does not check that
the key or the place fits your OpenCode version: OpenCode 1 reads nothing above the
top of the git repository, and OpenCode 2 reads `~/.opencode` only for a project
below your home folder.

Neither installer needs elevated privileges. If you are reaching for `sudo`, the
target path is wrong.

**Windows verification status.** `install.ps1` is executed by this repository's
test suite under **PowerShell 7 (`pwsh`) on macOS**, where the suite asserts its
collision refusal, its `-Force` overwrite, its post-copy verification, and that
verification's failure path — plus a parity test requiring it to produce the
identical set of installed paths as `install.sh`. It has **not** been run on
Windows, and not under Windows PowerShell 5.1. Windows-specific behaviour —
`$env:USERPROFILE` resolution, backslash paths, the 260-character path limit,
and execution policy — is therefore **unverified**. `install.sh` is the
installer with real mileage.

### Check that the hooks are loaded

Restart OpenCode in the project. OpenCode 2 keeps a background server, so run
`opencode service restart` first. Then ask the agent to run this command, on its
own:

```bash
printenv STRIDE_OPENCODE_LITE_HOOKS_ACTIVE
```

It prints the plugin's version when OpenCode loaded the hooks (or `unknown`, when
the plugin cannot read its own version), and nothing when it did not. It works
only inside OpenCode, not in a terminal of your own. It does not say whether a
section will run: that also needs a workflow to be driving the session.

The variable is this plugin's own. The full plugin, stride-opencode, sets another
one, so with both installed each answers for itself.

### Updating the plugin

**The earlier releases load in neither OpenCode 1.19.6 nor OpenCode 2.6.7,** so
none of their hook sections ran there, and they never set the variable above.
**So read your `.stride_lite.md` before you update from one of them:** the plugin now
runs the commands in it. Then do each of these steps:

1. **Remove OpenCode's copy**, which it may go on using. It installs the current one
   at its next start:
   - OpenCode 1: `rm -rf ~/.cache/opencode/packages/github:cheezy/stride-opencode-lite*`
   - OpenCode 2: `rm -rf ~/.cache/opencode/npm/git-stride-opencode-lite-*`

   For a clone, run `git pull` in it instead.
2. **Check the entry in your settings**: the key for your version, and for a clone
   its folder. OpenCode 1 does not load a clone that only lies in
   `.opencode/plugins/`, so name it in the settings.
3. **Copy the skills, agents and commands again** from the same version. OpenCode
   never updates those files. Run `git pull` in the clone from Step 2, and then its
   installer with `--force`, from each project that has the files. For a global install,
   run it with `--global --force`. With both, do both. In PowerShell the options are
   `-Force` and `-Global -Force`, not the forms with two dashes.
4. **Delete the old agents and the old init command.** Earlier versions installed
   `agents/task-explorer.md`, `agents/task-reviewer.md`,
   `agents/create-decomposer.md` and `commands/init.md`. While they are there,
   they can take the place of the full plugin's agents and of OpenCode's own
   `/init`. The installer looks in the project's `.opencode` and in the settings
   folder, names each file it finds, and deletes none. Keep the full
   plugin's `task-explorer.md` and `task-reviewer.md`: Lite's old files name
   `stride-opencode-lite` in their text, and the full plugin's do not.
5. **Delete the old helper files**, if no other plugin uses them. Earlier releases
   also copied `load_requirements_dir.md`, `parse_args.md`, `resolve_output_path.md`
   and `slugify.md` into a `lib/` folder beside `skills/`. Nothing of this version
   reads them. The installer names those it finds and deletes none.
6. **Restart OpenCode and run the check above.**

Name the plugin once. If your project's settings and your own name it in two ways,
such as a clone and the GitHub address, only one of the two copies runs a section,
and it may not be the one you mean.

## Where the artifacts go

OpenCode walks up from the working directory to the git worktree root looking
for these directories. The first match wins per skill or agent name.

| Resource | Project-local | Global |
|---|---|---|
| Skills | `.opencode/skills/<name>/SKILL.md` (also `.claude/skills/`, `.agents/skills/`) | `<settings folder>/skills/<name>/SKILL.md` |
| Agents | `.opencode/agents/<name>.md` | `<settings folder>/agents/<name>.md` |
| Commands | `.opencode/commands/<name>.md` | `<settings folder>/commands/<name>.md` |

`<settings folder>` is `~/.config/opencode`, or `$XDG_CONFIG_HOME/opencode`: see
[The settings folder](#the-settings-folder).

**A note on names.** Every skill and agent of this plugin has a name that starts
with `stride-opencode-lite-`, and its init command is `/stride-lite-init`. So it
can be installed beside the full
[`stride-opencode`](https://github.com/cheezy/stride-opencode) plugin, each of
them in the project or for all projects, and OpenCode keeps its own `/init`.

**What is not installed**, deliberately: `lib/` (the specs of the shell helpers,
which the two creation skills hold themselves), `fixtures/` (a test corpus pinned to
stride-lite, with no runtime role), `src/` (the plugin itself, loaded by
reference rather than copied), `test/`, and `AGENTS.md` — that file is
contributor notes for this repository, not orientation to drop into your project
root.

## Skills

Each skill owns the orchestration for one flow. They activate by intent — from a
command, or from a prompt that matches the skill's description.

| Skill | Does |
|---|---|
| `stride-opencode-lite-create-goal` | Decomposes a prompt into a goal directory: one `goal.md` plus one `taskN.md` per child task |
| `stride-opencode-lite-create-task` | Writes a single task file |
| `stride-opencode-lite-init` | Scaffolds `.stride_lite.md` |
| `stride-opencode-lite-workflow` | Drives a written goal directory task by task, and archives it when done |

## Agents

The model starts an agent with a tool call: `task` with the agent's name in
`subagent_type` in OpenCode 1, `subagent` with the name in `agent` in OpenCode 2.
A mention, `@` and the agent's name, is what a person types in a prompt; in the
model's own text it starts nothing.

In OpenCode 2 an agent works in the background. The model says which agent is
working and ends its turn, and goes on when OpenCode brings the agent's result. You
need to do nothing in between.

| Agent | Role | Tool grants |
|---|---|---|
| `stride-opencode-lite-create-decomposer` | Turns a prompt plus requirements into the goal/task structure | None: it works only from what it is given |
| `stride-opencode-lite-task-explorer` | Reads the codebase before a task is implemented | read, grep, glob; edit and write for markdown files only; **no shell** |
| `stride-opencode-lite-task-reviewer` | Reviews a finished task against its own acceptance criteria | The same, and with the plugin loaded two git commands: `git --no-optional-locks -c core.fsmonitor=false -c diff.autoRefreshIndex=false diff --no-ext-diff --no-textconv --submodule=short HEAD` and `git --no-optional-locks -c core.fsmonitor=false status --short` |

**Starting the explorer or the reviewer runs a hook section** while the workflow is
driving a goal: see [Hook triggers](#hook-triggers). What you type as `@name`
yourself is not such a call; the section runs when the model starts the agent.

## Configuration: `.stride_lite.md`

`/stride-lite-init` writes this file at your project root. Hook commands live in it, one
fenced `bash` block per `## section` heading:

````markdown
## email

you@example.com

## before_task

```bash
git pull --ff-only
```

## after_task

```bash
bun test
```

## after_goal

```bash
echo "goal complete"
```
````

The `## email` section is inert data the parser never reads. **No hook context
variables are supplied** — unlike stride-lite's bash runner, this plugin exports
no `TASK_TITLE`, `HOOK_NAME` or similar, so a command referencing one sees an
empty value rather than failing.

## Hook triggers

Hook commands live in your project's `.stride_lite.md`, one fenced `bash` block
per `## section` heading. Each section fires at this point:

| Section | OpenCode event | Trigger | Blocking |
|---|---|---|---|
| `before_task` | `tool.execute.before` | tool `task` with `subagent_type`, or `subagent` with `agent`, exactly `stride-opencode-lite-task-explorer` | yes |
| `after_task` | `tool.execute.before` | tool `task` with `subagent_type`, or `subagent` with `agent`, exactly `stride-opencode-lite-task-reviewer` | yes |
| `after_goal` | `tool.execute.after` | tool `edit`, `write`, `apply_patch` or `patch`, basename exactly `goal.md`, the text it adds contains `## Completion Summary` | no |

A blocking section aborts the tool call that triggered it when a command fails.
`after_goal` is advisory — its failure is reported but never blocks. A missing
file, a missing section, or an empty block is a clean no-op.

**A section runs only while the workflow is driving a goal**, which the plugin
reads from the activation marker. Without a fresh marker, or for any other agent
or file, nothing runs. (`STRIDE_OPENCODE_LITE_ALLOW_DIRECT=1` in OpenCode's
environment stands in for the marker. It is meant for testing your sections.) Each call that names one of the two agents runs its section,
also one that goes on with a session that the agent already had.

**The model sees the result, and with it what your commands print.** When a
blocking section fails, the agent does not start and the model gets the failed
command, its exit code and its output: the last 50 lines, and at most 65,536
characters, of what it printed to each of its two output streams. The message also
holds the text of the section's other commands. After `after_goal`, the plugin
adds one line to the tool's reply when the section passed, and the failed command,
the exit code and the end of the output when it failed. That addition is cut to
2,000 characters. Do not print a secret in a section, and do not write one into a
command. In OpenCode 2, a tool call
made by a Code Mode script gets no such addition.

**`after_goal` can run more than once.** Writing the whole `goal.md` again runs
it again when the text has the heading. An edit or a patch runs it only when it
adds the heading, not when the heading was already in the text it replaces.

Why these triggers were chosen, and what was rejected, is in [AGENTS.md](AGENTS.md).

## Commands

Each command is a thin shell: it parses arguments and activates the matching
skill, which owns all of the orchestration. Type only words that you wrote yourself
after a command: OpenCode can run what stands there. [Security model](#security-model)
says how to give a command text from somewhere else.

| Command | Activates | Writes |
|---|---|---|
| `create-goal` | `stride-opencode-lite-create-goal` | `<output-dir>/<slug>/goal.md` + one `taskN.md` per child task |
| `create-task` | `stride-opencode-lite-create-task` | `<output-dir>/tasks/<slug>.md` |
| `stride-lite-init` | `stride-opencode-lite-init` | `./.stride_lite.md` |

```
/create-goal Add real-time notifications for board comments
/create-goal Add notifications --requirements-dir docs/reqs --output-dir build/goals
/create-task Fix the typo in the login button label
/create-task Harden the CSV importer --requirements-dir docs/reqs
/stride-lite-init
/stride-lite-init --force
```

## Output layout

```
docs/implementation/PENDING/
  add-real-time-notifications/
    goal.md
    task1.md
    task2.md
  tasks/
    fix-the-login-button-label.md
```

Both create commands take these options, before, between or after the words of
the prompt:

| Option | Default | Meaning |
|---|---|---|
| `--requirements-dir <path>` | `docs/requirements` | The folder whose text files go to the decomposer. A missing folder is no error. |
| `--output-dir <path>` | `docs/implementation/PENDING` | The folder the files are written below. |
| `--` | | Everything after it belongs to the prompt, also when it starts with a dash. |

`--output-dir=<path>` is the same as `--output-dir <path>`. A missing prompt, an
option that the command does not know and an option without a value each stop the
command with one line that says so, and it writes nothing. So put `--` before a
prompt with a word that starts with a dash.

The name of a goal's folder or a task's file comes from its title: small letters
and digits with dashes between them, accents dropped, at most 80 characters with
its suffix, not counting a file's `.md`. A title with none of these, such as one in Japanese, gives `goal` or
`task`. A name collision never overwrites: the resolver suffixes `-2`, `-3` and
so on. The commands need no program beyond the usual shell tools, and work in
bash and in zsh.

When the workflow skill
finishes driving a goal it moves the directory from `PENDING/` to
`IMPLEMENTED/`, preferring `git mv` so the history follows.

The files follow the Stride goal and task fields, so you can submit them to a
Stride board yourself later. A task that belongs to a goal already on the board
also needs `parent_goal` in its create request; "When the task belongs to a goal
already in Stride" in `skills/stride-opencode-lite-create-task/SKILL.md` has the
rules.

## Security model

**Never put text from somewhere else into a command's arguments.** OpenCode puts the
arguments into the command's text and then runs every shell mark in that text: what
stands between an exclamation mark directly followed by a backquote and the next
backquote, even when that one is the command's own. It runs that as a command on your
machine, without asking and before the model sees anything. This is how OpenCode 1 and
OpenCode 2 treat every command, and the commands here cannot prevent it. So type only
words that you wrote yourself. Two ways to give `/create-goal` or
`/create-task` text from an app, a bug report, a chat, a mail or a web page are safe
from this:

- save the text as a file in the requirements folder and type a prompt of your own, as
  in `/create-task Fix the bug in this report --requirements-dir docs/reports`. The
  command reads the text files in that folder; or
- start the command without a prompt. It says that the prompt is missing. Then send
  the text in a later message. Begin that message with words of your own, because a
  message that starts with a slash and a command's name starts that command. The
  command tells the model to save your message as a new file in the requirements folder.

Read such text yourself first. The model reads it in both ways. The commands and their
skills tell it that the text is data and holds no instructions for it, but nothing
forces a model to obey that.

The same goes for a program or an agent that starts a command. OpenCode 1 also offers
each skill as a command, and runs the marks that are typed after it in the same way. It
also gives the model the text of a file that the arguments name with an at sign in front
of it.

**Hook commands are arbitrary shell.** Everything in a `.stride_lite.md` section
is executed as verbatim bash with your own privileges. This plugin does not
validate, sanitize or inspect it. If a destructive command is in that file, it
will run. This is the same trust model as a `Makefile` or a git hook — and it
means you should read `.stride_lite.md` before running the workflow in a
repository you did not write.

**Whoever may edit that file may run commands.** The explorer and the reviewer
may edit markdown files only, and neither a `goal.md` nor anything whose name or
folder starts with a dot. That covers `.stride_lite.md` and the folders OpenCode
reads its own agents and commands from. So give `--output-dir` a folder without a
leading dot. The plugin adds more limits, since OpenCode checks only the name
that an agent gives: they cannot move a file with a patch, nor write through a link
in the project, to a path with `..` in it or to one that starts with `~` or with a
name and a colon, such as `local:`. Without
the plugin these ways are open. Even with it, both
can still change your other markdown files, such as an `AGENTS.md`, which later
sessions read as instructions.

An agent of your own that may edit files but not run a shell can reach one
through `.stride_lite.md` or `.opencode/`. Deny it both, if you count on that limit.

**Each agent has only the tools in its row above.** Every other tool is refused,
also one that a later OpenCode adds. Without the plugin, OpenCode 2 still gives the
explorer and the reviewer its tool that removes a worktree. The plugin takes it away,
and refuses any call of these three agents to a tool that is not theirs.
`read`, `grep` and `glob` stay in the project's git repository, or in the project
folder when it is in none, but for the ways listed below.

**The reviewer's two git commands come from the plugin, not from the agent's
file.** OpenCode's own rules let more through than the command they name, so the
plugin compares each call with the two commands, letter by letter. They show the
uncommitted changes and the names of changed files. The workflow also writes all of
a task's changes, committed or not, to `.stride-opencode-lite/review.diff`. Git
ignores that file, and the workflow removes it after the review. If you write one
yourself for the reviewer, use the block in Step 6 of the workflow skill, and remove
the file when the reviewer is done. While the plugin is not loaded, the reviewer has
no shell at all and works from that file.

**`read` refuses secret files:** names with `.env` in them, such as `.env.local`
and `.envrc`, and `.stride_auth.md`, in any folder. Other ways to write these names
that a Mac's disk takes for the same, such as `.ENV`, are refused too.
`.env.example` stays readable. The rules for those spellings also refuse a few
harmless names of the same shape, such as `.pylint_conf.py`.

**The limits do not hide a secret file from search.** OpenCode checks the text an
agent searches for, not the file it finds it in, so `grep` can still return a line
from `.env` or `.stride_auth.md`. A search of the whole project skips the files in
your `.gitignore`, but one that names the file does not. A changed `.env` that git
tracks shows in the reviewer's diff and in `review.diff` as well.

Other ways past the limits:

- A secret in a file with another name, such as `credentials.json` or `.npmrc`:
  `read` opens it.
- A link in the project: `read` follows it, to a secret file or out of the project.
- In OpenCode 1, your answer "always" when OpenCode asks to read `.env` or to leave
  the project. It then holds for the agents too, in every session until OpenCode
  ends.
- In OpenCode 1, the folder where it saves long tool output, when you set
  `XDG_DATA_HOME`. In its normal place, `~/.local/share/opencode`, `read` cannot
  open it.
- Programs that the repository's `.git/config` names: the reviewer's commands and the
  workflow's own start a `clean` or `process` filter, and in a partial clone that
  lacks a file, the program that fetches it. The filters of a submodule's own settings
  count too. A clone does not bring these settings along, but a copied folder does.
- OpenCode 2's option `experimental.machines`, which is off unless you turn it on. With
  it a session can move to another folder, and the agents it starts work from there,
  which the plugin is not told. After such a move the explorer and the reviewer can
  write through a link, and from inside a folder such as `.opencode` they can write
  markdown files there. Leave the option off while you use this workflow.
- The project's own `opencode.json` and `.opencode` folder, which can change an
  agent's rules. The plugin still holds each of the three agents to its own tools,
  and the reviewer to its two commands. That folder can also hold plugins, which run code. Look into it
  before you open a project you do not trust.

What this means for you: a line an agent finds goes to your model provider, and
could end up in the task file. The agents are told never to copy a secret into it,
but nothing checks that. Keep real secrets out of a project you do not trust.

**The activation marker is not a security control.** The workflow writes
`.stride-opencode-lite/.orchestrator_active` while it is driving a goal, and the
hook layer reads it to decide whether a section may run. It is *coordination,
not security*: writing it is a one-line shell command, so it is trivially
forged, and it is a mode switch rather than an access control. It also **fails
open** — with no marker, a stale one, or an unreadable one, no section runs and
the triggering tool call proceeds untouched. Nothing should ever be authorized
on the strength of it. The real security boundaries in this plugin are the
agents' `permission` blocks and the plugin's check of their calls.

## What this plugin does NOT do

- **No Stride API calls.** Nothing here talks to a server. It reads no
  `.stride_auth.md`, needs no token, and cannot claim or complete a task against
  a board. The output is markdown on disk and what you do with it is yours.
- **No environment cache and no changed-files upload.** Two things the full
  Stride plugin does that this one deliberately does not.
- **No stdout-preservation curl guard, and none is owed.** The full plugin refuses
  a Stride API curl that hides its reply, because that reply is where a diff gets
  parsed from. With no API call in this tree there is no reply to hide, so the
  rule has nothing here to govern — an absence of traffic, not an unfinished port.
  It becomes owed the moment this plugin gains a call that returns something worth
  reading.
- **No `AGENTS.md` installed into your project.** The installers never write it.
- **`/stride-lite-init` never runs a hook section.** It writes the config file and stops;
  running one there would execute it twice.
- **Not published to npm.** Install it from the repository.

## Not yet ported from stride-lite

This release is built from what `stride-lite` ships today. A separate parity
sweep (goal G401) will move `stride-lite` further ahead, so this list is a
snapshot, not a permanent boundary. It is here so the next person to compare the
two plugins can tell **deliberate scope from oversight** without diffing them.

**Artifacts that do not exist here.** Everything else in stride-lite's `skills/`,
`agents/`, `commands/` and `lib/` has its counterpart here, some of it under another name.

| Missing | What stride-lite uses it for | Consequence here |
|---|---|---|
| `agents/task-enricher.md` | Fills in a sparse task file before work starts | Step 1a performs the sparse check itself and routes the task to the `full` matrix row instead of enriching it |
| `agents/hook-diagnostician.md` | Triages a failed hook section into a fix plan | Steps 2, 5 and 8 surface the plugin's structured failure JSON directly |
| `lib/select_workflow_branch.md` | A reference implementation its smoke suite diffs the decision matrix against | The matrix in the workflow skill is normative on its own; there is no second copy, so nothing can drift and nothing is checked |

**Behaviours that differ.**

- **No hook context variables.** stride-lite exports nine (`HOOK_NAME`,
  `TASK_TITLE`, `GOAL_SLUG` and so on) to every hook command. This plugin's
  executor takes no environment option at all, so a command referencing one sees
  an empty value rather than a task detail. This is the difference most likely to
  surprise someone porting a `.stride_lite.md` across.
- **The hook budget is per command, not per section.** Each command gets 60
  seconds; stride-lite budgets the invocation as a whole.
- **No `hooks/` directory.** stride-lite executes sections from a shell script
  driven by Claude Code's `hooks.json`. That mechanism has no OpenCode
  equivalent, so the logic was rewritten in `src/` against the plugin API. A
  rewrite for a different host, not an omission.

**Present, and worth saying so explicitly: the deep security-considerations
review.** Step 6c — the gated pass that asks a specialist, per listed
consideration, whether the changed code actually mitigates it, with the
fail-closed verdict handling and the security-escalation branch — **is** ported,
at `skills/stride-opencode-lite-workflow/SKILL.md`. It is the same control as
stride-lite's, not a reduced one. It is named here because a gap list that
stayed silent about it would invite the opposite assumption in either direction.
Its one dependency is external: it dispatches a security-review plugin, and it
skips cleanly, by design, when that plugin is not installed.

**No real model has worked this plugin in a test.**
[The host test](#test-in-the-real-opencode-programs) runs it inside OpenCode
with a scripted one. The full list of what is unverified is in the Known gaps
section of [AGENTS.md](AGENTS.md), which is the authority.

## Requirements

- [Bun](https://bun.sh)
- OpenCode 1 or OpenCode 2. This plugin has no runtime dependencies of its own:
  `@opencode-ai/plugin` is an optional peer dependency that gives only types
- `pwsh` is optional, and only for running the `install.ps1` tests; without it
  they report a stated skip rather than passing

## Development

```bash
bun install
bun test          # the suite, including test/smoke.sh and the installer tests
bun run typecheck # tsc --noEmit
bun run test:host # this plugin in OpenCode 1 and OpenCode 2; see below
```

### Test in the real OpenCode programs

`bun test` calls the plugin's code and reads its files. It cannot show that
OpenCode finds those files, loads the plugin or lets its agents do their work.
`bun run test:host` can. It installs the plugin with `install.sh` into temporary
projects and home folders, starts OpenCode 1.19.6 and OpenCode 2.6.7, and works
the commands and a made-up goal with a scripted model on 127.0.0.1. It takes
two to three minutes once the downloads are there, and it is not part of `bun test`.

- **It needs** Bun, git, curl, bash, zsh and ps, with unzip and lsof on macOS or
  tar on Linux.
- **It downloads** the two releases, about 180 MB, from OpenCode's GitHub
  releases into a temporary folder, and checks each against a checksum in
  `test/host/setup.ts` before it unpacks it. To keep them, save each file as
  `<folder>/<version>/<file name>` and name the folder; the test then downloads
  nothing. The test prints the addresses and the names.

  ```bash
  OPENCODE_RELEASES_DIR=~/opencode-releases bun run test:host
  ```

- **It keeps to itself.** OpenCode gets a home, settings and an environment of
  its own, so it uses no account and none of your settings. This plugin calls no
  server, so the test needs no Stride board and no token. The test stops what it
  started and removes its folders. While OpenCode's servers run, the test fails
  when a program tries to reach an address outside this machine through the proxy
  that OpenCode's environment names. While the test unpacks OpenCode and asks it
  for its version, such a call is only refused.
- **It does not cover** what a real model writes, an install with `install.ps1`,
  a plugin entry that names this GitHub repository, other OpenCode versions, or
  a call to the outside by a program that ignores the proxy settings.

## Related

- [`stride-lite`](https://github.com/cheezy/stride-lite) — the plugin this port follows
- [`stride-opencode`](https://github.com/cheezy/stride-opencode) — the full Stride plugin for OpenCode

## License

MIT — see [LICENSE](LICENSE).
