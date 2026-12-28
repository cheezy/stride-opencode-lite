<#
.SYNOPSIS
Step 2 of the two-step install: put the artifacts where OpenCode can find them.

.DESCRIPTION
OpenCode does NOT auto-discover skills, agents or commands from inside an
installed plugin. Registering the plugin in opencode.json (Step 1) makes the
hook layer run; it does not make any skill exist. Skipping this script is a
SILENT partial install.

Behaviour mirrors install.sh phase for phase, with the same exit codes and the
same message text, so the two cannot drift without the parity test failing. The
only deliberate differences are the script name in each message, the flag
spelling (-Force vs --force), a plain hyphen for each long dash, which Windows
PowerShell 5.1 can read as the end of a string, and one refusal more: on macOS and
Linux, -Global stops at a backslash in the folder, which PowerShell cannot name.
Printing "install.sh" at a user who ran install.ps1 would be a defect, not parity.

VERIFICATION STATUS: this script is exercised by the test suite under
PowerShell 7 (pwsh) on macOS. It has NOT been run on Windows, and not under
Windows PowerShell 5.1. See README.md.

.PARAMETER Global
Install for all projects instead of into ./.opencode: into
$XDG_CONFIG_HOME/opencode when that variable holds an absolute path, else into
~/.config/opencode.

.PARAMETER Force
Overwrite files that are already there.
#>
[CmdletBinding()]
param(
  [switch]$Global,
  [switch]$Force,
  [switch]$Help
)

$ErrorActionPreference = 'Stop'

function Show-Usage {
  @'
install.ps1 - install stride-opencode-lite's skills, agents and commands where
              OpenCode discovers them.

  .\install.ps1              install into .\.opencode\ (project-local)
  .\install.ps1 -Global      install for all projects: into
                             $XDG_CONFIG_HOME/opencode/ when that variable holds
                             an absolute path, else into ~/.config/opencode/
  .\install.ps1 -Force       overwrite files that are already there
  .\install.ps1 -Help        this message

This is STEP 2 of a two-step install. Step 1 is registering the plugin in
opencode.json:

    { "plugin": ["github:cheezy/stride-opencode-lite"] }     (OpenCode 1)
    { "plugins": ["github:cheezy/stride-opencode-lite"] }    (OpenCode 2)

Neither step works without the other. Step 1 alone gives you hooks and no
skills; step 2 alone gives you skills and no hooks.

-Force overwrites single files, and REPLACES each stride-opencode-lite skill
directory wholesale, so a file dropped from a skill in a later release does not
survive as a stale sibling.

Nothing here needs elevated privileges.
'@
}

if ($Help) { Show-Usage; exit 0 }

$Src = Split-Path -Parent $MyInvocation.MyCommand.Path

if (-not (Test-Path (Join-Path $Src 'package.json')) -or
    -not (Test-Path (Join-Path $Src 'skills'))) {
  [Console]::Error.WriteLine("install.ps1: $Src does not look like a stride-opencode-lite checkout.")
  [Console]::Error.WriteLine("Clone the repository, and start the installer of that clone from your project.")
  exit 1
}

# --- Where OpenCode looks ------------------------------------------------
# $GlobalRoot is the folder OpenCode reads its global settings from, worked out
# here and nowhere else, by the rule that install.sh explains.
#
# $env:USERPROFILE on Windows, $HOME elsewhere. The suite runs the Windows branch
# on macOS with the variables made up, never on Windows. No test covers a person
# with neither folder, since PowerShell fills in $HOME by itself.
$onWindows = $env:OS -eq 'Windows_NT'
$homeDir = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
$absolute = if ($onWindows) { '^([A-Za-z]:[\\/]|\\\\)' } else { '^/' }
$configHome = $env:XDG_CONFIG_HOME
$ignored = ''
if ($configHome -notmatch $absolute) {
  $ignored = $configHome
  $configHome = if ($homeDir) { Join-Path $homeDir '.config' } else { '' }
}
# Not Join-Path, here and in the advisories below: it fails for a drive that is
# not there.
$GlobalRoot = if ($configHome) { [IO.Path]::Combine($configHome, 'opencode') } else { '' }
# The folder OpenCode reads when it is started here: another one only after a
# relative value.
$readRoot = if ($ignored) { Join-Path (Join-Path (Get-Location).Path $ignored) 'opencode' } else { $GlobalRoot }
# Where every earlier release put a global install.
$FormerRoot = if ($homeDir) { Join-Path (Join-Path $homeDir '.config') 'opencode' } else { '' }
$ProjectRoot = Join-Path (Get-Location).Path '.opencode'

