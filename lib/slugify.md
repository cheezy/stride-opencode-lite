# slugify

Pure function that turns a title of any script, any length and any number of lines into one filesystem-safe name. Used by both creation skills (`stride-opencode-lite-create-goal` and `stride-opencode-lite-create-task`) for the folder or file name of what they write.

## Contract

| Parameter | Type | Required | Notes |
|---|---|---|---|
| `title` | string | yes | Free text; whitespace, line breaks, punctuation, mixed case and any script are expected |
| `fallback` | string | no | The name to use when the title has nothing to make a name from. Defaults to `untitled`; the skills pass `goal` or `task` |

**Returns:** the slug on stdout, no trailing newline.

**Exit codes:**

| Code | Meaning |
|---|---|
| 0 | Slug produced; written to stdout |
| 1 | The title was empty |

## Slug rules

The slug is the result of applying these transformations in order to `title`:

1. **Write accented Latin letters without their accent**: every letter from `a` to `z` with accents in Unicode's blocks Latin-1 Supplement, Latin Extended-A, Latin Extended-B and Latin Extended Additional, and `đ`, `ð`, `ħ`, `ı`, `ł`, `ø` and `ŧ`. Write `ß` as `ss`, `æ` as `ae`, `œ` as `oe`, `þ` as `th` and `ŋ` as `ng`. An accent that is stored as a mark of its own is dropped.
2. **Lowercase** `A` to `Z`.
3. **Replace every run of other characters with a single dash.** Replace, never delete — preserves word boundaries so `"Add Notifications!"` becomes `add-notifications`, not `addnotifications`. A line break is such a character, so the result is always one line.
4. **Trim the dash at the start, cut to 75 characters, and trim the dash at the end.**
5. **Use the fallback** when nothing is left.

The result matches `^[a-z0-9]+(-[a-z0-9]+)*$` — lowercase alphanumerics separated by single dashes. It can hold no slash, no dot and no leading dash. It has at most 75 characters, so that it stays within 80 with the longest suffix that `resolve_output_path` adds, `-1000`.

## Pitfalls

- **Do not use `String.to_atom`-style conversions on user input.** The slug must remain a plain string. Atoms (in Elixir) or symbols (in Ruby) on user input leak memory and create attack surface.
- **Do not silently delete non-alphanumeric characters.** Replacement-with-dash preserves word boundaries; deletion fuses adjacent words and produces unreadable slugs.
- **Do not depend on the locale.** Set `LC_ALL=C` for `sed` and `tr`, so that both work on bytes: macOS's `sed` stops at text that is not valid in the locale, and character classes differ between systems.
- **Do not write a dollar sign directly followed by a digit; write `${1}`.** OpenCode 1 also offers each skill as a command, and fills such marks in its text with the command's arguments.
- **Do not emit a trailing newline.** Callers concatenate the slug into paths (`"${dir%/}/${slug}/"`); a trailing `\n` corrupts the path.

## Reference implementation

