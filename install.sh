#!/usr/bin/env bash
#
# Step 2 of the two-step install: put the artifacts where OpenCode can find them.
#
# OpenCode does NOT auto-discover skills, agents or commands from inside an
# installed plugin. Registering the plugin in opencode.json (Step 1) makes the
# hook layer run; it does not make any skill exist. Skipping this script is a
# SILENT partial install — the plugin loads, nothing errors, and the commands
# and skills simply are not there.
#
# This script therefore does three things the sibling ports' installers do not:
#   * refuses to overwrite any existing file without --force, listing EVERY
#     collision and copying nothing;
#   * verifies after copying, byte for byte, and fails loudly naming each file
#     that is missing or corrupt — a partial copy is the failure this exists to
#     catch, so a check that cannot fail is not verification;
#   * warns when no settings file of OpenCode that it can see registers the
#     plugin, because that is the OTHER half of the two-step trap.
#
# Usage: install.sh [--global] [--force] [--help]
set -uo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
MODE="project"
FORCE=0

usage() {
  cat <<'USAGE'
install.sh — install stride-opencode-lite's skills, agents and commands where
             OpenCode discovers them.

  install.sh              install into ./.opencode/ (project-local)
  install.sh --global     install for all projects: into $XDG_CONFIG_HOME/opencode/
                          when that variable holds an absolute path, else into
                          ~/.config/opencode/
  install.sh --force      overwrite files that are already there
  install.sh --help       this message

This is STEP 2 of a two-step install. Step 1 is registering the plugin in
opencode.json:

    { "plugin": ["github:cheezy/stride-opencode-lite"] }     (OpenCode 1)
    { "plugins": ["github:cheezy/stride-opencode-lite"] }    (OpenCode 2)

Neither step works without the other. Step 1 alone gives you hooks and no
skills; step 2 alone gives you skills and no hooks.

--force overwrites single files, and REPLACES each stride-opencode-lite skill
directory wholesale (removing it first), so a file dropped from a skill in a
later release does not survive as a stale sibling.

Nothing here needs elevated privileges. If you are reaching for sudo, the
target path is wrong.
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --global) MODE="global" ;;
    --force)  FORCE=1 ;;
    --help|-h) usage; exit 0 ;;
    *)
      # Never ignore an unknown argument: a mistyped --forse must not install
      # anyway and report success.
      printf 'install.sh: unknown argument: %s\n\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

# Preflight the source. Deliberately NO git-clone fallback: a fallback keyed on
# "the surface looks incomplete" would silently repair a mutilated checkout by
# replacing it, which makes the verification below unfalsifiable.
if [ ! -f "$SRC/package.json" ] || [ ! -d "$SRC/skills" ]; then
  printf 'install.sh: %s does not look like a stride-opencode-lite checkout.\n' "$SRC" >&2
  printf 'Clone the repository, and start the installer of that clone from your project.\n' >&2
  exit 1
fi

# --- Where OpenCode looks ------------------------------------------------
# GLOBAL_ROOT is the folder OpenCode reads its global settings from, worked out
# here and nowhere else. The XDG rule: an unset, empty or relative
# XDG_CONFIG_HOME means ~/.config. OpenCode itself uses a relative one as it is,
# so a note says so at the end. Mirrored in install.ps1.
CONFIG_HOME="${XDG_CONFIG_HOME:-}"
# Git Bash on Windows may be given C:\folder.
case "$CONFIG_HOME" in
  [A-Za-z]:[/\\]*|\\\\*)
    if command -v cygpath >/dev/null 2>&1; then CONFIG_HOME="$(cygpath -u "$CONFIG_HOME")"; fi ;;
