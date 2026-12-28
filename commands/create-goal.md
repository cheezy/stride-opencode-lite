---
description: >-
  Turn a free-text prompt plus an optional requirements directory into a written goal directory at `<output-dir>/<slug>/` containing one `goal.md` and one `taskN.md` per child task — readable markdown mirroring the Stride goal/task field contracts. Never POSTs to any API. Usage: `<prompt> [--requirements-dir <path>] [--output-dir <path>]`, defaulting `--requirements-dir` to `docs/requirements` and `--output-dir` to `docs/implementation/PENDING`.
---

# create-goal

Drive the end-to-end create-goal flow: parse the invocation, load any requirements text, dispatch the decomposer, slugify the goal title, resolve a unique output directory, and write `goal.md` plus one `taskN.md` per child task.

**All orchestration lives in `skills/stride-opencode-lite-create-goal/SKILL.md`** — including the validation gates that fire before any file is written. This command is the surface: it parses `$ARGUMENTS` and activates the skill.

## What to do

Follow these steps in order. Do NOT skip steps.

### Step 1: Parse `$ARGUMENTS`

Usage:

```
<prompt> [--requirements-dir <path>] [--output-dir <path>]
```

Hand the unmodified argument string to the `stride-opencode-lite-create-goal` skill. It runs its helper `parse_args` to extract:

- `PROMPT` — the positional argument(s), space-joined; after a lone `--`, every word belongs to it
- `REQUIREMENTS_DIR` — the value of `--requirements-dir <path>` or `--requirements-dir=<path>`, default `docs/requirements`
- `OUTPUT_DIR` — the value of `--output-dir <path>` or `--output-dir=<path>`, default `docs/implementation/PENDING`

When the prompt is missing, or an option is unknown or has no value, the skill says so in one line, stops and writes nothing. **Do NOT pre-validate or default the prompt at this layer** — the skill owns that contract, and defaulting here would make the two layers disagree about what an empty invocation means.

### Step 2: Activate the `stride-opencode-lite-create-goal` skill

Activate the skill and pass `$ARGUMENTS` through verbatim.
The skill walks every flow step documented in `skills/stride-opencode-lite-create-goal/SKILL.md`:

1. `parse_args` — extract the prompt and both flags
2. `load_requirements_dir` — read the requirements directory, non-fatal when missing
3. Start the agent `stride-opencode-lite-create-decomposer` with a tool call, in `mode=goal`
4. `slugify` — normalise the goal title
5. `resolve_output_path` with `kind=dir` — produce a unique `<output-dir>/<slug>/`
6. Render and write the `goal.md`
7. Render and write one `taskN.md` per child task
8. Print the final directory path

**This list mirrors the skill; it does not define it.** The skill owns the flow, and the introducing sentence deliberately says "every flow step" rather than naming a number, so the list can gain or lose an entry without this prose becoming false.

### Step 3: Surface the result

Pass the skill's final stdout to the user verbatim. It prints the resolved directory path and the file list — that is the entire output. This command does NOT add a summary, ask follow-up questions, or chain into another tool.

## Defaults

| Flag | Default |
|---|---|
| `--requirements-dir` | `docs/requirements` |
| `--output-dir` | `docs/implementation/PENDING` |

With both defaults the goal directory lands at `docs/implementation/PENDING/<slug>/` — a sibling of any `docs/implementation/PENDING/tasks/<slug>.md` files the create-task command produces.

## What this command does NOT do

- **No business logic in this file.** Decomposition, validation, slugification, path resolution and rendering all happen in the skill and the helpers it holds. A command that starts making decisions is a command that has to be kept in sync with a skill that already makes them.
- **Never POSTs to any API.** The output is markdown on disk; any follow-up is the user's choice.
- **Never overwrites an existing goal directory.** The `resolve_output_path` contract handles collisions by suffixing `-2`, `-3`, and so on.
- **Never asks the user mid-flow.** The prompt and the requirements directory are the entire input. If they are thin, the decomposer makes conservative choices and records them in `decomposition_notes`.