```bash
slugify() {
  local slug marks
  if [ -z "${1:-}" ]; then
    echo "slugify: empty input" >&2
    return 1
  fi
  # The accents that some keyboards and file systems store as separate marks.
  marks="$(printf '\314[\200-\277]|\315[\200-\257]')"
  slug="$(printf '%s' "${1:-}" \
    | LC_ALL=C command sed -E \
      -e "s/$marks//g" \
      -e 's/À|Á|Â|Ã|Ä|Å|à|á|â|ã|ä|å|Ā|ā|Ă|ă|Ą|ą|Ǎ|ǎ|Ǟ|ǟ|Ǡ|ǡ|Ǻ|ǻ|Ȁ|ȁ|Ȃ|ȃ|Ȧ|ȧ|Ḁ|ḁ|Ạ|ạ|Ả|ả|Ấ|ấ|Ầ|ầ|Ẩ|ẩ|Ẫ|ẫ|Ậ|ậ|Ắ|ắ|Ằ|ằ|Ẳ|ẳ|Ẵ|ẵ|Ặ|ặ/a/g' \
      -e 's/Ḃ|ḃ|Ḅ|ḅ|Ḇ|ḇ/b/g' \
      -e 's/Ç|ç|Ć|ć|Ĉ|ĉ|Ċ|ċ|Č|č|Ḉ|ḉ/c/g' \
      -e 's/Ď|ď|Ḋ|ḋ|Ḍ|ḍ|Ḏ|ḏ|Ḑ|ḑ|Ḓ|ḓ|đ|ð|Đ|Ð/d/g' \
      -e 's/È|É|Ê|Ë|è|é|ê|ë|Ē|ē|Ĕ|ĕ|Ė|ė|Ę|ę|Ě|ě|Ȅ|ȅ|Ȇ|ȇ|Ȩ|ȩ|Ḕ|ḕ|Ḗ|ḗ|Ḙ|ḙ|Ḛ|ḛ|Ḝ|ḝ|Ẹ|ẹ|Ẻ|ẻ|Ẽ|ẽ|Ế|ế|Ề|ề|Ể|ể|Ễ|ễ|Ệ|ệ/e/g' \
      -e 's/Ḟ|ḟ/f/g' \
      -e 's/Ĝ|ĝ|Ğ|ğ|Ġ|ġ|Ģ|ģ|Ǧ|ǧ|Ǵ|ǵ|Ḡ|ḡ/g/g' \
      -e 's/Ĥ|ĥ|Ȟ|ȟ|Ḣ|ḣ|Ḥ|ḥ|Ḧ|ḧ|Ḩ|ḩ|Ḫ|ḫ|ẖ|ħ|Ħ/h/g' \
      -e 's/Ì|Í|Î|Ï|ì|í|î|ï|Ĩ|ĩ|Ī|ī|Ĭ|ĭ|Į|į|İ|Ǐ|ǐ|Ȉ|ȉ|Ȋ|ȋ|Ḭ|ḭ|Ḯ|ḯ|Ỉ|ỉ|Ị|ị|ı/i/g' \
      -e 's/Ĵ|ĵ|ǰ/j/g' \
      -e 's/Ķ|ķ|Ǩ|ǩ|Ḱ|ḱ|Ḳ|ḳ|Ḵ|ḵ/k/g' \
      -e 's/Ĺ|ĺ|Ļ|ļ|Ľ|ľ|Ḷ|ḷ|Ḹ|ḹ|Ḻ|ḻ|Ḽ|ḽ|ł|Ł/l/g' \
      -e 's/Ḿ|ḿ|Ṁ|ṁ|Ṃ|ṃ/m/g' \
      -e 's/Ñ|ñ|Ń|ń|Ņ|ņ|Ň|ň|Ǹ|ǹ|Ṅ|ṅ|Ṇ|ṇ|Ṉ|ṉ|Ṋ|ṋ/n/g' \
      -e 's/Ò|Ó|Ô|Õ|Ö|ò|ó|ô|õ|ö|Ō|ō|Ŏ|ŏ|Ő|ő|Ơ|ơ|Ǒ|ǒ|Ǫ|ǫ|Ǭ|ǭ|Ȍ|ȍ|Ȏ|ȏ|Ȫ|ȫ|Ȭ|ȭ|Ȯ|ȯ|Ȱ|ȱ|Ṍ|ṍ|Ṏ|ṏ|Ṑ|ṑ|Ṓ|ṓ|Ọ|ọ|Ỏ|ỏ|Ố|ố|Ồ|ồ|Ổ|ổ|Ỗ|ỗ|Ộ|ộ|Ớ|ớ|Ờ|ờ|Ở|ở|Ỡ|ỡ|Ợ|ợ|ø|Ø/o/g' \
      -e 's/Ṕ|ṕ|Ṗ|ṗ/p/g' \
      -e 's/Ŕ|ŕ|Ŗ|ŗ|Ř|ř|Ȑ|ȑ|Ȓ|ȓ|Ṙ|ṙ|Ṛ|ṛ|Ṝ|ṝ|Ṟ|ṟ/r/g' \
      -e 's/Ś|ś|Ŝ|ŝ|Ş|ş|Š|š|Ș|ș|Ṡ|ṡ|Ṣ|ṣ|Ṥ|ṥ|Ṧ|ṧ|Ṩ|ṩ/s/g' \
      -e 's/Ţ|ţ|Ť|ť|Ț|ț|Ṫ|ṫ|Ṭ|ṭ|Ṯ|ṯ|Ṱ|ṱ|ẗ|ŧ|Ŧ/t/g' \
      -e 's/Ù|Ú|Û|Ü|ù|ú|û|ü|Ũ|ũ|Ū|ū|Ŭ|ŭ|Ů|ů|Ű|ű|Ų|ų|Ư|ư|Ǔ|ǔ|Ǖ|ǖ|Ǘ|ǘ|Ǚ|ǚ|Ǜ|ǜ|Ȕ|ȕ|Ȗ|ȗ|Ṳ|ṳ|Ṵ|ṵ|Ṷ|ṷ|Ṹ|ṹ|Ṻ|ṻ|Ụ|ụ|Ủ|ủ|Ứ|ứ|Ừ|ừ|Ử|ử|Ữ|ữ|Ự|ự/u/g' \
      -e 's/Ṽ|ṽ|Ṿ|ṿ/v/g' \
      -e 's/Ŵ|ŵ|Ẁ|ẁ|Ẃ|ẃ|Ẅ|ẅ|Ẇ|ẇ|Ẉ|ẉ|ẘ/w/g' \
      -e 's/Ẋ|ẋ|Ẍ|ẍ/x/g' \
      -e 's/Ý|ý|ÿ|Ŷ|ŷ|Ÿ|Ȳ|ȳ|Ẏ|ẏ|ẙ|Ỳ|ỳ|Ỵ|ỵ|Ỷ|ỷ|Ỹ|ỹ/y/g' \
      -e 's/Ź|ź|Ż|ż|Ž|ž|Ẑ|ẑ|Ẓ|ẓ|Ẕ|ẕ/z/g' \
      -e 's/ß|ẞ/ss/g; s/æ|ǽ|ǣ|Æ|Ǽ|Ǣ/ae/g; s/œ|Œ/oe/g; s/þ|Þ/th/g; s/ŋ|Ŋ/ng/g' \
    | LC_ALL=C command tr 'A-Z' 'a-z' \
    | LC_ALL=C command tr -cs 'a-z0-9' '-')"
  slug="${slug#-}"
  # 75, so that the name stays within 80 with the longest suffix, -1000.
  slug="$(printf '%.75s' "$slug")"
  slug="${slug%-}"
  printf '%s' "${slug:-${2:-untitled}}"
}
```