if ($Global) {
  if (-not $GlobalRoot) {
    [Console]::Error.WriteLine("install.ps1: cannot tell where your home folder is: HOME is not set.")
    exit 1
  }
  # The system follows a link before it takes a .., and OpenCode does not.
  if (($GlobalRoot -split '[\\/]') -contains '..') {
    [Console]::Error.WriteLine("install.ps1: $GlobalRoot has a .. in it, which can lead OpenCode to another")
    [Console]::Error.WriteLine("folder. Name the folder without it. Nothing was copied.")
    exit 1
  }
  if (-not $onWindows -and $configHome.Contains('\')) {
    [Console]::Error.WriteLine("install.ps1: $configHome has a backslash in it, which PowerShell reads as the")
    [Console]::Error.WriteLine("start of another folder. Use install.sh. Nothing was copied.")
    exit 1
  }
}
$DestRoot = if ($Global) { $GlobalRoot } else { $ProjectRoot }

# True when a link makes the two the same folder, which only a file in it can
# tell. The file is written in the new install's folder and removed at once. A
# folder that cannot be written counts as another one.
function Test-SameFolder([string]$New, [string]$Old) {
  if (-not (Test-Path -LiteralPath $New -PathType Container) -or -not (Test-Path -LiteralPath $Old -PathType Container)) { return $false }
  $probe = '.stride-opencode-lite-' + [Guid]::NewGuid().ToString('N')
  try { [IO.File]::WriteAllText((Join-Path $New $probe), '') } catch { return $false }
  try { return (Test-Path -LiteralPath (Join-Path $Old $probe)) }
  finally { Remove-Item -LiteralPath (Join-Path $New $probe) -Force }
}

# True for anything of that name, a link that leads nowhere included.
function Test-There([string]$Path) {
  return $null -ne (Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue)
}

# Enumerated from the source, never hard-coded: a literal list goes stale the
# first time a skill is added.
function Get-Manifest {
  $out = @()
  $skillsRoot = Join-Path $Src 'skills'
  if (Test-Path $skillsRoot) {
    # ONE predicate, matching install.sh and the git cross-check exactly.
    Get-ChildItem -Path $skillsRoot -Recurse -File -Filter '*.md' | ForEach-Object {
      $out += ($_.FullName.Substring($Src.Length + 1) -replace '\\', '/')
    }
  }
  foreach ($dir in @('agents', 'commands')) {
    $p = Join-Path $Src $dir
    if (Test-Path $p) {
      Get-ChildItem -Path $p -File -Filter '*.md' | ForEach-Object {
        $out += "$dir/$($_.Name)"
      }
    }
  }
  return $out
}

$manifest = Get-Manifest

# --- The manifest predicate must stay vacuous ----------------------------
# One predicate governs the preflight, the copy and the verification, so
# anything it does not match is neither installed nor reported — "broken but
# green". Introducing such a file must be deliberate, not a silent loss.
$unmatched = @()
$skillsRootCheck = Join-Path $Src 'skills'
if (Test-Path $skillsRootCheck) {
  Get-ChildItem -Path $skillsRootCheck -Recurse -File |
    Where-Object { $_.Extension -ne '.md' } |
    ForEach-Object { $unmatched += ($_.FullName.Substring($Src.Length + 1) -replace '\\', '/') }
}
if ($unmatched.Count -gt 0) {
  [Console]::Error.WriteLine("install.ps1: these files are inside a skill but are not .md, so the")
  [Console]::Error.WriteLine("manifest does not match them - they would NOT be installed, and no check")
  [Console]::Error.WriteLine("would report it:")
  foreach ($u in $unmatched) { [Console]::Error.WriteLine("  $u") }
  [Console]::Error.WriteLine("")
  [Console]::Error.WriteLine("Widen the manifest predicate deliberately if a skill needs to ship them.")
  exit 1
}

# --- Clobber preflight, per PATH and BEFORE any write --------------------
$collisions = @()
foreach ($rel in $manifest) {
  $dest = Join-Path $DestRoot ($rel -replace '/', [IO.Path]::DirectorySeparatorChar)
  if (Test-There $dest) { $collisions += $rel }
}
# A skill folder of ours that is a link: the copy would follow it, to a folder
# that may lie anywhere.
foreach ($name in (Get-ChildItem -LiteralPath (Join-Path $Src 'skills') -Directory).Name) {
  $there = Get-Item -LiteralPath (Join-Path (Join-Path $DestRoot 'skills') $name) -Force -ErrorAction SilentlyContinue
  if ($there -and $there.LinkType) { $collisions += "skills/$name" }
}

if ($collisions.Count -gt 0 -and -not $Force) {
  [Console]::Error.WriteLine("install.ps1: refusing to overwrite $($collisions.Count) existing file(s) under ${DestRoot}:")
  foreach ($c in $collisions) { [Console]::Error.WriteLine("  $c") }
  [Console]::Error.WriteLine("")
  [Console]::Error.WriteLine("Nothing was copied. Re-run with -Force to overwrite, or move these aside.")
  exit 1
}

# --- Copy ----------------------------------------------------------------
foreach ($dir in @('skills', 'agents', 'commands')) {
  $null = New-Item -ItemType Directory -Force -Path (Join-Path $DestRoot $dir)
}

# -Force purges each skill directory first, so a file dropped from a skill in a
# later release does not survive as a stale sibling.
if ($Force) {
  Get-ChildItem -Path (Join-Path $Src 'skills') -Directory | ForEach-Object {
    $target = Join-Path (Join-Path $DestRoot 'skills') $_.Name
    $there = Get-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue
    # Delete() takes a link away and never what it leads to.
    if ($there -and $there.LinkType) { $there.Delete() }
    elseif ($there) { Remove-Item -LiteralPath $target -Recurse -Force }
  }
}

# THE COPY IS DRIVEN BY THE MANIFEST, path by path — the same single predicate
# the preflight and the verification use. A directory-wide Copy-Item was a third,
# broader predicate: a non-.md file in a skill would install while sitting
# outside both the clobber guard and the byte verification.
#
# Copy-Item only. NEVER Get-Content | Set-Content: that round-trip re-encodes and
# would add a BOM under Windows PowerShell 5.1, breaking the byte-identity
# promise this repository pins with sha256.
$lastDir = ''
foreach ($rel in $manifest) {
  $native   = $rel -replace '/', [IO.Path]::DirectorySeparatorChar
  $destFile = Join-Path $DestRoot $native
  $parent   = Split-Path -Parent $destFile
  # One New-Item per directory rather than per file.
  if ($parent -ne $lastDir) {
    $null = New-Item -ItemType Directory -Force -Path $parent
    $lastDir = $parent
  }
  # Copy-Item would write through a link, into a file that may lie anywhere. Only
  # -Force gets here with one, and then the new file takes the link's place.
  $there = Get-Item -LiteralPath $destFile -Force -ErrorAction SilentlyContinue
  if ($there -and $there.LinkType -eq 'SymbolicLink') { $there.Delete() }
  Copy-Item -LiteralPath (Join-Path $Src $native) -Destination $destFile -Force
}

# --- Verification, re-enumerated independently of the copy ---------------
$missing = @()
$differing = @()
$emptySource = @()
$installed = 0
$expected = 0

foreach ($rel in (Get-Manifest)) {
  $expected++
  $srcFile  = Join-Path $Src     ($rel -replace '/', [IO.Path]::DirectorySeparatorChar)
  $destFile = Join-Path $DestRoot ($rel -replace '/', [IO.Path]::DirectorySeparatorChar)

  if (-not (Test-Path -LiteralPath $destFile -PathType Leaf)) {
    $missing += $rel
  } elseif ((Get-Item -LiteralPath $destFile).Length -eq 0) {
    # Attribute it correctly: an empty SOURCE means the copy was perfect.
    if ((Get-Item -LiteralPath $srcFile).Length -eq 0) {
      $emptySource += "$rel (empty)"
    } else {
      $differing += "$rel (empty)"
    }
  } elseif ((Get-FileHash -LiteralPath $srcFile).Hash -ne (Get-FileHash -LiteralPath $destFile).Hash) {
    $differing += "$rel (content differs from source)"
  } else {
    $installed++
  }
}

# The independent record: git still tracks a file deleted from the source tree,
# so this sees what enumeration structurally cannot.
$countDrift = @()
$noGitRecord = $false
$null = & git -C $Src rev-parse --is-inside-work-tree 2>$null
if ($LASTEXITCODE -eq 0) {
  $tracked = (& git -C $Src ls-files -- skills agents commands 2>$null |
              Where-Object { $_ -like '*.md' } | Sort-Object)
  $enumerated = ($manifest | Sort-Object)
  $absent = $tracked | Where-Object { $enumerated -notcontains $_ }
  if ($absent) {
    $countDrift += "tracked in git but absent from the source tree:"
    foreach ($a in $absent) { $countDrift += "    $a" }
  }
} else {
  $noGitRecord = $true
}

foreach ($decisive in @('skills/stride-opencode-lite-workflow/SKILL.md',
                        'skills/stride-opencode-lite-init/SKILL.md')) {
  $p = Join-Path $DestRoot ($decisive -replace '/', [IO.Path]::DirectorySeparatorChar)
  if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { $countDrift += "$decisive did not land" }
}

foreach ($dir in @('skills', 'agents', 'commands')) {
  $p = Join-Path $DestRoot $dir
  if (-not (Test-Path -LiteralPath $p) -or -not (Get-ChildItem -LiteralPath $p -Recurse -File)) {
    $countDrift += "$dir/ is empty after install"
  }
}

if ($missing.Count -gt 0 -or $differing.Count -gt 0 -or $emptySource.Count -gt 0 -or $countDrift.Count -gt 0 -or $installed -ne $expected) {
  [Console]::Error.WriteLine("install.ps1: INSTALL IS INCOMPLETE - $installed of $expected files verified at $DestRoot")
  if ($missing.Count -gt 0) {
    [Console]::Error.WriteLine("Missing after copy:")
    foreach ($m in $missing) { [Console]::Error.WriteLine("  $m") }
  }
  if ($differing.Count -gt 0) {
    [Console]::Error.WriteLine("Corrupt after copy:")
    foreach ($d in $differing) { [Console]::Error.WriteLine("  $d") }
  }
  if ($emptySource.Count -gt 0) {
    [Console]::Error.WriteLine("Empty in the source:")
    foreach ($e in $emptySource) { [Console]::Error.WriteLine("  $e") }
  }
  if ($countDrift.Count -gt 0) {
    [Console]::Error.WriteLine("Count mismatch:")
    foreach ($c in $countDrift) { [Console]::Error.WriteLine("  $c") }
  }
  [Console]::Error.WriteLine("Do not use this install. Fix the cause and re-run with -Force.")
  exit 1
}

$skillCount = (Get-ChildItem -LiteralPath (Join-Path $DestRoot 'skills') -Directory |
               Where-Object { $_.Name -like 'stride-opencode-lite-*' }).Count
Write-Output "Verified $installed of $expected files at $DestRoot (byte-identical to source)."
Write-Output ("  Skills:   {0}" -f $skillCount)
Write-Output ("  Agents:   {0}" -f (Get-ChildItem -LiteralPath (Join-Path $DestRoot 'agents') -File -Filter '*.md').Count)
Write-Output ("  Commands: {0}" -f (Get-ChildItem -LiteralPath (Join-Path $DestRoot 'commands') -File -Filter '*.md').Count)
if ($noGitRecord) {
  Write-Output "  (source is not a git checkout, so completeness of the SOURCE was not"
  Write-Output "   verified - only that everything present in it was copied intact.)"
}

# --- Advisory: a value of XDG_CONFIG_HOME that was not used --------------
if ($Global -and $ignored) {
  [Console]::Error.WriteLine("")
  [Console]::Error.WriteLine("install.ps1: NOTE - XDG_CONFIG_HOME does not hold an absolute path, so it was")
  [Console]::Error.WriteLine("not used. OpenCode uses the value as it is and will not find this install.")
  [Console]::Error.WriteLine("Set the variable to an absolute path and install again.")
}

# --- Advisory: OpenCode 2 with a settings folder of its own --------------
if ($Global -and $env:OPENCODE_CONFIG_DIR -and -not (Test-SameFolder $DestRoot $env:OPENCODE_CONFIG_DIR)) {
  [Console]::Error.WriteLine("")
  [Console]::Error.WriteLine("install.ps1: NOTE - OPENCODE_CONFIG_DIR names another folder. OpenCode 2 reads")
  [Console]::Error.WriteLine("that one in place of the folder above, and will not find this install while the")
  [Console]::Error.WriteLine("variable is set. OpenCode 1 reads both. An install in a project works in both.")
}

# --- Advisory: is the plugin actually registered? ------------------------
# The settings files that OpenCode 1 or OpenCode 2 reads, there or not. The same
# list as install.sh's, which says which version leaves out what.
function Get-SettingsFiles {
  $dir = (Get-Location).Path
  while ($dir) {
    foreach ($folder in @($dir, [IO.Path]::Combine($dir, '.opencode'))) {
      [IO.Path]::Combine($folder, 'opencode.json')
      [IO.Path]::Combine($folder, 'opencode.jsonc')
    }
    # Not Split-Path, which leaves out the root on macOS and Linux.
    $dir = [IO.Path]::GetDirectoryName($dir)
  }
  if ($readRoot) { [IO.Path]::Combine($readRoot, 'config.json') }
  foreach ($folder in @($readRoot, $env:OPENCODE_CONFIG_DIR)) {
    if ($folder) {
      foreach ($name in @('opencode.json', 'opencode.jsonc')) { [IO.Path]::Combine($folder, $name) }
    }
  }
  if ($homeDir) {
    foreach ($name in @('opencode.json', 'opencode.jsonc')) { [IO.Path]::Combine($homeDir, '.opencode', $name) }
  }
  if ($env:OPENCODE_CONFIG) { $env:OPENCODE_CONFIG }
  $system = if ($onWindows) { [IO.Path]::Combine($(if ($env:ProgramData) { $env:ProgramData } else { 'C:\ProgramData' }), 'opencode') }
    elseif ($IsMacOS) { '/Library/Application Support/opencode' } else { '/etc/opencode' }
  foreach ($name in @('opencode.json', 'opencode.jsonc')) { [IO.Path]::Combine($system, $name) }
}

# True when the settings in $Text name the plugin in their `plugin` or `plugins`
# list. A comment does not count, and neither does another setting. The same
# reading as names_plugin in install.sh.
function Test-Registered([string]$Text) {
  $depth = 0; $listed = $false; $key = ''; $last = ''
  $tokens = [regex]::Matches($Text, '"(?:[^"\\\r\n]|\\.)*"|//[^\r\n]*|/\*[\s\S]*?(?:\*/|\z)|[\[\]{}:]')
  foreach ($token in $tokens) {
    $token = $token.Value
    if ($token.StartsWith('/')) { continue }
    elseif ($token -eq ':') { $key = $last }
    elseif ($token -eq '[' -or $token -eq '{') {
      $depth++
      if ($depth -eq 2 -and $token -eq '[' -and ($key -ceq '"plugin"' -or $key -ceq '"plugins"')) { $listed = $true }
    }
    elseif ($token -eq ']' -or $token -eq '}') { $depth--; if ($depth -lt 2) { $listed = $false } }
    else {
      $last = $token
      if ($listed -and $token.Contains('stride-opencode-lite')) { return $true }
    }
  }
  return $false
}

$registered = Test-Registered "$env:OPENCODE_CONFIG_CONTENT"
foreach ($cfg in @(Get-SettingsFiles)) {
  if ($registered) { break }
  if (-not (Test-Path -LiteralPath $cfg -PathType Leaf)) { continue }
  try { $registered = Test-Registered ([IO.File]::ReadAllText((Convert-Path -LiteralPath $cfg))) } catch { continue }
}
if (-not $registered) {
  $where = if ($GlobalRoot) { [IO.Path]::Combine($GlobalRoot, 'opencode.json') } else { 'your settings folder' }
  [Console]::Error.WriteLine("")
  [Console]::Error.WriteLine("install.ps1: NOTE - the artifacts are installed, but none of OpenCode's settings")
  [Console]::Error.WriteLine("files that I can see registers this plugin, so no hook section will ever fire.")
  if ($ignored) {
    [Console]::Error.WriteLine("That is step 1 of the two-step install. In opencode.json in your project:")
  } else {
    [Console]::Error.WriteLine("That is step 1 of the two-step install. In opencode.json in your project, or in")
    [Console]::Error.WriteLine("${where}:")
  }
  [Console]::Error.WriteLine("")
  [Console]::Error.WriteLine('    { "plugin": ["github:cheezy/stride-opencode-lite"] }     (OpenCode 1)')
  [Console]::Error.WriteLine('    { "plugins": ["github:cheezy/stride-opencode-lite"] }    (OpenCode 2)')
  [Console]::Error.WriteLine("")
  [Console]::Error.WriteLine("See README.md. (If you registered it elsewhere, ignore this.)")
}

# --- Advisory: files that an earlier version of Lite left behind ---------
# The same note as install.sh's, which says why. Named only, NEVER deleted.
$oldNames = [ordered]@{
  'agents/task-explorer.md'     = 'You are the stride-opencode-lite task-explorer:'
  'agents/task-reviewer.md'     = 'You are the stride-opencode-lite task-reviewer:'
  'agents/create-decomposer.md' = '`stride-opencode-lite-create-goal`'
  'commands/init.md'            = 'skills/stride-opencode-lite-init/SKILL.md'
}
# The old files under $Root, each with whether it is Lite's.
function Get-OldFiles([string]$Root) {
  foreach ($rel in $oldNames.Keys) {
    $file = [IO.Path]::Combine($Root, ($rel -replace '/', [IO.Path]::DirectorySeparatorChar))
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { continue }
    try { $text = [IO.File]::ReadAllText($file) }
    catch { [pscustomobject]@{ Lite = $false; File = "$file (could not be read)" }; continue }
    [pscustomobject]@{ Lite = $text.Contains($oldNames[$rel]); File = $file }
  }
}
# The four files that every earlier release put into the lib folder, which is
# shared, under names that any plugin could use.
function Get-OldLibFiles([string]$Root) {
  foreach ($name in @('load_requirements_dir', 'parse_args', 'resolve_output_path', 'slugify')) {
    $file = [IO.Path]::Combine($Root, 'lib', "$name.md")
    if (Test-Path -LiteralPath $file -PathType Leaf) { $file }
  }
}
$roots = @($ProjectRoot, $GlobalRoot) | Where-Object { $_ }
$old = @($roots | ForEach-Object { Get-OldFiles $_ })
$oldLite = @($old | Where-Object { $_.Lite } | ForEach-Object { $_.File })
$notLite = @($old | Where-Object { -not $_.Lite } | ForEach-Object { $_.File })
$oldLib = @($roots | ForEach-Object { Get-OldLibFiles $_ })
if ($oldLite.Count -gt 0) {
  [Console]::Error.WriteLine("")
  [Console]::Error.WriteLine("install.ps1: NOTE - an earlier version of Lite left these files, which this")
  [Console]::Error.WriteLine("version does not use. Nothing was deleted:")
  [Console]::Error.WriteLine("")
  foreach ($f in $oldLite) { [Console]::Error.WriteLine("  $f") }
  [Console]::Error.WriteLine("")
  [Console]::Error.WriteLine("While they are there, they can take the place of the full stride-opencode")
  [Console]::Error.WriteLine("plugin's agents and of OpenCode's own /init. If you changed one, copy your")
  [Console]::Error.WriteLine("change to the new file. Then delete them.")
}
if ($notLite.Count -gt 0) {
  [Console]::Error.WriteLine("")
  [Console]::Error.WriteLine("install.ps1: NOTE - these files have a name that Lite once used, but were not")
  [Console]::Error.WriteLine("recognized as Lite's. Keep them if they are the full plugin's or your own:")
  [Console]::Error.WriteLine("")
  foreach ($f in $notLite) { [Console]::Error.WriteLine("  $f") }
}
if ($oldLite.Count + $notLite.Count -gt 0) {
  [Console]::Error.WriteLine("")
  [Console]::Error.WriteLine("To tell them apart: Lite's old files name stride-opencode-lite in their text,")
  [Console]::Error.WriteLine("and the full plugin's files do not.")
}
if ($oldLib.Count -gt 0) {
  [Console]::Error.WriteLine("")
  [Console]::Error.WriteLine("install.ps1: NOTE - earlier versions of Lite put files with these names into the")
  [Console]::Error.WriteLine("lib folder, and this version uses none of them. Nothing was deleted:")
  [Console]::Error.WriteLine("")
  foreach ($f in $oldLib) { [Console]::Error.WriteLine("  $f") }
  [Console]::Error.WriteLine("")
  [Console]::Error.WriteLine("Delete those that nothing else of yours uses.")
}

# With XDG_CONFIG_HOME set, OpenCode does not read ~/.config/opencode, where the
# earlier versions always wrote.
if ($Global -and $FormerRoot -and -not (Test-SameFolder $DestRoot $FormerRoot)) {
  $names = $manifest | ForEach-Object { $_ -replace '^(skills/[^/]*)/.*', '$1' } | Sort-Object -Unique
  $former = @($names | ForEach-Object { Join-Path $FormerRoot ($_ -replace '/', [IO.Path]::DirectorySeparatorChar) } | Where-Object { Test-There $_ })
  $former += @(Get-OldFiles $FormerRoot | Where-Object { $_.Lite } | ForEach-Object { $_.File })
  $former += @(Get-OldLibFiles $FormerRoot)
  $same = @('skills', 'agents', 'commands', 'lib') | Where-Object { Test-SameFolder (Join-Path $DestRoot $_) (Join-Path $FormerRoot $_) }
  $former = @($former | Where-Object { $same -notcontains (Split-Path -Leaf (Split-Path -Parent $_)) })
  if ($former.Count -gt 0) {
    [Console]::Error.WriteLine("")
    [Console]::Error.WriteLine("install.ps1: NOTE - XDG_CONFIG_HOME names another folder, so OpenCode does not")
    [Console]::Error.WriteLine("read ${FormerRoot}. These in it have names of Lite's, probably from an")
    [Console]::Error.WriteLine("older install. Nothing was deleted:")
    [Console]::Error.WriteLine("")
    foreach ($f in $former) { [Console]::Error.WriteLine("  $f") }
    [Console]::Error.WriteLine("")
    [Console]::Error.WriteLine("Delete those that nothing else of yours uses.")
  }
}
