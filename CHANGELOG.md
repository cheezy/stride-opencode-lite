# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.5.0] - 2026-12-28

**In 0.4.0 and earlier, no section of `.stride_lite.md` ever ran** in OpenCode 1.19.6 or
2.6.7, because neither of them loaded the plugin (D577). OpenCode 1.19.6 said so only in
its log. A goal could be finished without your checks, such as the tests, ever running.

**Read your `.stride_lite.md` before you update, because its sections will now run.**
While the workflow works a goal, `before_task`, `after_task` and `after_goal` run your
commands as they stand there, without asking you. Take out what you no longer want.

**In 0.4.0 and earlier, the explorer and the reviewer could read `.env`** and other files
with secrets in your project (D579). What an agent reads goes to the provider of your
model, and both agents write a report into the task file, which you may have committed.
If you used one of them in a project with secrets, consider replacing those secrets.

Now neither agent can open a `.env` file or `.stride_auth.md` with its `read` tool. **That
does not hide them completely:** a search can still return a line from them, and a `.env`
file that git tracks shows in the reviewer's diff when it changed. The README's "Security
model" lists these and the other gaps.

**To update, follow "Updating the plugin" in the README.** In short:

1. Remove OpenCode's copy of the old release, and in OpenCode 2 use the key `plugins`.
2. Run `git pull` in your clone and **run the installer again** with `--force`: from
   each project that has the files, and once more with `--global` if you have a global
   install. OpenCode never updates these files.
3. Delete the old files that the installer names as Lite's: three agents and
   `commands/init.md`. Keep the full plugin's `task-explorer.md` and `task-reviewer.md`,
   which have the same names. Delete the four old files in `lib/` only if no other
   plugin uses them.
4. Restart OpenCode and let the agent run `printenv STRIDE_OPENCODE_LITE_HOOKS_ACTIVE`.
   It prints the version when the plugin is loaded.

This release was run in OpenCode 1.19.6 and 2.6.7 on macOS, with a scripted model. It was
not run on Windows or with a real model.

### Fixed — the README's install steps led into the plugin's own clone (W3403)

They said to go into the clone and start the installer there, and a project install goes
to the folder you are in. So someone who followed them got the files in the clone, and
none in the project. The steps now start in your project, and so does the hint that the
installer prints when it is not in a whole clone. The update steps now also say
to update the clone, and to do both when you have a project and a global install.

### Fixed — a global install went to a folder that OpenCode may not read, and put unused files in a shared one (D584)

OpenCode reads its global commands, agents and skills from `$XDG_CONFIG_HOME/opencode/`
when that variable is set. The installers always wrote to `~/.config/opencode/`, so with
the variable set to another folder OpenCode listed nothing of this plugin.

- `install.sh --global` and `install.ps1 -Global` now use `$XDG_CONFIG_HOME/opencode/`
  when the variable holds an absolute path, and `~/.config/opencode/` when it is unset,
  empty or relative. They print the folder they used, and say so when a relative value
  was not used. A `..` in the path stops them before they copy anything.
- With `OPENCODE_CONFIG_DIR` set, OpenCode 2 reads the folder it names and not the global
  one. A global install now says so.
- **If you have set that variable, your next global install goes to another folder than
  the last one.** The installer names what it finds of Lite in `~/.config/opencode/` and
  leaves it there. A project install goes where it always went.
- The four files of `lib/` are no longer installed. Nothing read them, and their folder
  is shared with other plugins. **After an update, delete the old ones yourself** if
  nothing else uses them: `load_requirements_dir.md`, `parse_args.md`,
  `resolve_output_path.md` and `slugify.md` in the `lib/` folder beside `skills/`. The
  installers name them and delete none.
- The note that the plugin is not registered now stays away for a plugin named in
  `opencode.jsonc`, in the project's `.opencode` folder, in a folder above the project,
  in the system's folder, or in the files that OpenCode's own variables name. It no
  longer stays away for a comment, or for a setting of one of Lite's agents.
- `--force` and `-Force` now replace a link that stands in a file's place, and leave the
  file it led to as it was. Before, they wrote into that file. Without `--force`, a skill
  folder of this plugin that is a link stops the install, wherever it leads.
- `install.ps1` now works with a `[` in the folder's path.
- `install.sh` no longer calls an install incomplete when `skills`, `agents` or `commands`
  is a link to a folder.

### Security — the creation commands say that OpenCode runs shell marks in what you type after them (D583)

OpenCode puts the arguments into a command's text and then runs every shell mark in it,
on your machine, without asking and before the model sees anything. No text of a plugin
can prevent that.