esac
IGNORED=""
case "$CONFIG_HOME" in
  /*) ;;
  *) IGNORED="$CONFIG_HOME"; CONFIG_HOME="${HOME:+$HOME/.config}" ;;
esac
GLOBAL_ROOT="${CONFIG_HOME:+${CONFIG_HOME%/}/opencode}"
# The folder OpenCode reads when it is started here: another one only after a
# relative value.
READ_ROOT="$GLOBAL_ROOT"
if [ -n "$IGNORED" ]; then READ_ROOT="$PWD/${IGNORED%/}/opencode"; fi
# Where every earlier release put a global install.
FORMER_ROOT="${HOME:+$HOME/.config/opencode}"

if [ "$MODE" = "global" ]; then
  if [ -z "$GLOBAL_ROOT" ]; then
    printf 'install.sh: cannot tell where your home folder is: HOME is not set.\n' >&2
    exit 1
  fi
  # The system follows a link before it takes a .., and OpenCode does not.
  case "$GLOBAL_ROOT/" in
    */../*)
      printf 'install.sh: %s has a .. in it, which can lead OpenCode to another\n' "$GLOBAL_ROOT" >&2
      printf 'folder. Name the folder without it. Nothing was copied.\n' >&2
      exit 1
      ;;
  esac
  DEST_ROOT="$GLOBAL_ROOT"
else
  DEST_ROOT="$PWD/.opencode"
fi

# The manifest is ENUMERATED from the source, never hard-coded: a literal list
# goes stale the first time a skill is added, which is the drift this port has
# already had to fix once elsewhere.
manifest() {
  (
    cd "$SRC" || exit 1
    # ONE predicate — used by the collision preflight, the copy, the byte
    # verification AND the git cross-check below. They used to differ, which
    # left a non-.md file in a skill copied but unverified and outside the
    # clobber guard. Anything not matched here is not installed at all, and so
    # neither is lib/: the skills hold its functions themselves.
    find skills -mindepth 1 -type f -name '*.md' -print
    find agents commands -maxdepth 1 -type f -name '*.md' -print
  )
}

skill_dirs() {
  ( cd "$SRC/skills" && find . -mindepth 1 -maxdepth 1 -type d -print | sed 's|^\./||' )
}

# --- The manifest predicate must stay vacuous ----------------------------
# One predicate governs the preflight, the copy and the verification — which
# means anything it does not match is not installed AND not reported. That is
# "broken but green", strictly worse than the "installed but unverified" it
# replaced. Nothing in the tree trips this today; the point is that introducing
# such a file must be a deliberate act rather than a silent loss.
UNMATCHED="$(cd "$SRC" && find skills -mindepth 2 -type f ! -name '*.md' -print 2>/dev/null)"
if [ -n "$UNMATCHED" ]; then
  printf 'install.sh: these files are inside a skill but are not .md, so the\n' >&2
  printf 'manifest does not match them — they would NOT be installed, and no check\n' >&2
  printf 'would report it:\n' >&2
  printf '%s\n' "$UNMATCHED" | sed 's/^/  /' >&2
  printf '\nWiden the manifest predicate deliberately if a skill needs to ship them.\n' >&2
  exit 1
fi

# --- Clobber preflight ---------------------------------------------------
# Per PATH, not per directory: $DEST_ROOT/skills exists for anyone who has any
# other skill installed, so a directory-level guard would make --force
# mandatory in practice and protect nothing.
#
# And it runs BEFORE any file is written. A refusal that aborts mid-copy would
# create the partial install this whole script exists to prevent.
COLLISIONS=""
while IFS= read -r rel; do
  dest="$DEST_ROOT/$rel"
  # -L as well as -e: test -e dereferences, so a dangling symlink reads as
  # absent and the copy would follow it.
  if [ -e "$dest" ] || [ -L "$dest" ]; then
    COLLISIONS="$COLLISIONS  $rel
"
  fi
done <<EOF
$(manifest)
EOF
# A skill folder of ours that is a link: the copy would follow it, to a folder
# that may lie anywhere.
while IFS= read -r name; do
  if [ -n "$name" ] && [ -L "$DEST_ROOT/skills/$name" ]; then
    COLLISIONS="$COLLISIONS  skills/$name
"
  fi
done <<EOF
$(skill_dirs)
EOF

if [ -n "$COLLISIONS" ] && [ "$FORCE" -ne 1 ]; then
  printf 'install.sh: refusing to overwrite %d existing file(s) under %s:\n' \
    "$(printf '%s' "$COLLISIONS" | grep -c .)" "$DEST_ROOT" >&2
  printf '%s' "$COLLISIONS" >&2
  printf '\nNothing was copied. Re-run with --force to overwrite, or move these aside.\n' >&2
  exit 1
fi

# --- Copy ----------------------------------------------------------------
mkdir -p "$DEST_ROOT/skills" "$DEST_ROOT/agents" "$DEST_ROOT/commands"

# --force purges each skill directory first, so a file dropped from a skill in
# a later release does not survive as a stale sibling.
if [ "$FORCE" -eq 1 ]; then
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    if [ -d "$DEST_ROOT/skills/$name" ] || [ -L "$DEST_ROOT/skills/$name" ]; then
      rm -rf "${DEST_ROOT:?}/skills/${name:?}"
    fi
  done <<EOF
$(skill_dirs)
EOF
fi

# THE COPY IS DRIVEN BY THE MANIFEST, path by path. It used to be `cp -R` of
# each skill directory, which made the copy a THIRD predicate broader than the
# other two: a non-.md file in a skill would be installed while sitting outside
# the collision preflight and outside the byte verification — installed
# unverified, and overwritten without --force being required. One predicate now
# governs the preflight, the copy and the verification alike.
LAST_DIR=""
while IFS= read -r rel; do
  [ -n "$rel" ] || continue
  # find emits in directory order, so one variable halves the process spawns —
  # the mkdir was previously re-issued for every file in a directory.
  d="$(dirname "$rel")"
  if [ "$d" != "$LAST_DIR" ]; then
    mkdir -p "$DEST_ROOT/$d"
    LAST_DIR="$d"
  fi
  # cp would write through a link, into a file that may lie anywhere. Only
  # --force gets here with one, and then the new file takes the link's place.
  if [ -L "$DEST_ROOT/$rel" ]; then rm -f "$DEST_ROOT/$rel"; fi
  # cp -p preserves bytes and mode. Never a read/rewrite round trip: byte
  # identity with stride-lite is the product here.
  cp -p "$SRC/$rel" "$DEST_ROOT/$rel"
done <<EOF
$(manifest)
EOF

# --- Verification --------------------------------------------------------
# Re-enumerated INDEPENDENTLY of the copy above. A verification that re-reads
# the list the copy consumed passes exactly when that list is wrong, which is
# the bug class it exists to catch — the same reasoning as test/smoke.sh's two
# independently-coded extractors.
MISSING=""
DIFFERING=""
EMPTY_SOURCE=""
INSTALLED=0
EXPECTED=0

while IFS= read -r rel; do
  EXPECTED=$((EXPECTED + 1))
  src="$SRC/$rel"
  dest="$DEST_ROOT/$rel"

  if [ ! -f "$dest" ]; then
    # -f, not -e: a directory or a symlink at a destination path is a failure.
    MISSING="$MISSING  $rel
"
  elif [ ! -s "$dest" ]; then
    # Attribute it correctly: if the SOURCE is empty too, the copy was perfect
    # and the source is the problem. Blaming the destination sends the reader
    # to the wrong file.
    if [ ! -s "$src" ]; then
      EMPTY_SOURCE="$EMPTY_SOURCE  $rel (empty)
"
    else
      DIFFERING="$DIFFERING  $rel (empty)
"
    fi
  elif ! cmp -s "$src" "$dest"; then
    DIFFERING="$DIFFERING  $rel (content differs from source)
"
  else
    INSTALLED=$((INSTALLED + 1))
  fi
done <<EOF
$(manifest)
EOF

# --- The independent record ----------------------------------------------
# Everything above enumerates from $SRC, so it structurally CANNOT see a file
# missing from the source itself: an absent file is simply never enumerated,
# and "14 of 14 verified" would be true and useless. That is the partial-copy
# bug class one level up, and it needs a record the source cannot edit by
# losing a file.
#
# git is that record. In a real checkout — which is the actual install
# scenario, since Step 2 says clone and run — a deleted file is still TRACKED,
# so `git ls-files` still lists it and the gap shows.
COUNT_DRIFT=""
if git -C "$SRC" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  TRACKED="$(git -C "$SRC" ls-files -- skills agents commands 2>/dev/null \
             | grep -E '\.md$' | sort)"
  ENUMERATED="$(manifest | sort)"
  if [ -n "$TRACKED" ] && [ "$TRACKED" != "$ENUMERATED" ]; then
    ABSENT="$(comm -23 <(printf '%s\n' "$TRACKED") <(printf '%s\n' "$ENUMERATED"))"
    if [ -n "$ABSENT" ]; then
      COUNT_DRIFT="$COUNT_DRIFT  tracked in git but absent from the source tree:
$(printf '%s' "$ABSENT" | sed 's/^/    /')
"
    fi
  fi
else
  # Not a checkout — a tarball, or a staged copy. Say so rather than implying a
  # completeness guarantee that was not checked.
  NO_GIT_RECORD=1
fi

# Decisive-path check, the stride-lite precedent: one artifact without which the
# install is inert whatever the counts say. Not a count, so it does not go stale.
for decisive in skills/stride-opencode-lite-workflow/SKILL.md \
                skills/stride-opencode-lite-init/SKILL.md; do
  [ -f "$DEST_ROOT/$decisive" ] || COUNT_DRIFT="$COUNT_DRIFT  $decisive did not land
"
done

# Every category must be non-empty. Catches a wholly missing source directory,
# which the per-path loop also cannot see.
for dir in skills agents commands; do
  # The slash makes find follow a folder that is a link.
  n=$(find "$DEST_ROOT/$dir/" -mindepth 1 | wc -l | tr -d ' ')
  [ "$n" -gt 0 ] || COUNT_DRIFT="$COUNT_DRIFT  $dir/ is empty after install
"
done
d_skills=$(find "$DEST_ROOT/skills/" -mindepth 1 -maxdepth 1 -type d -name 'stride-opencode-lite-*' | wc -l | tr -d ' ')

if [ -n "$MISSING" ] || [ -n "$DIFFERING" ] || [ -n "$EMPTY_SOURCE" ] || [ -n "$COUNT_DRIFT" ] || [ "$INSTALLED" -ne "$EXPECTED" ]; then
  printf 'install.sh: INSTALL IS INCOMPLETE — %d of %d files verified at %s\n' \
    "$INSTALLED" "$EXPECTED" "$DEST_ROOT" >&2
  # Name the paths. "12 of 14" without saying which two is not actionable.
  [ -n "$MISSING" ]     && { printf 'Missing after copy:\n' >&2;   printf '%s' "$MISSING" >&2; }
  [ -n "$DIFFERING" ]   && { printf 'Corrupt after copy:\n' >&2;   printf '%s' "$DIFFERING" >&2; }
  [ -n "$EMPTY_SOURCE" ] && { printf 'Empty in the source:\n' >&2;  printf '%s' "$EMPTY_SOURCE" >&2; }
  [ -n "$COUNT_DRIFT" ] && { printf 'Count mismatch:\n' >&2;       printf '%s' "$COUNT_DRIFT" >&2; }
  # No rollback: deleting here risks removing content that --force legitimately
  # overwrote. Say loudly what is wrong and leave it.
  printf 'Do not use this install. Fix the cause and re-run with --force.\n' >&2
  exit 1
fi

printf 'Verified %d of %d files at %s (byte-identical to source).\n' \
  "$INSTALLED" "$EXPECTED" "$DEST_ROOT"
if [ "${NO_GIT_RECORD:-0}" -eq 1 ]; then
  printf '  (source is not a git checkout, so completeness of the SOURCE was not\n'
  printf '   verified — only that everything present in it was copied intact.)\n'
fi
printf '  Skills:   %s\n' "$d_skills"
printf '  Agents:   %s\n' "$(find "$DEST_ROOT/agents/" -maxdepth 1 -type f -name '*.md' | wc -l | tr -d ' ')"
printf '  Commands: %s\n' "$(find "$DEST_ROOT/commands/" -maxdepth 1 -type f -name '*.md' | wc -l | tr -d ' ')"

# --- Advisory: a value of XDG_CONFIG_HOME that was not used --------------
if [ "$MODE" = "global" ] && [ -n "$IGNORED" ]; then
  printf '\ninstall.sh: NOTE — XDG_CONFIG_HOME does not hold an absolute path, so it was\n' >&2
  printf 'not used. OpenCode uses the value as it is and will not find this install.\n' >&2
  printf 'Set the variable to an absolute path and install again.\n' >&2
fi

# --- Advisory: OpenCode 2 with a settings folder of its own --------------
if [ "$MODE" = "global" ] && [ -n "${OPENCODE_CONFIG_DIR:-}" ] && ! [ "$OPENCODE_CONFIG_DIR" -ef "$DEST_ROOT" ]; then
  printf '\ninstall.sh: NOTE — OPENCODE_CONFIG_DIR names another folder. OpenCode 2 reads\n' >&2
  printf 'that one in place of the folder above, and will not find this install while the\n' >&2
  printf 'variable is set. OpenCode 1 reads both. An install in a project works in both.\n' >&2
fi

# --- Advisory: is the plugin actually registered? ------------------------
# Artifacts on disk with no plugin registration is the other half of the
# two-step trap, and it is the only thing that makes the two-step story
# operative rather than merely documented. Advisory: the plugin may be
# registered somewhere this script cannot see.

# The settings files that OpenCode 1 or OpenCode 2 reads, one per line, there or
# not: the project's, from here up to the root of the disk, the person's, and the
# system's. OpenCode 1 stops at the top of the git repository. OpenCode 2 reads
# ~/.opencode only for a project below the home folder, as a folder above it. The
# walk ends where dirname gives the folder itself: that is /, and // on Git Bash.
settings_files() {
  local dir="$PWD" up folder
  while :; do
    printf '%s\n' "$dir/opencode.json" "$dir/opencode.jsonc" \
      "$dir/.opencode/opencode.json" "$dir/.opencode/opencode.jsonc"
    up="$(dirname "$dir")"
    if [ "$up" = "$dir" ]; then break; fi
    dir="$up"
  done
  if [ -n "$READ_ROOT" ]; then printf '%s\n' "$READ_ROOT/config.json"; fi
  for folder in "$READ_ROOT" "${OPENCODE_CONFIG_DIR:-}"; do
    if [ -n "$folder" ]; then printf '%s\n' "$folder/opencode.json" "$folder/opencode.jsonc"; fi
  done
  if [ -n "${HOME:-}" ]; then printf '%s\n' "$HOME/.opencode/opencode.json" "$HOME/.opencode/opencode.jsonc"; fi
  if [ -n "${OPENCODE_CONFIG:-}" ]; then printf '%s\n' "$OPENCODE_CONFIG"; fi
  case "$(uname -s)" in
    Darwin) folder="/Library/Application Support/opencode" ;;
    MINGW*|MSYS*|CYGWIN*) folder="${PROGRAMDATA:-C:/ProgramData}/opencode" ;;
    *) folder="/etc/opencode" ;;
  esac
  printf '%s\n' "$folder/opencode.json" "$folder/opencode.jsonc"
}

# True when the settings on standard input name the plugin in their `plugin` or
# `plugins` list. A comment does not count, and neither does another setting,
# such as one for an agent of Lite's. It reads to the end, so that nothing that
# writes to it is cut off. The same reading as Test-Registered in install.ps1.
names_plugin() {
  LC_ALL=C awk '
    {
      rest = $0
      while (rest != "") {
        if (remark) {
          end = index(rest, "*/")
          if (!end) break
          rest = substr(rest, end + 2); remark = 0; continue
        }
        if (!match(rest, /"([^"\\]|\\.)*"|\/\/|\/\*|\[|\]|[{}:]/)) break
        token = substr(rest, RSTART, RLENGTH); rest = substr(rest, RSTART + RLENGTH)
        if (token == "//") break
        else if (token == "/*") remark = 1
        else if (token == ":") key = last
        else if (token == "[" || token == "{") {
          depth++
          if (depth == 2 && token == "[" && (key == "\"plugin\"" || key == "\"plugins\"")) listed = 1
        }
        else if (token == "]" || token == "}") { depth--; if (depth < 2) listed = 0 }
        else { last = token; if (listed && index(token, "stride-opencode-lite")) found = 1 }
      }
    }
    END { exit !found }'
}

