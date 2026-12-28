# parse_args

Pure function that extracts the user prompt, the `--requirements-dir` option, and the `--output-dir` option from the arguments of a creation skill. Prints three assignment lines on stdout (`OUTPUT_DIR=...`, `REQUIREMENTS_DIR=...`, `PROMPT=...`), which the caller evals. `--requirements-dir` defaults to `docs/requirements` and `--output-dir` defaults to `docs/implementation/PENDING`.

## Contract

| Parameter | Type | Required | Notes |
|---|---|---|---|
| `argv` | positional + options | yes | The words that the person typed, each as one argument. Positional arguments concatenate (space-joined) into `PROMPT`; options may stand before, between and after them. |

**Returns:** three assignments on stdout, each value in single quotes, and each single quote inside a value written as `'\''`:

```
OUTPUT_DIR='<path>'
REQUIREMENTS_DIR='<path>'
PROMPT='<prompt>'
```

`PROMPT` comes last, since it is the only one that is likely to be long or to have several lines. The quoting is written out in the helper: `printf '%q'` gives other text in each shell.

Callers keep the exit code apart from the eval, since `eval "$(parse_args "$@")"` runs on after a refusal. They set `LC_ALL=C` before the first line with a value: in a locale such as `ja_JP.eucJP`, bash takes some bytes and the quote behind them as one letter, and what follows then stands outside the quotes.

```bash
LC_ALL=C
set -- "$@"              # → in a skill, the typed words stand here
ASSIGNMENTS="$(parse_args "$@")" || exit 1
eval "$ASSIGNMENTS"
echo "$PROMPT"           # → the user prompt
echo "$REQUIREMENTS_DIR" # → the requirements directory
echo "$OUTPUT_DIR"       # → the output directory
```

**Exit codes:**

| Code | Meaning |
|---|---|
| 0 | Arguments parsed; three assignments on stdout |
| 1 | An option without a value, or an option that the helper does not know |
| 2 | The prompt is missing or blank |

On 1 and 2 stdout is empty and stderr holds one line that says what is wrong.

## Recognized flags

| Flag | Default | Notes |
|---|---|---|
| `--requirements-dir <path>` | `docs/requirements` | Directory passed to `load_requirements_dir`. May be absolute or relative. Not validated for existence here — `load_requirements_dir` handles missing dirs non-fatally. |
| `--output-dir <path>` | `docs/implementation/PENDING` | Directory passed to `resolve_output_path` as `base_dir`. May be absolute or relative. Not validated for existence here — callers `mkdir -p` after resolving. |

Both forms work: `--name value` and `--name=value`. A value may not be empty and may not start with a dash, so a forgotten value never swallows the next option; write `./-name` for a folder whose name starts with a dash. A leading `~/` becomes the home folder, since quoting keeps the shell from doing that.

Any other word that starts with a dash and a further character is refused, so a mistyped option never ends up in the prompt while its default is used. A lone `--` ends the options: everything after it is prompt text. A lone `-` is prompt text, and so is an argument that starts with a dash and a space.

## Defaults

The defaults MUST be the literal strings `docs/requirements` and `docs/implementation/PENDING` — relative paths from the project root. The caller is responsible for `cd`-ing to the project root before invoking the skill; the helper does NOT resolve to an absolute path.

Why these specific defaults are non-negotiable:

- `docs/requirements` is where requirements docs land (produced by ideation skills in sibling plugins and consumed by the surface skills here). Changing it breaks the implicit contract across the plugin families.
- `docs/implementation/PENDING` is where `stride-opencode-lite-create-goal` lands its goal directories (and `stride-opencode-lite-create-task` its single-task files). The path includes `implementation/` to distinguish goal artifacts from raw requirements; downstream tooling (post-processing scripts, CI, archival) keys on this directory shape.

## Pitfalls

- **Do not default `--requirements-dir` to anything other than `docs/requirements`.** Cross-skill contract.
- **Do not default `--output-dir` to anything other than `docs/implementation/PENDING`.** Same contract.
- **Do not take the next option as a value.** `--requirements-dir --output-dir x` is an error, not a folder named `--output-dir`.
- **Do not put an unknown option into the prompt.** The command would run on with the default folder.
- **Do not weaken the quoting.** The caller evals the output, and the prompt is free text: a value that can end its quotes runs as a command.
- **Do not name a variable `path` or `status`, and do not declare one twice.** Both break the helper in zsh, which is the shell that OpenCode uses on a Mac.
- **Do not write a dollar sign directly followed by a digit; write `${1}`.** OpenCode 1 also offers each skill as a command, and fills such marks in its text with the command's arguments.
- **Do not interpret the prompt.** Concatenation is verbatim.
- **Do not search for quotes in the person's locale.** In some locales, such as `ja_JP.SJIS`, zsh takes a single quote and the byte before it as one letter, and the quote would stay as it is. Set `LC_ALL=C` before the search.