- The README, `/create-goal` and `/create-task` now say so. They name two ways to
  give a command text from somewhere else that are safe from this: a file in the
  requirements folder, or a later message, which the model is told to save as such a file.
- A prompt that ends in an exclamation mark no longer makes OpenCode run a piece of the
  command's own text. The arguments stood in backquotes there, and now stand once, on a
  line of their own.

### Fixed — /create-goal and /create-task needed files, a program and a shell they often did not have (D582)

The two creation skills pointed at helper files that OpenCode does not load with a
skill, and asked for `yq` to read a title. In zsh, the shell of most Macs, the
helper that reads the requirements printed stray lines between the files.

- The skills now hold their four helpers themselves and read no file for them. They
  need no `yq` and no other program beyond the usual shell tools.
- Each helper gives the same output in bash and in zsh.
- **An option that the commands do not know now stops them** with one line that names
  it, and so do a missing prompt and an option without a value. Nothing is written.
  Before, an unknown option became part of the prompt. Put `--` before a prompt with a
  word that starts with a dash.
- `--output-dir=<path>` and `--requirements-dir=<path>` work like the forms with a space.
- The name made from a title is one line of at most 80 characters, not counting a
  file's `.md`. Accented Latin letters
  keep their plain form, and a title without a Latin letter or a digit gives `goal` or
  `task`. Before, a line break or a long title gave a name that could not be used, and
  a title in Japanese stopped the command.
- A link whose target is gone counts as a used name, also when the workflow archives a
  goal.
- The check that keeps links inside the requirements folder now follows each step of a
  link the way the system does, and works on folder names that end in a line break.
- The block that archives a goal sets its own values, so it works in a new shell.
- The blocks set the C locale before their values, since in some locales bash took a
  letter and the quote behind it as one, and what followed stood outside the quotes.
- Each skill says which steps share one shell call and which values go on as text,
  since every call is a new shell. It also tells the model to read the rest of a long
  requirements text, which OpenCode shows only in part.
- `/stride-lite-init` did not refuse to replace an existing `.stride_lite.md` when the
  model ran its check without setting a variable first. It now does.

### Fixed — the skills told the model to start an agent by writing its name (D581)

A name with `@` starts an agent when a person types it. In a model's own text it stays
text. In OpenCode 2 a model could also take the first reply of the call, which only
says that the agent is working, for its answer.

- Each step that starts an agent now names the tool and the field for the agent's name:
  `task` with `subagent_type` in OpenCode 1, `subagent` with `agent` in OpenCode 2.
- In OpenCode 2 the model says which agent is working, ends its turn and goes on when
  the result comes. The first reply is no longer taken for YAML, a report or a review.
- The workflow skill tells the model to read the whole of its text first. OpenCode shows
  a model only a part of a text this long, so the later steps could be missed.
- An agent that ends with an error or was cancelled has a rule of its own, and the main
  session does not do the agent's work in its place without saying so.
- The workflow looks for the agents of stride-opencode-exploratory-testing and
  stride-opencode-security-review under their OpenCode names, `explorer` and
  `security-reviewer`. It looked for names that OpenCode never lists, so these steps
  never ran. **With one of these plugins installed, its step can now run.** An
  exploratory session still needs your word that the target is yours to test and is
  not production, and the hosts it may reach, which the workflow asks for at its start.
- The security reviewer gets the changes as a file, since it has no command that shows
  changes which are not staged.
- The skills tell the model to write an `@` in an agent's prompt in backquotes, because
  OpenCode 1 attaches the file that an `@path` there names.

### Fixed — before_task and after_task never ran, and nobody heard of a failed after_goal (D580)

The two blocking sections waited for the activation of skills that do not exist, so
they never ran. A failure of `after_goal` went to the log only, and a model that
writes files with a patch tool finished a goal without it.

- While the workflow works a goal, `before_task` runs when the explorer is started and
  `after_task` when the reviewer is, in OpenCode 1 and OpenCode 2. **When a command fails, the agent does not start**,
  and the model gets the failed command, its exit code and its output. If you filled in
  these sections before, they now run for the first time.
- `after_goal` also runs when `apply_patch` or `patch` adds the summary to `goal.md`. An
  edit that removes the heading no longer runs it.
- The reply of that write now says whether `after_goal` passed and, when it failed,
  which command failed and the end of its output, in at most 2,000 characters. A
  write by a Code Mode script of OpenCode 2 gets no such addition.
- The sections of agents that start at the same time run one after the other.

### Fixed — the reviewer could not read the changes, and the agents had too many tools (D579)

The reviewer's rules allowed its git commands first and refused everything last, and in
OpenCode the last rule that matches wins, so it never had a shell. The explorer and the
reviewer could read `.env`, and every agent was offered tools it does not need.