REGISTERED=0
while IFS= read -r cfg; do
  if [ -f "$cfg" ] && [ -r "$cfg" ] && names_plugin <"$cfg"; then REGISTERED=1; fi
done <<EOF
$(settings_files)
EOF
if printf '%s\n' "${OPENCODE_CONFIG_CONTENT:-}" | names_plugin; then REGISTERED=1; fi
if [ "$REGISTERED" -eq 0 ]; then
  printf "\ninstall.sh: NOTE — the artifacts are installed, but none of OpenCode's settings\n" >&2
  printf 'files that I can see registers this plugin, so no hook section will ever fire.\n' >&2
  if [ -n "$IGNORED" ]; then
    printf 'That is step 1 of the two-step install. In opencode.json in your project:\n\n' >&2
  else
    printf 'That is step 1 of the two-step install. In opencode.json in your project, or in\n' >&2
    printf '%s:\n\n' "${GLOBAL_ROOT:-your settings folder}${GLOBAL_ROOT:+/opencode.json}" >&2
  fi
  printf '    { "plugin": ["github:cheezy/stride-opencode-lite"] }     (OpenCode 1)\n' >&2
  printf '    { "plugins": ["github:cheezy/stride-opencode-lite"] }    (OpenCode 2)\n\n' >&2
  printf 'See README.md. (If you registered it elsewhere, ignore this.)\n' >&2