## Reference implementation

```bash
parse_args() {
  local requirements_dir="docs/requirements"
  local output_dir="docs/implementation/PENDING"
  local prompt="" options="yes" name value quoted

  while [ $# -gt 0 ]; do
    if [ "$options" = "no" ]; then
      prompt="${prompt:+$prompt }${1}"
      shift
      continue
    fi
    case "${1}" in
      --)
        options="no"
        shift
        continue
        ;;
      --requirements-dir=* | --output-dir=*)
        name="${1%%=*}"
        value="${1#*=}"
        shift
        ;;
      --requirements-dir | --output-dir)
        name="${1}"
        value="${2:-}"
        shift
        if [ $# -gt 0 ]; then shift; fi
        ;;
      -[![:space:]]*)
        printf 'parse_args: unknown option: %s (put -- before prompt text that starts with a dash)\n' "${1%%[[:space:]]*}" >&2
        return 1
        ;;
      *)
        prompt="${prompt:+$prompt }${1}"
        shift
        continue
        ;;
    esac
    case "$value" in
      "" | -*)
        printf 'parse_args: %s requires a value\n' "$name" >&2
        return 1
        ;;
      "~/"*) value="$HOME/${value#??}" ;;
    esac
    case "$name" in
      --requirements-dir) requirements_dir="$value" ;;
      --output-dir) output_dir="$value" ;;
    esac
  done

  case "$prompt" in
    *[![:space:]]*) ;;
    *)
      echo "parse_args: prompt is required (supply at least one positional argument)" >&2
      return 2
      ;;
  esac

  # The caller evals these lines, so each value stands in single quotes, and
  # each single quote in it is written so that it cannot end them. The search is
  # by bytes: in some locales zsh takes a quote and the byte before it as one letter.
  local LC_ALL=C
  for name in OUTPUT_DIR REQUIREMENTS_DIR PROMPT; do
    case "$name" in
      PROMPT) value="$prompt" ;;
      REQUIREMENTS_DIR) value="$requirements_dir" ;;
      OUTPUT_DIR) value="$output_dir" ;;
    esac
    quoted=""
    while :; do
      case "$value" in
        *"'"*)
          quoted="$quoted${value%%"'"*}'\\''"
          value="${value#*"'"}"
          ;;
        *) break ;;
      esac
    done
    printf "%s='%s'\n" "$name" "$quoted$value"
  done
}
```

## Examples

**Prompt only — defaults apply:**

```bash
parse_args "Add real-time notifications for board comments"
# OUTPUT_DIR='docs/implementation/PENDING'
# REQUIREMENTS_DIR='docs/requirements'
# PROMPT='Add real-time notifications for board comments'
```

**Both forms, with options between the words of the prompt:**

```bash
parse_args --output-dir=/tmp/out "Refactor" --requirements-dir /tmp/r "the auth"
# OUTPUT_DIR='/tmp/out'
# REQUIREMENTS_DIR='/tmp/r'
# PROMPT='Refactor the auth'
```

**A quote in the prompt:**

```bash
parse_args "Fix Bob's login"
# PROMPT='Fix Bob'\''s login'
```

**Prompt text that starts with a dash:**

```bash
parse_args --output-dir build -- --force should ask first
# OUTPUT_DIR='build'
# PROMPT='--force should ask first'
```

**No prompt:**

```bash
parse_args
# stderr: parse_args: prompt is required (supply at least one positional argument)
# exit:   2
```

**An option without a value:**

```bash
parse_args "Add notifs" --requirements-dir
# stderr: parse_args: --requirements-dir requires a value
# exit:   1
```

**An unknown option:**

```bash
parse_args "Add notifs" --output build
# stderr: parse_args: unknown option: --output (put -- before prompt text that starts with a dash)
# exit:   1
```

## Edge cases

- **An option appears more than once** — the last one wins.
- **`--requirements-dir ""` and `--output-dir=`** — refused like a missing value.
- **A prompt of spaces only** — refused like a missing prompt.
- **A prompt with quotes, dollar signs, backquotes or line breaks** — comes back unchanged after the eval, and nothing in it runs.
- **An unknown option with a value** — the message names the option's first word, up to a space.
- **`~` or `~name` in a value** — only a leading `~/` is replaced; the others stay as written.