- Each agent file now has one block of permissions that refuses every tool and then
  allows what the agent needs. `read` refuses `.env` files and `.stride_auth.md`.
- The reviewer runs exactly two git commands, which show the uncommitted changes. The
  plugin adds them and checks each call, and refuses the three agents every tool that
  is not theirs. **Without the plugin the reviewer has no
  shell.**
- The workflow writes a task's changes, also those already committed, to
  `.stride-opencode-lite/review.diff` for the reviewer and removes the file after the
  review. The reviewer's input `diff_range` is now `diff_file`.
- The explorer and the reviewer may no longer move a file with a patch, nor
  write through a link, to a path with `..` in it or to one that starts with `~`
  or with a name and a colon, such as `local:`.
- The README says what these limits do not cover, such as search in a secret file, or
  a session that moved to another folder with OpenCode 2's `experimental.machines` on.

### Changed — the agents and the init command have names of their own (D578)

The agents were called `task-explorer`, `task-reviewer` and `create-decomposer`, and
the full stride-opencode plugin has agents with the first two names. With both
installed, OpenCode kept one of each, so a workflow could start the other plugin's
agent. The command `init` took the place of OpenCode's own `/init`.

- The agents are now `stride-opencode-lite-task-explorer`,
  `stride-opencode-lite-task-reviewer` and `stride-opencode-lite-create-decomposer`,
  and the command is `/stride-lite-init`. The skills keep their names.
- **After an update, delete the old files yourself:** `agents/task-explorer.md`,
  `agents/task-reviewer.md`, `agents/create-decomposer.md` and `commands/init.md`.
  Both installers look in the project's `.opencode` and in OpenCode's settings folder,
  name each one they find, say how to tell Lite's from the full plugin's, and
  delete none.
- The workflow skill no longer describes calls to `hook-diagnostician` and
  `task-enricher`, which are agents of the full plugin and never were Lite's.

### Fixed — neither OpenCode 1.19.6 nor OpenCode 2.6.7 loaded the plugin (D577)

`package.json` named a module with constants and helpers beside the plugin, and
a function as its default export. OpenCode 1.19.6 refused it with "Plugin export
is not a function", and OpenCode 2.6.7 loads only a default object. So no section
of `.stride_lite.md` ever ran there. `package.json` now names `src/plugin.ts`,
whose one export has a part for each version. Both share the same routing and the
same activation-marker check.

- `printenv STRIDE_OPENCODE_LITE_HOOKS_ACTIVE`, run by the agent, prints the
  plugin's version when OpenCode loaded the hooks, and nothing when it did not.
- The explorer and the reviewer may no longer edit a `goal.md`, a file that is not
  markdown, or anything whose name or folder starts with a dot, such as
  `.stride_lite.md` or `.opencode/`. Now that the plugin loads, an edit of
  `.stride_lite.md` would have let them run commands. For the same reason the
  plugin stops a patch that moves a file onto `.stride_lite.md`. Task files in a
  folder whose name starts with a dot can no longer be written by these agents.
- With the plugin named twice, in two ways, only one copy runs a section.
- `@opencode-ai/plugin` is now an optional peer dependency.

### Added — a test in the real OpenCode programs (W3402)

`bun run test:host` installs this plugin with `install.sh` and works it in
OpenCode 1.19.6 and OpenCode 2.6.7 with a scripted model. It checks what
OpenCode lists after an install, that it loads the plugin, which sections of
`.stride_lite.md` run while a goal is worked, and what each command sends. The
README says what the test needs, downloads and does not cover.

### Fixed — the workflow skill could not be used in OpenCode 1 (W3402)

The `description` of `stride-opencode-lite-workflow` was not valid YAML, because
it held a colon followed by a space without quotes. OpenCode 1.19.6 listed the
skill and then refused to load it. The headers of the three commands had the
same fault, and OpenCode 1.19.6 sent them to the model with the command's text.
All four are now valid, and `test/frontmatter.test.ts` checks every shipped
header.

## [0.4.0] - 2026-12-23

### Added — `parent_goal`: add a task to a goal already in Stride (W3321, a port of stride W3313)

A task file written here can be submitted to a Stride board later, by the user or
a separate tool, and the server can now create that task inside an open goal.
`skills/stride-opencode-lite-create-task/SKILL.md` states the contract for whoever
submits it: `task.parent_goal` on `POST /api/tasks` takes the goal's identifier,
on the token's own board, on a `work` or `defect` create only. The section gives
the `422` reasons and what to do about each, and says that the assignee is not
inherited, that `parent_id` is never sent, and that `parent_id` in the response
shows whether the task joined the goal.