fi

# --- Advisory: files that an earlier version of Lite left behind ---------
# Lite's agents and its init command had these names before they got the
# prefix. Such a file can still take the place of the full plugin's agent of that
# name, or of OpenCode's own /init. Both folders are looked at, because a file in
# either one can do that. Named only, NEVER deleted: the full plugin and a person
# use these names too, and a person may have edited Lite's file.
#
# Prints the old files under $1, one per line: `lite` or `other` and the path.
old_files() {
  local root="$1" rel text
  while IFS='|' read -r rel text; do
    [ -f "$root/$rel" ] || continue
    # `text` stands in that file of every released Lite version, and in none of
    # the full plugin's.
    if grep -qF -- "$text" "$root/$rel" 2>/dev/null; then
      printf 'lite %s\n' "$root/$rel"
    elif [ -r "$root/$rel" ]; then
      printf 'other %s\n' "$root/$rel"
    else
      printf 'other %s (could not be read)\n' "$root/$rel"
    fi
  done <<'EOF'
agents/task-explorer.md|You are the stride-opencode-lite task-explorer:
agents/task-reviewer.md|You are the stride-opencode-lite task-reviewer:
agents/create-decomposer.md|`stride-opencode-lite-create-goal`
commands/init.md|skills/stride-opencode-lite-init/SKILL.md
EOF
}
# The four files that every earlier release put into the lib folder, which
# is shared, under names that any plugin could use.
old_lib_files() {
  local name
  for name in load_requirements_dir parse_args resolve_output_path slugify; do
    if [ -f "$1/lib/$name.md" ]; then printf '%s\n' "$1/lib/$name.md"; fi
  done
}
# What an install in $1 holds of the names that this version installs.
former_install() {
  manifest | sed 's|^\(skills/[^/]*\)/.*|\1|' | sort -u | while IFS= read -r rel; do
    if [ -e "$1/$rel" ] || [ -L "$1/$rel" ]; then printf '%s\n' "$1/$rel"; fi
  done
}
# The paths on standard input, less those in a folder that a link makes the same
# as the new install's.
not_shared() {
  local file folder
  while IFS= read -r file; do
    folder="${file%/*}"
    [ "$folder" -ef "$DEST_ROOT/${folder##*/}" ] || printf '%s\n' "$file"
  done
}