## Examples

| Input | Output | Exit |
|---|---|---|
| `Add real-time notifications` | `add-real-time-notifications` | 0 |
| `  Multiple   spaces & symbols!! ` | `multiple-spaces-symbols` | 0 |
| `Café résumé` | `cafe-resume` | 0 |
| `UPPERCASE` | `uppercase` | 0 |
| `___under_scores___` | `under-scores` | 0 |
| `42-already-a-slug` | `42-already-a-slug` | 0 |
| `通知を追加` with the fallback `goal` | `goal` | 0 |
| `!!!` | `untitled` | 0 |
| (empty string) | (stderr: "empty input") | 1 |

## Edge cases

- **Empty title** — exit 1 with `"slugify: empty input"` on stderr. The block of the skills stops there and writes nothing.
- **A title in another script, of emoji or of punctuation only** — the fallback. Two such titles get the same name, and `resolve_output_path` tells them apart by its suffix.
- **A title that is partly in another script** — the Latin letters and the digits stay: `API を追加` becomes `api`.
- **Numeric-only title** — `"123"` becomes `"123"`. Valid slug. No special handling.
- **Very long title** — cut to 75 characters, in the middle of a word if need be.
- **Two titles that differ only in accents, case or punctuation** — the same slug. `resolve_output_path` adds the suffix.