`skills/stride-opencode-lite-create-goal/SKILL.md` says that its directory is
always a new goal, and that later work for a goal already in Stride is one task
file each. An existing task still cannot be moved to another goal or deleted
through the API. The README points to the create-task section.

This plugin still sends nothing. No flag, no template section and no request was
added. No canon entry changed. `test/skills.test.ts` checks the text.

### Changed — round two of a review must be earned (a port of stride W2252)

The workflow ran a second review after every refused first one, even when the
fixes touched only documentation, comments or tests. Round two now runs only when
a fix changed a code path, or round one reported a `critical`, a security finding
at any severity or a Step 6a or 6c escalation, or its report could not be read as
JSON. Otherwise the fixes are recorded in the Completion Summary and the task
completes on round one's review. The two-round ceiling and its carve-outs are
unchanged. The `review-round-cap` canon anchor moves from v1 to v2.

### Fixed — the decomposer no longer recommends a sub-goal (W3321)

`agents/create-decomposer.md` recommended a "sub-goal" for oversized work in
four places. A goal cannot contain another goal, and the server refuses one, so
it now recommends a separate goal.

### Fixed — the decomposer cites no version of another plugin

`agents/create-decomposer.md` said that keys left the schema "in v0.4.0" and "in
v0.5.0". Those are versions of `stride-lite`, which the agent was ported from, not
of this plugin. The rules are unchanged and now state only what the schema holds.

## [0.3.1] - 2026-10-01

### Added — the curl guard named in the list of what this plugin does not do (W2186)

The "What this plugin does NOT do" list gains a bullet for the fleet's
stdout-preservation curl guard. The list already records that nothing here talks
to a server; this makes the consequence explicit, so the missing guard reads as an
absence of traffic rather than an unfinished port. Unlike the two sibling lite
ports there is no stop-gate section to sit beside — the canon records this port
`not_applicable` for that rule and a narrowed cell owes no anchor — so the bullet
list is the right home.

### Fixed — the skip-enum paragraph argued from stride-lite's runtime, not this one (D307)

The paragraph declining stride's five-value skip enum gave its ground as
"stride-lite is Claude-Code-only with the agents always available". That is a
claim about a different port, and "Claude-Code-only" is false of this one: this
is an OpenCode plugin, and it carries its own three agents in `agents/`
(`create-decomposer.md`, `task-explorer.md`, `task-reviewer.md`).

The conclusion was never in doubt — `no_subagent_support` and
`self_reported_exploration` describe a runtime with no subagents or a human
standing in for one, and neither is reachable here — so only the subject moved.
The clause now argues from this port's own runtime and its own agents. The
sentence dates to the original port commit and had not been re-voiced since; a
test now pins the corrected subject so the paste cannot return.

### Fixed — the reason_code paragraph counted values it never named (D305)

The paragraph explaining why the fleet's closed `reason_code` set is not adopted
here opened its case with a count: four of the six values were said to be
unreachable by this loop. Which four was stated nowhere, and the claim is
contradicted for at least `hook_body_empty`, which this loop reaches whenever a
`.stride_lite.md` section is an empty fenced block. **D302** struck the identical
clause from the canon's own reasons for this port and for `stride-lite`, keeping
only what was verified — the transport ground and the reopen condition. The port
kept its copy, so the two disagreed.

The count is now gone from this port. What remains is the argument that survived
in the canon: this plugin emits no `workflow_steps` object and has no completion
endpoint, so the rejection that makes the canonical set closed has nothing to run
in, and importing the vocabulary would leave two spellings for one skip. The
decision is unchanged, the canon row stays `not_applicable`, and this port still
carries no anchor for that rule — a test already pins that absence, and a second
one now pins the count's.

The four sites this defect was filed against had already been corrected by W2172;
only the count remained.

### Added — a release runbook for this repository (W2173)

`RELEASE.md` records how this repository is released, as its own history shows it: which file holds the version, how the changelog is shaped (with any ambiguity in that history stated rather than resolved), whether a catalog must be synced afterwards, and the one-line check for whether the changelog's top heading is already tagged — the check that would have caught entries appended under a released heading. Documentation only; no behaviour changes.

## [0.3.0] - 2026-09-07

### Added — a back-reference beside the three anchored rules that lacked one (W2138)

This port already carried a combined back-reference for `decision-matrix-authority`
and `row-precedence`, and correctly carries none for `reason-code-vocabulary` or
`dispatch-count-telemetry`, which it does not adopt. Three paragraphs close the
remaining gaps: the cosmetic class and the verdict-note rule in
`agents/task-reviewer.md`, and the review ceiling in the workflow skill. The
existing three paragraphs are untouched.