OLD_LITE=""
NOT_LITE=""
OLD_LIB=""
for root in "$PWD/.opencode" "$GLOBAL_ROOT"; do
  [ -n "$root" ] || continue
  found="$(old_files "$root")"
  OLD_LITE="$OLD_LITE$(printf '%s\n' "$found" | sed -n 's/^lite /  /p'; printf x)"
  OLD_LITE="${OLD_LITE%x}"
  NOT_LITE="$NOT_LITE$(printf '%s\n' "$found" | sed -n 's/^other /  /p'; printf x)"
  NOT_LITE="${NOT_LITE%x}"
  OLD_LIB="$OLD_LIB$(old_lib_files "$root" | sed 's/^/  /'; printf x)"
  OLD_LIB="${OLD_LIB%x}"
done
if [ -n "$OLD_LITE" ]; then
  printf '\ninstall.sh: NOTE — an earlier version of Lite left these files, which this\n' >&2
  printf 'version does not use. Nothing was deleted:\n\n' >&2
  printf '%s' "$OLD_LITE" >&2
  printf '\nWhile they are there, they can take the place of the full stride-opencode\n' >&2
  printf "plugin's agents and of OpenCode's own /init. If you changed one, copy your\n" >&2
  printf 'change to the new file. Then delete them.\n' >&2