Each new paragraph names the owning canon entry, leaves the wording to this port,
and states that altering what the rule obliges moves the entry's version and the
anchor's together. None restates the rule. Each sits after the paragraph its
anchor is pinned to rather than between the two, because the suite asserts that
adjacency, and none writes the anchor comment's own token, which the suite counts.

## [0.2.0] - 2026-09-06

### Added — the two-round review ceiling, and what reaching it now does (W2172)

The fleet canon (`stride/docs/port-canon.md`, entry `review-round-cap`) puts the
review loop's ceiling at two rounds and makes the terminus depend on what is
still outstanding. Both of its applicability grounds hold here — this port runs
a reviewer and a fix-then-re-review loop that can fail to converge — so the rule
is adopted rather than narrowed.

`max_review_iterations` now defaults to two, and a larger value is clamped
rather than honoured; one is still honoured, because lowering a ceiling is
always safe. The clamp is **performed by a step** in Step 7 rather than
described in the Inputs table, since a bound stated only in a table cell does
not bind the procedure that reads the value. A round is now defined as a
reviewer dispatch that left a readable `## Review Report`, so a dispatch that
errored or wrote nothing is re-dispatched once at no cost in rounds; a
prose-only report is explicitly not an unreadable one and still costs a round.

Reaching the ceiling splits four ways. Remaining `important` and `minor`
findings are recorded in the Completion Summary — by severity, category and
`file:line`, restated rather than pasted — and the task completes, which is a
terminus this port did not have before. A `critical` that still stands is
exempt for exactly one further round, spent once for the whole task and never
renewed; if it still stands after that round the drive stops. A finding whose
`category` is `"security"` is never merely recorded at any severity, and is
judged by what it describes rather than by a label the reviewer assigns itself
— this port's own contract files a `not_met` project check under
`project_check`, which a label-only test would miss. A standing Step 6a or 6c
escalation takes the stop path too.

**This adds no second cap and no new terminal state**, and the standing
prohibition saying so is left unedited: every carve-out routes to the stop Step
7 already had. Only the ordinary terminus moved.

Two things the reference implementation has are recorded here as unable to
apply. There is no round-scoped dispatch, because this port passes its agents
nothing but a task-file path — so round two is a full re-review, which forgoes
a token saving but not the evidence. And there is no durable round-count file:
the plugin writes no state outside the goal directory, and its `## Review
Report` is append-or-replace, so round one's report is overwritten and cannot
serve as the tally either.

### Added — a cosmetic finding is a disposition, and an all-cosmetic round ends the loop (W2172)

An `issues[]` entry may carry an optional boolean `cosmetic` (canon entry
`cosmetic-finding-class`). It is a disposition, not a fourth severity: the entry
keeps its place, its severity and its category, and the top-level verdict is
decided exactly as before. Three shapes are refused — beside any severity other
than `minor`, beside `category: "security"` at any severity, and any value that
is not a real boolean. **The security exclusion ships in the same block as the
flag**, because a port carrying the flag without it would be worse off than one
carrying neither.

The flag is documented locally rather than by citation, on the ground this file
already gives for `security_considerations`: a citation into another repository
cannot be checked from this one. Only the three keys the workflow actually reads
are restated — `severity`, `category`, `cosmetic` — because a fuller local table
becomes a second definition free to drift from the one it was copied from. No
`issue_counts` key was added; it has no consumer here and no rule requires it,
and its absence is pinned negatively.

A `changes_requested` round whose entries are every one of them a real-boolean
`cosmetic` on a non-security `minor`, **with no escalation standing**, does not
increment and does not loop. Every one of those is a conjunct of when the branch
fires, not an observation about what it reads — the branch runs before the
increment, so it never reaches the ceiling's carve-outs and needs each guard of
its own. Step 7 re-reads severity and category itself rather than trusting the
flag, because this port has no submission step and no validator: the report is
written to a file and read straight back, so the reviewer's refusals are
producer-side convention and Step 7 is the only downstream there is.

### Fixed — an approval could carry findings, and the prose fallback read a refusal as one (W2172)

The reviewer's summary-line rule emitted "Approved" whenever there were no
critical or important issues, which let a `minor` carrying
`category: "security"` ride an approval into Step 8, past every carve-out, to be
recorded rather than fixed. `approved` now requires an **empty** `issues[]`,
every severity with `minor` named explicitly, and the top-level verdict
vocabulary — the one field Step 7 actually reads — is documented locally for the
first time. Step 7 additionally refuses a non-conforming approval that carries
findings, routing it into the `changes_requested` branch so it increments and is
bounded like any other refusal rather than looping unbounded.

The JSON-parse fallback substring-matched `"Approved"` first and unanchored, so
a non-conforming summary line reading `Not Approved — 3 issues found` matched —
and non-conforming reports are the only ones that reach this path, since a
conforming one emits JSON. It now tests for refusal first, matches the
affirmative only at the start of the line, and requires the `### Issues`
subsection to be empty. No terminus wording anywhere in the skill may contain
the token that fallback keys on, and the skill says so.

Step 8's review-outcome contract asserted the status is `approved` "by
contract", which both new termini falsify; it now has a third shape that cites
the status the report actually carries and forbids reporting a refused review as
approved. The reviewer's cited `schema_version` moves to the version where the
`cosmetic` key arrived upstream, pinned negatively so a half-done bump across
its two citation sites cannot pass.

### Not applicable — the fleet `dispatch_count` key has nothing to sit on here (W2172)

The canon's `dispatch-count-telemetry` entry puts an optional integer on a
`workflow_steps` entry and binds it to a set of reading limits. This plugin
emits no `workflow_steps` object — its telemetry is a bare array in a committed
markdown file — and has no completion endpoint, so there is no entry in a
submitted payload for the key to sit on and no consumer that could carry the
limits. The canon already records this port `not_applicable`; the grounds its
row cites are now stated in the port under the key's own name, where a reader
looking for the rule will find them, rather than only under a neighbouring
heading.

A second fact is recorded beside it and deliberately labelled differently: the
port's one-entry-per-name telemetry rule, which totals duration across
dispatches, is a design decision taken here rather than a structural
impossibility. Adopting the key would mean revisiting it. Conflating the two
would misfile a chosen divergence as a cannot-apply. **No anchor was added** —
an anchor on a narrowed cell claims a compliance the port does not have.

### Fixed — the ceiling could not evaluate its own security carve-out on the prose-fallback path (W2172)

The reviewer's rendered `### Issues` bullet carries severity, `file:line` and a description — **no `category`**, which lives only in the fenced JSON block. So on a report resolved by the prose fallback the security carve-out had nothing to select on, and the record bullet's instruction to list each finding by `severity`, `category` and `file:line` could not be complied with. This release scoped only the all-cosmetic branch out of that path and said nothing about the record disposition, leaving the guarantee that a `critical` or a security finding never reaches a Completion Summary unbacked on exactly the path carrying the least information.

Reaching the ceiling with a prose-only report now takes the stop path. Recording is available only where the fields the carve-outs turn on are present. Fixed in all three lite ports before any was released, since all three ship the same rendering template and the same scoping sentence.

### Fixed — three restatements of the ceiling contradicted the rule they restate (W2172)

All three found by review, none caught by the suite, and all three the same shape: the change edited Step 7 and left a downstream summary describing the behaviour it replaced.

The `## Edge cases` ceiling bullet still read as an unconditional stop, byte-identical to its pre-change form, while Step 7 now records remaining `important` and `minor` findings and completes. An agent consulting the failure-modes list — the section whose job is exactly this terminal state — would stop the task incomplete on the path the change exists to make complete. Both sibling ports had rewritten the same bullet; this one was missed.

The new re-dispatch-once rule for a failed reviewer dispatch was contradicted in two places: the Edge-cases dispatch bullet and the quick-reference card's self-described "complete list" of what stops the drive. A transient first failure would have aborted the whole goal drive, discarding the free retry Step 7 had just granted.

The quick-reference card also had no entry for the release's headline behaviour. It is the file's designated index into the gates, so it now carries the two termini that complete without an approval — and the note that neither is available on the prose-fallback path.

### Fixed — a closed exception list foreclosed the documented no-review branch (W2172)

The tightened Step 8 conjunction enumerated the two sanctioned non-approval termini as "the only exceptions", which excluded the `skip-all` no-review branch that the same step requires to reach Step 8. The pre-change sentence was merely silent about that path; making the list explicit turned silence into a contradiction. The no-review branch is now named as a different case rather than a third exception — the first conjunct is vacuous there, and the two escalation conjuncts still bind, which matters because Step 6c is gated independently of the decision matrix and a `skip-all` task can genuinely carry a real security consideration.

### Fixed — the summary line and the top-level verdict could disagree (W2172)

The reviewer's prose summary line required an empty `issues[]` and met acceptance criteria; the top-level `status` rule added below it carried a third condition the summary line did not, that no section verdict is `failed`. A `failed` `testing_strategy` with an empty `issues[]` is reachable here, and there the reviewer would have written "Approved" in the human-readable line beside a `changes_requested` verdict — in the file this port calls its whole audit trail. The two rules now state the same three conditions.

The critical carve-out also regained the fleet's closing guard, **Never record a `critical` and complete.**, which both sibling ports carry at that position and this port had dropped, plus the clarification that its extra round is a full re-review since this port passes its agents no parameters.