fi
if [ -n "$NOT_LITE" ]; then
  printf "\ninstall.sh: NOTE — these files have a name that Lite once used, but were not\n" >&2
  printf "recognized as Lite's. Keep them if they are the full plugin's or your own:\n\n" >&2
  printf '%s' "$NOT_LITE" >&2
fi
if [ -n "$OLD_LITE$NOT_LITE" ]; then
  printf "\nTo tell them apart: Lite's old files name stride-opencode-lite in their text,\n" >&2
  printf "and the full plugin's files do not.\n" >&2
fi
if [ -n "$OLD_LIB" ]; then
  printf '\ninstall.sh: NOTE — earlier versions of Lite put files with these names into the\n' >&2
  printf 'lib folder, and this version uses none of them. Nothing was deleted:\n\n' >&2
  printf '%s' "$OLD_LIB" >&2
  printf '\nDelete those that nothing else of yours uses.\n' >&2
fi

# With XDG_CONFIG_HOME set, OpenCode does not read ~/.config/opencode, where the
# earlier versions always wrote.
if [ "$MODE" = "global" ] && [ -n "$FORMER_ROOT" ] && ! [ "$FORMER_ROOT" -ef "$DEST_ROOT" ]; then
  FORMER="$({
    former_install "$FORMER_ROOT"
    old_files "$FORMER_ROOT" | sed -n 's/^lite //p'
    old_lib_files "$FORMER_ROOT"
  } | not_shared)"
  if [ -n "$FORMER" ]; then
    printf '\ninstall.sh: NOTE — XDG_CONFIG_HOME names another folder, so OpenCode does not\n' >&2
    printf "read %s. These in it have names of Lite's, probably from an\n" "$FORMER_ROOT" >&2
    printf 'older install. Nothing was deleted:\n\n' >&2
    printf '%s\n' "$FORMER" | sed 's/^/  /' >&2
    printf '\nDelete those that nothing else of yours uses.\n' >&2
  fi
fi