### Fixed — three restatements that survived the round-2 sweep (W2172)

Found by the round-2 review, which approved the change with these outstanding, and fixed after it — so they carry no review of their own.

The new prose-fallback paragraph restated Step 8's guarantee without its scoping, as though a `critical` or a security finding never appears in a Completion Summary at all. Step 8 scopes it to the recorded-rather-than-fixed bullet, and separately **mandates** recording a *discovered* Critical with its provenance label and carrying it into `goal.md`. A reader taking the unscoped form at face value could have suppressed that mandatory bullet, dropping a real finding from the port's only audit trail. Now scoped as Step 8 scopes it.

The quick-reference card's new block headed "exactly two, both in Step 7" reintroduced one section later exactly the closed-list shape that was removed from the Step 8 conjunction this round: the no-review branch is a third Step 7 path that completes without an approval. The card now carries the reviewed-task qualifier and points at the clean-skip block beside it.

The security-escalation branch's standing prohibition was deliberately left unedited and its normative half is still true — no second cap, and the carve-out routes to the stop Step 7 already had. Its trailing *rationale* had gone stale: exhausting the loop on a consideration is now equivalent to exhausting it on a review finding only for a `critical` or a security one. The rationale is corrected; the prohibition itself is untouched.

All three are the same class as the three fixed earlier in the round — a rule restated in a second place that drifts from the rule. That class is the whole of this release's residual risk, and the presence-check pins cannot see it.

### Fixed — the workflow skill described the canon's reason_code row as deferred (W2172)

The row was moved to `not_applicable` by D302, on the ground that `deferred`
selects which checks run rather than saying how settled a decision is. The
skill, its test comment and the entries above still described the old status.
Corrected in all three; the structural argument and the reopen condition are
unchanged, and the absent anchor remains correct.

### Added — the ported rules are pinned by this port's own suite (W2172)

Both ported rules land as prose: the TypeScript under `src/` wires hooks and the
activation marker and never reads a review verdict, so there is no runtime to
enforce them in, and putting a counter there would mean inventing state nothing
consults. The Bun suite is therefore the only mechanical bound the repository
has, and the skill says plainly that it is a CI gate rather than something a
live drive runs.

Pins were added covering the ceiling and its performing clamp, each of the four
ceiling dispositions including the non-renewal of the `critical` carve-out and
the judge-by-subject clause, the all-cosmetic branch's escalation conjunct and
its severity/category re-check, the non-conforming-approval routing, the
tightened fallback, Step 8's non-approval shape, the redaction rule at both
recorded-finding write sites, both canon anchors at exactly one occurrence, and
negative pins proving no second cap identifier, no `issue_counts` and no anchor
on a narrowed cell.

**Each pin was mutation-tested against the clause it quotes** — that clause
deleted on a verified copy, the suite required to go red on that named test,
the clause restored. Every one binds its own needle.

**That is a narrower claim than it sounds, and review proved why.** A pin binds
the sentence it quotes, not the proposition a reader takes from its name. The
pin named for bounding the `critical` carve-out quoted only the non-renewal
sentence, so deleting the grant it bounds — the one further round itself —
passed the whole suite green; and the clamp pin quoted the formula rather than
the value, so reverting the Inputs-table default was caught only by `smoke.sh`.
Both now pin both halves. Read a pin's coverage from its needle, never from its
name.

**Two limits, stated rather than left implied.** These are presence checks:
they pin a clause against silent deletion and cannot detect a contradiction
added elsewhere in the file — which is how a stale ceiling bullet survived, see
below. And the staleness pin originally tested four digit literals, so a stale
claim phrased entirely in words passed it; it now pins the wording too.


### Added — canon anchors for `decision-matrix-authority` and `row-precedence` (W2119)

The port's workflow skill now carries a `<!-- canon:<id> v<version> -->` anchor
beside each of the two rules it states in its own voice: `row-precedence` beside
the instruction to read the matrix rows top to bottom, and
`decision-matrix-authority` beside the statement that the table is normative on
its own here. Neither anchor restates the rule's substance — the canon owns
that, and a second copy of it in a port is the drift the anchors exist to catch.
`test/skills.test.ts` pins both — binding each anchor to the first line of the
paragraph it governs, so the assertions check placement and not merely
presence — and pins that neither is duplicated. The release gate's own scan is
presence-and-version only and context-free, so an anchor drifting away from its
rule would still report `ok` there.

A short **Canon-governed** note now attributes the matrix rows and the
row-shape paragraphs below to `row-precedence` rather than to
`decision-matrix-authority`, whose anchor precedes them. Without it a
maintainer editing `No separate defect row` — which the canon's `applies_to`
reason for this port quotes — is prompted for the wrong entry. stride resolves
the same ambiguity the same way in its own workflow skill.

No anchor was added for `reason-code-vocabulary`. The canon records this port's
row as `not_applicable`, and an anchor on a narrowed cell would report a
compliance the port does not have; the test asserts its absence for that reason.

### Fixed — the workflow skill's description of its own canon row (W2119)

The `reason_code` section said the canon "marks it required for every port" and
that the drift check "reports the cell missing", with the canon's row named as
the thing still to correct. All three were true when written and none is now:
the canon records per-port applicability, this port's row is `not_applicable`
with the same structural reason the section gives, and the check reads the cell
as narrowed rather than missing. The structural argument, and the condition
under which it reopens, are unchanged.

Documentation and tests only. No rule, flow or reference implementation moved.

## [0.1.0] - 2026-08-24

First release. The OpenCode port of `stride-lite`: it turns a prompt into
Stride-shaped goal and task markdown on disk, and runs the hook sections a
project writes in `.stride_lite.md`. It talks to no server and reads no
credentials.

**Installing it is two steps, and neither works alone.** Registering the plugin
in `opencode.json` starts the hook layer but creates no skills; OpenCode does
not auto-discover skills or agents from inside an installed plugin. Running
`install.sh` (or `install.ps1`) copies them to the discovery paths. Skipping the
second step is a silent partial install — the plugin loads, nothing errors, and
the commands simply are not there. See the README.

**This release is built from what `stride-lite` ships today, and is not at
parity with it.** The behaviours it does not have are listed in the README's
"Not yet ported from stride-lite" section rather than left for a future reader
to rediscover by diffing the two plugins.

### Added

- `install.sh` and `install.ps1`: step two of the two-step install, with a
  per-path clobber refusal that copies nothing when it refuses, and a post-copy
  verification that compares bytes and exits non-zero naming every missing or
  corrupt file.
- A README documenting the two-step install and the silent partial install that
  follows from skipping either half, the discovery paths, the security model,
  and a does-NOT block — with tests asserting the claims rather than the words.
- `AGENTS.md`: the Claude Code to OpenCode tool-name mapping, the installer
  contract and its deliberate divergences, and the hard rules.
- A smoke stage asserting the documented counts against both the repository and
  what `install.sh` actually delivers.
- Vendored stride-lite's fixture corpus (`fixtures/`) at commit `ffb670b`, with
  `fixtures/README.md` recording the source commit and the per-file hashes, and
  byte-identity stages in `test/smoke.sh` that pin all three files offline and
  diff them against stride-lite when it is on disk.
- Pinned the `goal.md` template block, which until now was extracted by nothing
  and compared to nothing — it could have been rewritten with the suite green.
- A conformance stage asserting each fixture carries its template's `## `
  headings in the same order, derived from the template at check time.
- Vendored both template blocks under `fixtures/templates/`, so a template
  failure prints a real `diff -u` offline instead of two hashes — the only case
  a consumer ever has.
- A stage that resolves the recorded stride-lite commit in that repository and
  compares the vendored files — artifacts and templates alike — against that
  commit's content rather than against a moving working tree.

- Repository scaffold: `package.json`, `tsconfig.json`, `.gitignore`, `LICENSE`,
  a `README` stub and this changelog, plus the empty `skills/`, `agents/`,
  `commands/`, `lib/` and `fixtures/` directories the port fills in.
- The `create-goal`, `create-task` and `init` skills, with OpenCode frontmatter
  and activation descriptions, the decomposer dispatched by `@mention`, and
  `test/smoke.sh` enforcing template parity under `bun test`.
- The `create-goal`, `create-task` and `init` commands as thin shells that parse
  arguments and activate their skill, documented in the README with copy-paste
  examples.
- The activation-marker gate: `src/gate.ts` with a four-hour freshness window and
  a plugin-specific override, wired in after trigger detection and failing open so
  a missing marker never blocks a tool call.
- The workflow orchestrator skill: the eight-step loop with its activation and
  termination contracts, the review cap, the decision matrix, the Bash scope and
  the PENDING-to-IMPLEMENTED archive move, with the hook-execution contract
  written against this plugin rather than a Claude Code hook file.
- The three ported agents — `create-decomposer` (no tool access), `task-explorer`
  and `task-reviewer` — in OpenCode's agent format, with their tool grants
  declared explicitly and asserted by tests.
- Packaging exclusions in the `files` list, so transient artifacts (`.env`,
  `*.local`, the activation marker, exploratory-testing output) cannot be
  published from inside the packed directories. A bare directory entry in
  `files` is recursive and overrides `.gitignore`, so these have to be stated
  explicitly.
