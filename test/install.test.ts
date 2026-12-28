import { afterAll, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, cp, mkdtemp, mkdir, readlink, realpath, rm, symlink, writeFile, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Integration tests for install.sh and install.ps1.
 *
 * SAFETY RULE, and the reason every case looks the way it does: each run gets a
 * fresh `cwd` AND a fresh `HOME`, both from mkdtemp. No installer bug can then
 * write into the developer's real ~/.config/opencode. The global-mode case
 * asserts the temp home was actually used BEFORE asserting anything about the
 * payload — without that guard the test would pass while having installed to
 * the real home, which is the vacuity that matters most here.
 *
 * cwd and HOME are the seams deliberately, rather than an env-var target
 * override: they are the real resolution inputs, so overriding them exercises
 * the resolution code instead of bypassing the line most likely to be wrong.
 *
 * XDG_CONFIG_HOME is an input too, and so are the variables that name one of
 * OpenCode's settings files. A run gets those a test names and never the
 * developer's own.
 */

const repoRoot = new URL("..", import.meta.url).pathname;
const scratch: string[] = [];
/** What each OpenCode version needs in its settings, as both installers print it. */
const REGISTRATION = [
  '{ "plugin": ["github:cheezy/stride-opencode-lite"] }     (OpenCode 1)',
  '{ "plugins": ["github:cheezy/stride-opencode-lite"] }    (OpenCode 2)',
];

const UNREGISTERED = "files that I can see registers this plugin";

const pwshPresent = ["/opt/homebrew/bin/pwsh", "/usr/local/bin/pwsh", "/usr/bin/pwsh"].some(existsSync);

afterAll(async () => {
  await Promise.all(scratch.map((d) => rm(d, { recursive: true, force: true })));
});

const tmp = async (label: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), `stride-install-${label}-`));
  scratch.push(dir);
  return dir;
};

/** A copy of the installable surface, so a mutation never touches the tree. */
const stagedSource = async (): Promise<string> => {
  const dir = await tmp("src");
  for (const entry of ["install.sh", "install.ps1", "package.json"]) {
    await cp(join(repoRoot, entry), join(dir, entry));
  }
  for (const entry of ["skills", "agents", "commands", "lib"]) {
    await cp(join(repoRoot, entry), join(dir, entry), { recursive: true });
  }
  return dir;
};

/** The variables that say where OpenCode's settings are. */
type Settings = Partial<Record<"XDG_CONFIG_HOME" | "OPENCODE_CONFIG" | "OPENCODE_CONFIG_DIR" | "OPENCODE_CONFIG_CONTENT", string>>;

interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  cwd: string;
  home: string;
}

const run = async (
  src: string,
  opts: { args?: string[]; cwd?: string; home?: string; ps?: boolean; settings?: Settings; env?: Record<string, string>; limit?: number } = {},
): Promise<RunResult> => {
  const cwd = opts.cwd ?? (await tmp("proj"));
  const home = opts.home ?? (await tmp("home"));
  const cmd = opts.ps
    ? ["pwsh", "-NoProfile", "-File", join(src, "install.ps1"), ...(opts.args ?? [])]
    : ["bash", join(src, "install.sh"), ...(opts.args ?? [])];

  // USERPROFILE too: install.ps1 takes it before HOME, on every system.
  const none = { USERPROFILE: undefined, XDG_CONFIG_HOME: undefined, OPENCODE_CONFIG: undefined, OPENCODE_CONFIG_DIR: undefined, OPENCODE_CONFIG_CONTENT: undefined };
  const proc = Bun.spawn(cmd, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...none, HOME: home, ...opts.settings, ...opts.env },
    timeout: opts.limit,
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { stdout, stderr, exitCode: await proc.exited, cwd, home };
};

/** Every relative path under a destination root, sorted. */
const installedPaths = async (root: string): Promise<string[]> => {
  const walk = async (dir: string, prefix = ""): Promise<string[]> => {
    const out: string[] = [];
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) out.push(...(await walk(join(dir, e.name), rel)));
      else out.push(rel);
    }
    return out;
  };
  return (await walk(root)).sort();
};

const sameBytes = async (a: string, b: string): Promise<boolean> =>
  Buffer.compare(await readFile(a), await readFile(b)) === 0;

describe("install.sh", () => {
  it("installs project-local, byte-identically, and verifies what landed", async () => {
    const src = await stagedSource();
    const { stdout, exitCode, cwd } = await run(src);

    expect(exitCode).toBe(0);
    expect(stdout).toMatch(/Verified \d+ of \d+ files/);

    const dest = join(cwd, ".opencode");
    const paths = await installedPaths(dest);
    // Enumerated from the source, not hardcoded — a literal list here would go
    // stale exactly as a literal list in the installer would. `.gitkeep`
    // placeholders are deliberately not installed: they exist to keep empty
    // directories in git and have no runtime role.
    const wanted = (await installedPaths(src)).filter(
      (p) => /^(skills|agents|commands)\//.test(p) && p.endsWith(".md"),
    );
    expect(paths).toEqual(wanted.sort());

    for (const rel of paths) {
      expect(await sameBytes(join(src, rel), join(dest, rel))).toBe(true);
    }
    // Test corpus and plugin source are deliberately not installed.
    expect(existsSync(join(dest, "fixtures"))).toBe(false);
    expect(existsSync(join(dest, "src"))).toBe(false);
    expect(existsSync(join(cwd, "AGENTS.md"))).toBe(false);
  });

  it("installs global into the given HOME, and nowhere else", async () => {
    const src = await stagedSource();
    const { exitCode, cwd, home } = await run(src, { args: ["--global"] });

    expect(exitCode).toBe(0);
    // FIRST: prove the temp HOME was honoured. If it were not, every assertion
    // below would pass while the files sat in the developer's real home.
    expect(existsSync(join(home, ".config/opencode"))).toBe(true);
    expect((await installedPaths(join(home, ".config/opencode"))).length).toBeGreaterThan(0);
    expect(existsSync(join(cwd, ".opencode"))).toBe(false);
  });

  it("refuses to clobber without --force, and copies nothing when it refuses", async () => {
    const src = await stagedSource();
    const first = await run(src);
    expect(first.exitCode).toBe(0);

    const dest = join(first.cwd, ".opencode");
    const edited = join(dest, "commands/create-goal.md");
    await writeFile(edited, (await readFile(edited, "utf8")) + "\nUSER EDIT\n");
    // Delete a DIFFERENT installed file. If the refusal happened mid-copy, this
    // one would be restored — which is the partial install the refusal exists
    // to prevent.
    await rm(join(dest, "agents/stride-opencode-lite-task-reviewer.md"));

    const second = await run(src, { cwd: first.cwd, home: first.home });

    expect(second.exitCode).not.toBe(0);
    expect(second.stderr).toContain("refusing to overwrite");
    expect(second.stderr).toContain("commands/create-goal.md");
    expect(await readFile(edited, "utf8")).toContain("USER EDIT");
    expect(existsSync(join(dest, "agents/stride-opencode-lite-task-reviewer.md"))).toBe(false);
  });

  it("--force overwrites and purges stale files inside a skill", async () => {
    const src = await stagedSource();
    const first = await run(src);
    const dest = join(first.cwd, ".opencode");
    const edited = join(dest, "commands/create-goal.md");
    await writeFile(edited, "clobbered\n");
    const stale = join(dest, "skills/stride-opencode-lite-init/STALE.md");
    await writeFile(stale, "stale\n");

    const second = await run(src, { args: ["--force"], cwd: first.cwd, home: first.home });

    expect(second.exitCode).toBe(0);
    expect(await sameBytes(join(src, "commands/create-goal.md"), edited)).toBe(true);
    // A file dropped from a skill in a later release must not survive.
    expect(existsSync(stale)).toBe(false);
  });

  it("fails when a source file is missing, naming it", async () => {
    // The source must be a git checkout for this to be detectable at all: the
    // manifest is enumerated FROM the source, so an absent file is simply never
    // enumerated. git still tracks it, which is the independent record.
    const src = await tmp("gitsrc");
    const clone = Bun.spawnSync(["git", "clone", "--quiet", repoRoot, src]);
    expect(clone.exitCode).toBe(0);
    await cp(join(repoRoot, "install.sh"), join(src, "install.sh"));
    await rm(join(src, "commands/create-goal.md"));

    const { stdout, stderr, exitCode } = await run(src);

    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("INSTALL IS INCOMPLETE");
    expect(stderr).toContain("commands/create-goal.md");
    expect(stdout).not.toContain("Verified");
  });

  it("fails when a source file is empty, blaming the source and not the copy", async () => {
    // Distinct from missing: proves the check is not existence-only. And the
    // heading matters — the copy was byte-perfect here, so reporting it under
    // "Corrupt after copy" would send the reader to the wrong file.
    const src = await stagedSource();
    await writeFile(join(src, "commands/create-goal.md"), "");

    const { stderr, exitCode } = await run(src);

    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("INSTALL IS INCOMPLETE");
    expect(stderr).toContain("Empty in the source:");
    expect(stderr).toContain("commands/create-goal.md (empty)");
    expect(stderr).not.toContain("Corrupt after copy:");
  });

  it("fails when a decisive skill did not land", async () => {
    const src = await stagedSource();
    await rm(join(src, "skills/stride-opencode-lite-workflow"), { recursive: true });

    const { stderr, exitCode } = await run(src);

    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("skills/stride-opencode-lite-workflow/SKILL.md did not land");
  });

  it("says so when the source is not a git checkout, rather than implying completeness", async () => {
    const src = await stagedSource();
    const { stdout, exitCode } = await run(src);

    expect(exitCode).toBe(0);
    expect(stdout).toContain("not a git checkout");
  });

  it("--help names the settings key of both OpenCode versions", async () => {
    const { stdout } = await run(await stagedSource(), { args: ["--help"] });
    for (const line of REGISTRATION) expect(stdout).toContain(line);
  });

  it("warns when the plugin is not registered, and not when it is", async () => {
    // The other half of the two-step trap: artifacts on disk with no plugin
    // registration means no hook section ever fires.
    const src = await stagedSource();
    const without = await run(src);
    expect(without.exitCode).toBe(0);
    expect(without.stderr).toContain(UNREGISTERED);
    for (const line of REGISTRATION) expect(without.stderr).toContain(line);

    const cwd = await tmp("registered");
    await writeFile(
      join(cwd, "opencode.json"),
      JSON.stringify({ plugin: ["github:cheezy/stride-opencode-lite"] }),
    );
    const withCfg = await run(src, { cwd });
    expect(withCfg.exitCode).toBe(0);
    expect(withCfg.stderr).not.toContain(UNREGISTERED);
  });

  it("prints usage for --help and rejects an unknown flag", async () => {
    const src = await stagedSource();

    const help = await run(src, { args: ["--help"] });
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("--global");
    expect(help.stdout).toContain("--force");
    expect(help.stdout).toContain("STEP 2");

    // A mistyped flag must not install anyway and report success.
    const bad = await run(src, { args: ["--forse"] });
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stderr).toContain("unknown argument");
  });

  it("handles a target path containing spaces", async () => {
    // Named as an edge case by the task. Quoting bugs in a shell installer are
    // the classic way this breaks, and they break silently-ish.
    const src = await stagedSource();
    const parent = await tmp("spaces");
    const cwd = join(parent, "my project dir");
    await mkdir(cwd, { recursive: true });

    const { stdout, exitCode } = await run(src, { cwd });

    expect(exitCode).toBe(0);
    expect(stdout).toMatch(/Verified \d+ of \d+ files/);
    expect((await installedPaths(join(cwd, ".opencode"))).length).toBeGreaterThan(0);
  });

  it("leaves another plugin's skills and agents alone", async () => {
    // Named as an edge case by the task. .opencode/ is shared ground: a user
    // with any other plugin installed already has these directories.
    const src = await stagedSource();
    const cwd = await tmp("shared");
    await mkdir(join(cwd, ".opencode/skills/some-other-plugin"), { recursive: true });
    await mkdir(join(cwd, ".opencode/agents"), { recursive: true });
    await writeFile(join(cwd, ".opencode/skills/some-other-plugin/SKILL.md"), "other\n");
    await writeFile(join(cwd, ".opencode/agents/unrelated.md"), "other\n");

    const { exitCode } = await run(src, { cwd });

    expect(exitCode).toBe(0);
    // Untouched, and — because the refusal is per path — not even a collision.
    expect(await readFile(join(cwd, ".opencode/skills/some-other-plugin/SKILL.md"), "utf8")).toBe("other\n");
    expect(await readFile(join(cwd, ".opencode/agents/unrelated.md"), "utf8")).toBe("other\n");
  });

  it("installs an untracked new skill rather than rejecting it", async () => {
    // The git cross-check asks "is anything TRACKED but absent from the tree?",
    // never "is everything in the tree tracked". A contributor adding a skill
    // that is not committed yet must not be blocked from installing it.
    const src = await tmp("gitsrc-untracked");
    expect(Bun.spawnSync(["git", "clone", "--quiet", repoRoot, src]).exitCode).toBe(0);
    await cp(join(repoRoot, "install.sh"), join(src, "install.sh"));
    await mkdir(join(src, "skills/stride-opencode-lite-brand-new"), { recursive: true });
    await writeFile(join(src, "skills/stride-opencode-lite-brand-new/SKILL.md"), "# new\n");

    const { stdout, exitCode, cwd } = await run(src);

    expect(exitCode).toBe(0);
    expect(existsSync(join(cwd, ".opencode/skills/stride-opencode-lite-brand-new/SKILL.md"))).toBe(true);
    // Derived, not hardcoded: the assertion that matters is "the untracked
    // skill was counted", not "the number is 5". A literal would break the day
    // a fifth real skill lands, for reasons unrelated to this test.
    const skillCount = (await readdir(join(src, "skills"), { withFileTypes: true })).filter((e) =>
      e.isDirectory(),
    ).length;
    expect(stdout).toMatch(new RegExp(`Skills:\\s+${skillCount}`));
  });

  it("refuses to install when a skill holds a file the manifest cannot match", async () => {
    // One predicate governs the preflight, the copy AND the verification, so
    // anything it does not match is neither installed nor reported — "broken
    // but green", strictly worse than the "installed but unverified" it
    // replaced. Nothing trips this today; the guard is what keeps that true.
    const src = await stagedSource();
    await writeFile(join(src, "skills/stride-opencode-lite-workflow/template.txt"), "x\n");

    const { stderr, exitCode } = await run(src);

    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("are inside a skill but are not .md");
    expect(stderr).toContain("template.txt");
  });

  it("installs a nested .md inside a skill", async () => {
    // The manifest is `find skills -mindepth 1 -type f -name '*.md'`, so depth
    // is not the limit — the extension is. Pinned so the guard above is
    // understood as narrow rather than as "skills are flat".
    const src = await stagedSource();
    await mkdir(join(src, "skills/stride-opencode-lite-workflow/refs"), { recursive: true });
    await writeFile(join(src, "skills/stride-opencode-lite-workflow/refs/deep.md"), "# deep\n");

    const { exitCode, cwd } = await run(src);

    expect(exitCode).toBe(0);
    expect(existsSync(join(cwd, ".opencode/skills/stride-opencode-lite-workflow/refs/deep.md"))).toBe(true);
  });

  it("is idempotent under --force", async () => {
    const src = await stagedSource();
    const first = await run(src);
    const second = await run(src, { args: ["--force"], cwd: first.cwd, home: first.home });

    expect(second.exitCode).toBe(0);
    const dest = join(first.cwd, ".opencode");
    for (const rel of await installedPaths(dest)) {
      expect(await sameBytes(join(src, rel), join(dest, rel))).toBe(true);
    }
  });
});

// pwsh start-up is ~1.5s per invocation and some cases spawn it three times,
// which overruns bun's 5s default. Raised deliberately rather than by trimming
// the cases: the multi-invocation ones are the clobber/force sequences, which
// are the point.
const PWSH_TIMEOUT_MS = 30_000;

describe.skipIf(!pwshPresent)("install.ps1 under pwsh", () => {
  it("names the settings key of both OpenCode versions, in its help and when the plugin is not registered", async () => {
    const src = await stagedSource();
    const [help, install] = await Promise.all([run(src, { ps: true, args: ["-Help"] }), run(src, { ps: true })]);
    for (const line of REGISTRATION) {
      expect(help.stdout).toContain(line);
      expect(install.stderr).toContain(line);
    }
  });

  it("installs the identical path set that install.sh does", async () => {
    // The assertion that stops install.ps1 rotting. Without it the PowerShell
    // script is shipped, never run, and free to diverge silently.
    const src = await stagedSource();
    const sh = await run(src);
    const ps = await run(src, { ps: true });

    expect(sh.exitCode).toBe(0);
    expect(ps.exitCode).toBe(0);
    expect(await installedPaths(join(ps.cwd, ".opencode"))).toEqual(
      await installedPaths(join(sh.cwd, ".opencode")),
    );
  }, PWSH_TIMEOUT_MS);

  it("copies byte-identically", async () => {
    const src = await stagedSource();
    const { cwd, exitCode } = await run(src, { ps: true });

    expect(exitCode).toBe(0);
    const dest = join(cwd, ".opencode");
    for (const rel of await installedPaths(dest)) {
      expect(await sameBytes(join(src, rel), join(dest, rel))).toBe(true);
    }
  }, PWSH_TIMEOUT_MS);

  it("refuses to clobber without -Force, and -Force overwrites", async () => {
    const src = await stagedSource();
    const first = await run(src, { ps: true });
    const edited = join(first.cwd, ".opencode/commands/create-goal.md");
    await writeFile(edited, "clobbered\n");

    const refused = await run(src, { ps: true, cwd: first.cwd, home: first.home });
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain("refusing to overwrite");
    expect(await readFile(edited, "utf8")).toBe("clobbered\n");

    const forced = await run(src, { ps: true, args: ["-Force"], cwd: first.cwd, home: first.home });
    expect(forced.exitCode).toBe(0);
    expect(await sameBytes(join(src, "commands/create-goal.md"), edited)).toBe(true);
  }, PWSH_TIMEOUT_MS);

  it("fails verification on an empty source file, with the same attribution", async () => {
    const src = await stagedSource();
    await writeFile(join(src, "commands/create-goal.md"), "");

    const { stderr, exitCode } = await run(src, { ps: true });

    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("INSTALL IS INCOMPLETE");
    expect(stderr).toContain("Empty in the source:");
    expect(stderr).not.toContain("Corrupt after copy:");
  }, PWSH_TIMEOUT_MS);

  it("names itself, not install.sh, in its messages", async () => {
    // Parity of behaviour, not of the script name: printing "install.sh" at a
    // user who ran install.ps1 would be a defect dressed as consistency.
    const src = await stagedSource();
    const first = await run(src, { ps: true });
    const refused = await run(src, { ps: true, cwd: first.cwd, home: first.home });

    expect(refused.stderr).toContain("install.ps1:");
    expect(refused.stderr).not.toContain("install.sh:");
    expect(refused.stderr).toContain("-Force");
  }, PWSH_TIMEOUT_MS);

  it("prints usage for -Help", async () => {
    const src = await stagedSource();
    const { stdout, exitCode } = await run(src, { ps: true, args: ["-Help"] });

    expect(exitCode).toBe(0);
    expect(stdout).toContain("-Global");
    expect(stdout).toContain("STEP 2");
  }, PWSH_TIMEOUT_MS);
});

/** What stands in the four old files of every released Lite version, and one line of the full plugin's explorer. */
const OLD_LITE = {
  "agents/task-explorer.md": "You are the stride-opencode-lite task-explorer: a read-only codebase explorer\n",
  "agents/task-reviewer.md": "You are the stride-opencode-lite task-reviewer: a code-change reviewer\n",
  "agents/create-decomposer.md": "You help the `stride-opencode-lite-create-goal` skill.\n",
  "commands/init.md": "All orchestration lives in `skills/stride-opencode-lite-init/SKILL.md`\n",
};
const FULL_PLUGINS = "You are a Stride Task Explorer specializing in targeted codebase exploration\n";
const OLD_NOTE = "an earlier version of Lite left these files";
const OTHER_NOTE = "these files have a name that Lite once used, but were not";

const place = async (root: string, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), text);
  }
};
/** The files that each of the two notes names, relative to `root`. */
const noted = (stderr: string, root: string): { old: string[]; other: string[] } => {
  const under = (note: string) => {
    const [, after] = stderr.split(note);
    // The list is the first run of indented lines after the note.
    const list = after?.match(/\n\n((?: {2}\S.*\n)+)/)?.[1] ?? "";
    return list.split("\n").filter(Boolean).map((line) => line.slice(line.indexOf(root) + root.length + 1));
  };
  return { old: under(OLD_NOTE), other: under(OTHER_NOTE) };
};

describe.each([
  ["install.sh", false, "--force"],
  ["install.ps1", true, "-Force"],
] as const)("%s and names", (_, ps, force) => {
  const only = it.skipIf(ps && !pwshPresent);

  only("names every old file of Lite's in both places, says how to tell it, and deletes none", async () => {
    const [cwd, home] = [await tmp("proj"), await tmp("home")];
    const roots = [join(cwd, ".opencode"), join(home, ".config/opencode")];
    for (const root of roots) await place(root, OLD_LITE);

    const { stderr, exitCode } = await run(repoRoot, { cwd, home, ps });

    expect(exitCode).toBe(0);
    expect(noted(stderr, cwd).old.slice(0, 4)).toEqual(Object.keys(OLD_LITE).map((path) => `.opencode/${path}`));
    expect(noted(stderr, home).old.slice(4)).toEqual(Object.keys(OLD_LITE).map((path) => `.config/opencode/${path}`));
    expect(stderr).not.toContain(OTHER_NOTE);
    expect(stderr).toContain("Lite's old files name stride-opencode-lite in their text,\nand the full plugin's files do not.");
    for (const root of roots) for (const [path, text] of Object.entries(OLD_LITE)) expect(await readFile(join(root, path), "utf8")).toBe(text);
  });

  only("an old task-explorer.md that is Lite's and one that is the full plugin's are named differently, and neither is deleted", async () => {
    const [cwd, home] = [await tmp("proj"), await tmp("home")];
    const [project, settings] = [join(cwd, ".opencode/agents/task-explorer.md"), join(home, ".config/opencode/agents/task-explorer.md")];
    await place(cwd, { ".opencode/agents/task-explorer.md": OLD_LITE["agents/task-explorer.md"] });
    await place(home, { ".config/opencode/agents/task-explorer.md": FULL_PLUGINS });

    const { stderr } = await run(repoRoot, { cwd, home, ps, args: [force] });

    expect(noted(stderr, cwd).old).toEqual([".opencode/agents/task-explorer.md"]);
    expect(noted(stderr, home).other).toEqual([".config/opencode/agents/task-explorer.md"]);
    expect(await readFile(project, "utf8")).toBe(OLD_LITE["agents/task-explorer.md"]);
    expect(await readFile(settings, "utf8")).toBe(FULL_PLUGINS);
  });

  only("an install and an update with no old files print nothing about them", async () => {
    const first = await run(repoRoot, { ps });
    const update = await run(repoRoot, { cwd: first.cwd, home: first.home, ps, args: [force] });
    for (const { stderr, exitCode } of [first, update]) {
      expect(exitCode).toBe(0);
      expect(stderr).not.toContain(OLD_NOTE);
      expect(stderr).not.toContain(OTHER_NOTE);
      expect(stderr).not.toContain("To tell them apart");
    }
  });

  only("an old agent file the person has edited is named and kept, also one rewritten beyond recognition", async () => {
    const cwd = await tmp("proj");
    const edited = `${OLD_LITE["agents/task-reviewer.md"]}\nMY OWN RULE\n`;
    await place(join(cwd, ".opencode"), { "agents/task-reviewer.md": edited, "commands/init.md": "MY OWN INIT\n" });

    const { stderr } = await run(repoRoot, { cwd, ps, args: [force] });

    expect(noted(stderr, cwd)).toEqual({ old: [".opencode/agents/task-reviewer.md"], other: [".opencode/commands/init.md"] });
    expect(stderr).toContain("If you changed one, copy your\nchange to the new file.");
    expect(await readFile(join(cwd, ".opencode/agents/task-reviewer.md"), "utf8")).toBe(edited);
    expect(await readFile(join(cwd, ".opencode/commands/init.md"), "utf8")).toBe("MY OWN INIT\n");
  });

  it.skipIf((ps && !pwshPresent) || process.getuid?.() === 0)("an old file that cannot be read is named as such, and kept", async () => {
    const cwd = await tmp("proj");
    const path = join(cwd, ".opencode/agents/task-explorer.md");
    await place(cwd, { ".opencode/agents/task-explorer.md": OLD_LITE["agents/task-explorer.md"] });
    await chmod(path, 0o000);

    const { stderr, exitCode } = await run(repoRoot, { cwd, ps });

    await chmod(path, 0o600);
    expect(exitCode).toBe(0);
    expect(noted(stderr, cwd)).toEqual({ old: [], other: [".opencode/agents/task-explorer.md (could not be read)"] });
    expect(await readFile(path, "utf8")).toBe(OLD_LITE["agents/task-explorer.md"]);
  });

  only("refuses to replace a person's own agent that already has one of the new names", async () => {
    const cwd = await tmp("proj");
    const theirs = ".opencode/agents/stride-opencode-lite-task-explorer.md";
    await place(cwd, { [theirs]: "MY OWN AGENT\n" });

    const { stderr, exitCode } = await run(repoRoot, { cwd, ps });

    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("refusing to overwrite");
    expect(stderr).toContain("agents/stride-opencode-lite-task-explorer.md");
    expect(await readFile(join(cwd, theirs), "utf8")).toBe("MY OWN AGENT\n");
    expect(existsSync(join(cwd, ".opencode/skills"))).toBe(false);
  });

  only("and the full plugin leave each other's files alone in one folder, in either order", async () => {
    const theirs = { "agents/task-explorer.md": FULL_PLUGINS, "agents/task-reviewer.md": FULL_PLUGINS, "commands/create-goals.md": "Theirs\n", "skills/stride-workflow/SKILL.md": "Theirs\n" };
    const cwd = await tmp("proj");
    const dest = join(cwd, ".opencode");
    await place(dest, theirs);
    const { exitCode } = await run(repoRoot, { cwd, ps });
    expect(exitCode).toBe(0);
    for (const [path, text] of Object.entries(theirs)) expect(await readFile(join(dest, path), "utf8")).toBe(text);
    // The other order: the full plugin's files are written over whatever is there.
    const second = await run(repoRoot, { ps });
    const other = join(second.cwd, ".opencode");
    const ours = await installedPaths(other);
    expect(ours).toContain("agents/stride-opencode-lite-task-explorer.md");
    await place(other, theirs);
    for (const path of ours) expect({ path, same: await sameBytes(join(repoRoot, path), join(other, path)) }).toEqual({ path, same: true });
  });
});

/** What an install holds, whole. A new command, agent or skill belongs in this list; nothing else does. */
const INSTALLED = [
  "agents/stride-opencode-lite-create-decomposer.md",
  "agents/stride-opencode-lite-task-explorer.md",
  "agents/stride-opencode-lite-task-reviewer.md",
  "commands/create-goal.md",
  "commands/create-task.md",
  "commands/stride-lite-init.md",
  "skills/stride-opencode-lite-create-goal/SKILL.md",
  "skills/stride-opencode-lite-create-task/SKILL.md",
  "skills/stride-opencode-lite-init/SKILL.md",
  "skills/stride-opencode-lite-workflow/SKILL.md",
];
const OLD_LIB = ["lib/load_requirements_dir.md", "lib/parse_args.md", "lib/resolve_output_path.md", "lib/slugify.md"];
const LIB_NOTE = "earlier versions of Lite put files with these names into the";
const RELATIVE_NOTE = "XDG_CONFIG_HOME does not hold an absolute path";
const FORMER_NOTE = "XDG_CONFIG_HOME names another folder";
const OWN_FOLDER_NOTE = "OPENCODE_CONFIG_DIR names another folder";
/** The last release that installed the lib files. In parts, since scaffold.test.ts allows the version in package.json only. */
const LAST_WITH_LIB = [0, 4, 0].join(".");

/** The paths under the note that starts with `note`, relative to `root`. */
const listed = (stderr: string, note: string, root: string): string[] =>
  (stderr.split(note)[1]?.match(/\n\n((?: {2}\S.*\n)+)/)?.[1] ?? "")
    .split("\n")
    .filter(Boolean)
    .map((line) => line.slice(line.indexOf(root) + root.length + 1));

/** Everything under `dir`, or nothing when it is not there. */
const inside = async (dir: string) => (existsSync(dir) ? await installedPaths(dir) : []);

/** The six cases of the global folder, the same for both installers. `value` is XDG_CONFIG_HOME, given a fresh folder. */
const PLACES: { name: string; value?: (dir: string) => string; usual: boolean; relative?: boolean; args?: false }[] = [
  { name: "a global install with XDG_CONFIG_HOME unset goes to ~/.config/opencode as before", usual: true },
  { name: "a global install with XDG_CONFIG_HOME set goes to its opencode folder and writes nothing under ~/.config", value: (dir) => join(dir, "not there yet/settings"), usual: false },
  { name: "a global install with XDG_CONFIG_HOME set to an empty value goes to ~/.config/opencode", value: () => "", usual: true },
  { name: "a global install with XDG_CONFIG_HOME set to a relative path goes to ~/.config/opencode, as the XDG rule says to ignore it", value: () => "my/settings", usual: true, relative: true },
  { name: "a global install with a space in XDG_CONFIG_HOME puts every file in that folder", value: (dir) => join(dir, "my own  settings"), usual: false },
  { name: "a project install does not change when XDG_CONFIG_HOME is set", value: (dir) => join(dir, "settings"), usual: false, args: false },
];
const checkPlace = async ({ value, usual, relative, args }: (typeof PLACES)[number], ps: boolean) => {
  const [cwd, home, dir] = [await tmp("proj"), await tmp("home"), await tmp("xdg")];
  const given = value?.(dir);
  const { stdout, stderr, exitCode } = await run(repoRoot, {
    cwd,
    home,
    ps,
    args: args === false ? [] : [ps ? "-Global" : "--global"],
    settings: given === undefined ? {} : { XDG_CONFIG_HOME: given },
  });

  expect(exitCode).toBe(0);
  const dest = args === false ? join(cwd, ".opencode") : usual ? join(home, ".config/opencode") : join(given!, "opencode");
  // The project's folder as the system knows it: on macOS the temporary folder is behind a link.
  expect(stdout).toMatch(new RegExp(`Verified ${INSTALLED.length} of ${INSTALLED.length} files at (/private)?${RegExp.escape(dest)} \\(`));
  expect(await installedPaths(dest)).toEqual(INSTALLED);
  // And nothing anywhere else.
  expect(await inside(cwd)).toEqual(args === false ? INSTALLED.map((path) => `.opencode/${path}`) : []);
  expect(await inside(join(home, ".config/opencode"))).toEqual(usual ? INSTALLED : []);
  if (!usual) expect(existsSync(join(home, ".config"))).toBe(false);
  expect((await inside(dir)).length).toBe(!usual && args !== false ? INSTALLED.length : 0);
  expect(stderr.includes(RELATIVE_NOTE)).toBe(relative === true);
  expect(stderr).not.toContain(FORMER_NOTE);
};

describe("install.sh and the global folder", () => {
  for (const place of PLACES) it(place.name, () => checkPlace(place, false));

  // As in a network folder on Git Bash, where dirname gives // for // and never /.
  it("ends its walk to the root where dirname gives two slashes", async () => {
    const bin = await tmp("bin");
    await writeFile(join(bin, "dirname"), '#!/bin/sh\nup="$(/usr/bin/dirname "$@")"\nif [ "$up" = / ]; then up=//; fi\nprintf \'%s\\n\' "$up"\n');
    await chmod(join(bin, "dirname"), 0o755);
    const { cwd, stderr, exitCode } = await run(repoRoot, { env: { PATH: `${bin}:${process.env.PATH}` }, limit: 10_000 });
    expect(exitCode).toBe(0);
    expect(stderr).toContain(UNREGISTERED);
    expect(await installedPaths(join(cwd, ".opencode"))).toEqual(INSTALLED);
  }, 20_000);

  // Git Bash is not run here: a made-up cygpath stands in for its own.
  it("has cygpath translate a Windows path, and without cygpath takes it for a relative one", async () => {
    for (const value of ["C:\\my settings", "d:/my settings", "\\\\server\\share"]) {
      const [bin, dir] = [await tmp("bin"), await tmp("xdg")];
      await writeFile(join(bin, "cygpath"), '#!/bin/sh\n[ "$1" = "-u" ] && printf \'%s\\n\' "$2" >"$ASKED" && printf \'%s\\n\' "$ANSWER"\n');
      await chmod(join(bin, "cygpath"), 0o755);
      const env = { PATH: `${bin}:${process.env.PATH}`, ASKED: join(bin, "asked"), ANSWER: join(dir, "translated") };
      const { stderr, exitCode, home } = await run(repoRoot, { args: ["--global"], settings: { XDG_CONFIG_HOME: value }, env });
      expect(exitCode).toBe(0);
      expect(await readFile(join(bin, "asked"), "utf8")).toBe(`${value}\n`);
      expect(await installedPaths(join(dir, "translated/opencode"))).toEqual(INSTALLED);
      expect(existsSync(join(home, ".config"))).toBe(false);
      expect(stderr).not.toContain(RELATIVE_NOTE);

      const without = await run(repoRoot, { args: ["--global"], settings: { XDG_CONFIG_HOME: value } });
      expect(without.exitCode).toBe(0);
      expect(await installedPaths(join(without.home, ".config/opencode"))).toEqual(INSTALLED);
      expect(without.stderr).toContain(RELATIVE_NOTE);
    }
  });
});

describe.skipIf(!pwshPresent)("install.ps1 and the global folder", () => {
  it("a run of these tests never installs into the folder of the person who runs them", async () => {
    const own = await tmp("own-profile");
    const before = process.env.USERPROFILE;
    process.env.USERPROFILE = own;
    try {
      const { home, exitCode } = await run(repoRoot, { ps: true, args: ["-Global"] });
      expect(exitCode).toBe(0);
      expect(await installedPaths(join(home, ".config/opencode"))).toEqual(INSTALLED);
      expect(await readdir(own)).toEqual([]);
    } finally {
      if (before === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = before;
    }
  }, PWSH_TIMEOUT_MS);

  it("install.ps1 -Global passes the same six cases", async () => {
    await Promise.all(PLACES.map((place) => checkPlace(place, true)));
  }, PWSH_TIMEOUT_MS);

  it("refuses a backslash in the folder, which PowerShell would read as the start of another one", async () => {
    const dir = await tmp("xdg");
    const { stderr, exitCode } = await run(repoRoot, { ps: true, args: ["-Global"], settings: { XDG_CONFIG_HOME: join(dir, "a\\b") } });
    expect(exitCode).toBe(1);
    expect(stderr).toContain("has a backslash in it");
    expect(await inside(dir)).toEqual([]);
  }, PWSH_TIMEOUT_MS);

  // On this system, with the variables that Windows sets. Nothing is written to a Windows path.
  it("takes a drive or a server for an absolute path on Windows, and a leading slash for none", async () => {
    const start = async (value: string) => {
      const home = await tmp("home");
      return run(repoRoot, { ps: true, home, args: ["-Global"], settings: { XDG_CONFIG_HOME: value }, env: { OS: "Windows_NT", USERPROFILE: home } });
    };
    await Promise.all([
      ...["C:\\a\\..\\b", "d:/a/../b", "\\\\server\\..\\share"].map(async (value) => {
        const { stderr, exitCode, home } = await start(value);
        expect(exitCode).toBe(1);
        expect(stderr).toContain("has a .. in it");
        expect(existsSync(join(home, ".config"))).toBe(false);
      }),
      (async () => {
        const { stderr, exitCode, home } = await start("/a/../b");
        expect(exitCode).toBe(0);
        expect(stderr).toContain(RELATIVE_NOTE);
        expect(await installedPaths(join(home, ".config/opencode"))).toEqual(INSTALLED);
      })(),
    ]);
  }, PWSH_TIMEOUT_MS);

  it("finishes a project install when a settings folder is on a drive that is not there", async () => {
    const gone = "Z:\\gone";
    await Promise.all(
      [{ OPENCODE_CONFIG_DIR: gone }, { XDG_CONFIG_HOME: gone }].map(async (settings) => {
        const home = await tmp("home");
        const { cwd, stderr, exitCode } = await run(repoRoot, { ps: true, home, settings, env: { OS: "Windows_NT", USERPROFILE: home } });
        expect(exitCode).toBe(0);
        expect(stderr).toContain(UNREGISTERED);
        expect(await installedPaths(join(cwd, ".opencode"))).toEqual(INSTALLED);
      }),
    );
  }, PWSH_TIMEOUT_MS);

  it("prints no long dash, which Windows PowerShell 5.1 can read as the end of a string", async () => {
    const code = (await readFile(join(repoRoot, "install.ps1"), "utf8")).replace(/<#[\s\S]*?#>/, "");
    expect(code.split("\n").filter((line) => line.includes("—") && !/^\s*#/.test(line))).toEqual([]);
  });
});

describe.each([
  ["install.sh", false, "--force", "--global"],
  ["install.ps1", true, "-Force", "-Global"],
] as const)("%s and the settings", (script, ps, force, global) => {
  const only = (name: string, body: () => Promise<void>) => it.skipIf(ps && !pwshPresent)(name, body, PWSH_TIMEOUT_MS);

  only("the installed file list is exactly the expected one, in both installers", async () => {
    const { cwd, stdout, exitCode } = await run(repoRoot, { ps });
    expect(exitCode).toBe(0);
    expect(await installedPaths(join(cwd, ".opencode"))).toEqual(INSTALLED);
    expect(await readdir(join(cwd, ".opencode"))).not.toContain("lib");
    expect(stdout).not.toContain("Lib:");
  });

  only("a folder with characters that a shell or PowerShell gives a meaning is used as it is written", async () => {
    const dir = await tmp("xdg");
    const odd = join(dir, "a [b] $HOME `c` 'd' \"e\" & *");
    const first = await run(repoRoot, { ps, args: [global], settings: { XDG_CONFIG_HOME: odd } });
    expect(first.exitCode).toBe(0);
    const update = await run(repoRoot, { ps, home: first.home, args: [global, force], settings: { XDG_CONFIG_HOME: odd } });
    expect(update.exitCode).toBe(0);
    expect(await readdir(dir)).toEqual(["a [b] $HOME `c` 'd' \"e\" & *"]);
    expect(await installedPaths(join(odd, "opencode"))).toEqual(INSTALLED);
  });

  only("a folder with .. in it is refused before anything is written, and one with dots in a name is not", async () => {
    const dir = await tmp("xdg");
    for (const value of [`${dir}/a/../b`, `${dir}/..`]) {
      const { stderr, exitCode, home } = await run(repoRoot, { ps, args: [global], settings: { XDG_CONFIG_HOME: value } });
      expect(exitCode).toBe(1);
      expect(stderr).toContain(`${script}: ${value}/opencode has a .. in it`);
      expect(await inside(dir)).toEqual([]);
      expect(existsSync(join(home, ".config"))).toBe(false);
    }
    const { exitCode } = await run(repoRoot, { ps, args: [global], settings: { XDG_CONFIG_HOME: join(dir, "a..b") } });
    expect(exitCode).toBe(0);
    expect(await installedPaths(join(dir, "a..b/opencode"))).toEqual(INSTALLED);
  });

  only("a slash at the end of XDG_CONFIG_HOME changes nothing, and a value of spaces is a relative one", async () => {
    const dir = await tmp("xdg");
    const slash = await run(repoRoot, { ps, args: [global], settings: { XDG_CONFIG_HOME: `${dir}/` } });
    expect(slash.exitCode).toBe(0);
    expect(slash.stdout).toContain(` files at ${dir}/opencode (`);
    expect(await installedPaths(join(dir, "opencode"))).toEqual(INSTALLED);
    const spaces = await run(repoRoot, { ps, args: [global], settings: { XDG_CONFIG_HOME: "  " } });
    expect(spaces.exitCode).toBe(0);
    expect(spaces.stderr).toContain(RELATIVE_NOTE);
    expect(await installedPaths(join(spaces.home, ".config/opencode"))).toEqual(INSTALLED);
    expect(await installedPaths(spaces.cwd)).toEqual([]);
  });

  only("a global install says when OpenCode 2 reads another folder because of OPENCODE_CONFIG_DIR", async () => {
    const [dir, own] = [await tmp("xdg"), await tmp("own")];
    const start = (OPENCODE_CONFIG_DIR: string, args: string[]) => run(repoRoot, { ps, args, settings: { XDG_CONFIG_HOME: dir, OPENCODE_CONFIG_DIR } });
    const other = await start(own, [global]);
    expect(other.exitCode).toBe(0);
    expect(other.stderr).toContain(OWN_FOLDER_NOTE);
    expect(await inside(own)).toEqual([]);
    // The same folder, also through a link, a folder that is not there, an empty value and a project install.
    await symlink(join(dir, "opencode"), join(own, "link"));
    expect((await start(join(own, "link"), [global, force])).stderr).not.toContain(OWN_FOLDER_NOTE);
    expect((await start(join(own, "nowhere"), [global, force])).stderr).toContain(OWN_FOLDER_NOTE);
    expect((await start("", [global, force])).stderr).not.toContain(OWN_FOLDER_NOTE);
    expect((await start(own, [])).stderr).not.toContain(OWN_FOLDER_NOTE);
  });

  only("the settings files it looks at are those of both OpenCode versions, in this order", async () => {
    const top = await realpath(await tmp("settings"));
    const cwd = join(top, "repo/deep");
    await mkdir(join(top, "repo/.git"), { recursive: true });
    await mkdir(cwd);
    // The function by itself: what it names in the system's folder must not be written by a test.
    const code = await readFile(join(repoRoot, script), "utf8");
    const body = code.match(ps ? /^function Get-SettingsFiles \{\n[\s\S]*?^\}/m : /^settings_files\(\) \{\n[\s\S]*?^\}/m)![0];
    const cmd = ps
      ? ["pwsh", "-NoProfile", "-Command", `$onWindows = $false; $readRoot = '/x/opencode'; $homeDir = '/h'\n${body}\nGet-SettingsFiles`]
      : ["bash", "-c", `READ_ROOT=/x/opencode\n${body}\nsettings_files`];
    const proc = Bun.spawnSync(cmd, { cwd, env: { ...process.env, PWD: cwd, HOME: ps ? top : "/h", OPENCODE_CONFIG: "/one.json", OPENCODE_CONFIG_DIR: "/own" } });

    const both = (folder: string) => [`${folder}/opencode.json`, `${folder}/opencode.jsonc`];
    const above: string[] = [];
    for (let folder = cwd; ; folder = dirname(folder)) {
      const at = folder === "/" ? "" : folder;
      above.push(...both(at), ...both(`${at}/.opencode`));
      if (folder === "/") break;
    }
    const system = process.platform === "darwin" ? "/Library/Application Support/opencode" : "/etc/opencode";
    expect(proc.stdout.toString().replaceAll("//", "/").trim().split("\n")).toEqual([
      ...above,
      "/x/opencode/config.json",
      ...both("/x/opencode"),
      ...both("/own"),
      ...both("/h/.opencode"),
      "/one.json",
      ...both(system),
    ]);
  });

  only("after a relative XDG_CONFIG_HOME the registration note neither trusts nor names the usual folder", async () => {
    const plugin = '{ "plugin": ["github:cheezy/stride-opencode-lite"] }';
    const settings = { XDG_CONFIG_HOME: "my/settings" };
    const [home, cwd] = [await tmp("home"), await tmp("proj")];
    await place(home, { ".config/opencode/opencode.json": plugin });
    const { stderr } = await run(repoRoot, { ps, home, settings });
    expect(stderr).toContain(UNREGISTERED);
    expect(stderr).toContain("In opencode.json in your project:\n");
    expect(stderr).not.toContain(".config/opencode/opencode.json");
    // The folder that OpenCode makes of the value when it is started here.
    await place(cwd, { "my/settings/opencode/opencode.json": plugin });
    expect((await run(repoRoot, { ps, cwd, settings })).stderr).not.toContain(UNREGISTERED);
  });

  only("a settings file that cannot be read counts as one without the plugin and stops nothing", async () => {
    const cwd = await tmp("proj");
    await place(cwd, { "opencode.json": '{ "plugin": ["github:cheezy/stride-opencode-lite"] }' });
    await chmod(join(cwd, "opencode.json"), 0);
    const { stderr, exitCode } = await run(repoRoot, { ps, cwd });
    expect(exitCode).toBe(0);
    expect(stderr).toContain(UNREGISTERED);
    expect(stderr).not.toMatch(/denied/i);
  });

  only("the registration note stays away for opencode.json, opencode.jsonc and a settings folder under XDG_CONFIG_HOME", async () => {
    const plugin = '["github:cheezy/stride-opencode-lite"]';
    const commented = `{\n  // my plugins\n  /* one\n  more */ "plugins": [\n    "another", // not the last\n    "file:///home/me/stride-opencode-lite",\n  ],\n}\n`;
    /** Files under `<dir>/project`, `<dir>/home` and `<dir>/xdg`; with `at`, the run starts in that folder. */
    const cases: { files: Record<string, string>; at?: string; settings?: (dir: string) => Settings }[] = [
      { files: { "project/opencode.json": `{ "plugin": ${plugin} }` } },
      { files: { "project/opencode.jsonc": commented } },
      { files: { "project/.opencode/opencode.json": `{ "plugins": ${plugin} }` } },
      { files: { "project/.opencode/opencode.jsonc": commented } },
      { files: { "project/opencode.json": `{"$schema":"https://opencode.ai/config.json","plugins":[{"package":"github:cheezy/stride-opencode-lite"}]}` } },
      { files: { "project/.git/HEAD": "", "project/opencode.json": `{ "plugin": ${plugin} }` }, at: "project/deep/down" },
      { files: { "opencode.json": `{ "plugin": ${plugin} }` } },
      // OpenCode 2 reads this one, above the top of the project's repository.
      { files: { "opencode.json": `{ "plugins": ${plugin} }`, "project/.git/HEAD": "" } },
      { files: { "home/.opencode/opencode.json": `{ "plugin": ${plugin} }` } },
      { files: { "home/.opencode/opencode.jsonc": commented } },
      { files: { "home/.config/opencode/opencode.jsonc": commented } },
      { files: { "home/.config/opencode/config.json": `{ "plugin": ${plugin} }` } },
      { files: { "xdg/opencode/opencode.json": `{ "plugins": ${plugin} }` }, settings: (dir) => ({ XDG_CONFIG_HOME: join(dir, "xdg") }) },
      { files: { "xdg/opencode/opencode.jsonc": commented }, settings: (dir) => ({ XDG_CONFIG_HOME: join(dir, "xdg") }) },
      { files: { "xdg/my own.json": `{ "plugin": ${plugin} }` }, settings: (dir) => ({ OPENCODE_CONFIG: join(dir, "xdg/my own.json") }) },
      { files: { "xdg/opencode.json": `{ "plugin": ${plugin} }` }, settings: (dir) => ({ OPENCODE_CONFIG_DIR: join(dir, "xdg") }) },
      { files: {}, settings: () => ({ OPENCODE_CONFIG_CONTENT: `{ "plugin": ${plugin} }` }) },
    ];
    const notes = await Promise.all(
      cases.map(async ({ files, at = "project", settings }) => {
        const dir = await tmp("settings");
        await place(dir, files);
        await mkdir(join(dir, at), { recursive: true });
        await mkdir(join(dir, "home"), { recursive: true });
        const { stderr, exitCode } = await run(repoRoot, { ps, cwd: join(dir, at), home: join(dir, "home"), settings: settings?.(dir) });
        return { exitCode, note: stderr.includes(UNREGISTERED) };
      }),
    );
    expect(notes).toEqual(cases.map(() => ({ exitCode: 0, note: false })));
  });

  only("the registration note stays for a comment, for another setting and for a file that OpenCode does not read", async () => {
    const xdg = (dir: string) => ({ XDG_CONFIG_HOME: join(dir, "xdg") });
    const plugin = '{ "plugin": ["github:cheezy/stride-opencode-lite"] }';
    const cases: { files: Record<string, string>; at?: string; settings?: (dir: string) => Settings }[] = [
      { files: { "project/opencode.jsonc": '{\n  // "plugin": ["github:cheezy/stride-opencode-lite"]\n}\n' } },
      { files: { "project/opencode.jsonc": '{\n  "plugin": [\n    // "github:cheezy/stride-opencode-lite"\n  ]\n}\n' } },
      { files: { "project/opencode.jsonc": '{\n  /* "plugin": [\n "github:cheezy/stride-opencode-lite"] */\n  "plugin": ["another"]\n}\n' } },
      { files: { "project/opencode.json": '{ "plugin": ["github:cheezy/stride-opencode"], "agent": { "stride-opencode-lite-task-explorer": { "model": "a/b" } } }' } },
      { files: { "project/opencode.json": '{ "plugin": [], "instructions": ["docs/stride-opencode-lite.md"] }' } },
      { files: { "project/opencode.json": '{ "agent": { "plugin": ["stride-opencode-lite"] } }' } },
      { files: { "project/opencode.json": "" } },
      { files: { "project/other.json": plugin } },
      // OpenCode does not read this folder while XDG_CONFIG_HOME names another.
      { files: { "home/.config/opencode/opencode.json": plugin }, settings: xdg },
      // Both versions read config.json in the global folder only.
      { files: { "own/config.json": plugin }, settings: (dir) => ({ OPENCODE_CONFIG_DIR: join(dir, "own") }) },
    ];
    const notes = await Promise.all(
      cases.map(async ({ files, settings }) => {
        const dir = await tmp("settings");
        await place(dir, files);
        for (const folder of ["project", "home"]) await mkdir(join(dir, folder), { recursive: true });
        const { stderr } = await run(repoRoot, { ps, cwd: join(dir, "project"), home: join(dir, "home"), settings: settings?.(dir) });
        return stderr.includes(UNREGISTERED);
      }),
    );
    expect(notes).toEqual(cases.map(() => true));
  });

  only("the registration note names the settings folder that OpenCode reads", async () => {
    const dir = await tmp("xdg");
    const { stderr } = await run(repoRoot, { ps, settings: { XDG_CONFIG_HOME: dir } });
    expect(stderr).toContain(`or in\n${dir}/opencode/opencode.json:\n`);
  });

  only(`an update over ${LAST_WITH_LIB} names the old lib files and deletes none`, async () => {
    const cwd = await tmp("proj");
    const old = Object.fromEntries(OLD_LIB.map((path) => [path, `what ${path} held\n`]));
    await place(join(cwd, ".opencode"), { ...old, "lib/another-plugins.md": "Theirs\n" });

    const { stderr, exitCode } = await run(repoRoot, { cwd, ps, args: [force] });

    expect(exitCode).toBe(0);
    expect(listed(stderr, LIB_NOTE, cwd)).toEqual(OLD_LIB.map((path) => `.opencode/${path}`));
    for (const [path, text] of Object.entries(old)) expect(await readFile(join(cwd, ".opencode", path), "utf8")).toBe(text);
    expect(await readFile(join(cwd, ".opencode/lib/another-plugins.md"), "utf8")).toBe("Theirs\n");
  });

  only("an install beside another plugin's lib folder says nothing about it", async () => {
    const cwd = await tmp("proj");
    await place(join(cwd, ".opencode"), { "lib/another-plugins.md": "Theirs\n" });
    const { stderr } = await run(repoRoot, { cwd, ps });
    expect(stderr).not.toContain(LIB_NOTE);
  });

  only("a global install names an older one in ~/.config/opencode once XDG_CONFIG_HOME is set, and leaves it whole", async () => {
    const [home, dir] = [await tmp("home"), await tmp("xdg")];
    const former = join(home, ".config/opencode");
    await place(former, { ...OLD_LITE, "lib/slugify.md": "old\n", "agents/my-own.md": "Mine\n", "commands/create-goal.md": "old\n", "skills/stride-opencode-lite-workflow/SKILL.md": "old\n" });
    const before = await installedPaths(former);

    const { stderr, exitCode } = await run(repoRoot, { home, ps, args: [global], settings: { XDG_CONFIG_HOME: dir } });

    expect(exitCode).toBe(0);
    expect(listed(stderr, FORMER_NOTE, home).sort()).toEqual(
      ["commands/create-goal.md", "lib/slugify.md", "skills/stride-opencode-lite-workflow", ...Object.keys(OLD_LITE)].map((path) => `.config/opencode/${path}`).sort(),
    );
    // Once: OpenCode does not read that folder, so none of the other notes is about it.
    expect(stderr).not.toContain(OLD_NOTE);
    expect(stderr).not.toContain(LIB_NOTE);
    expect(await installedPaths(former)).toEqual(before);
    expect(await readFile(join(former, "commands/create-goal.md"), "utf8")).toBe("old\n");
  });

  only("a ~/.config/opencode that is the same folder through a link, whole or in part, is not called an older install", async () => {
    const [whole, part] = [await tmp("home"), await tmp("home")];
    await mkdir(join(whole, "dotfiles/opencode"), { recursive: true });
    await symlink(join(whole, "dotfiles"), join(whole, ".config"));
    await mkdir(join(part, "dotfiles/opencode/agents"), { recursive: true });
    await mkdir(join(part, ".config/opencode"), { recursive: true });
    await symlink(join(part, "dotfiles/opencode/agents"), join(part, ".config/opencode/agents"));
    for (const home of [whole, part]) {
      const { stderr, exitCode } = await run(repoRoot, { home, ps, args: [global], settings: { XDG_CONFIG_HOME: join(home, "dotfiles") } });
      expect(exitCode).toBe(0);
      expect(stderr).not.toContain(FORMER_NOTE);
      expect(await installedPaths(join(home, "dotfiles/opencode"))).toEqual(INSTALLED);
    }
  });

  only("installs through skills, agents and commands folders that are links, and counts what they hold", async () => {
    const [cwd, elsewhere] = [await tmp("proj"), await tmp("elsewhere")];
    for (const kind of ["skills", "agents", "commands"]) {
      await mkdir(join(elsewhere, kind));
      await mkdir(join(cwd, ".opencode"), { recursive: true });
      await symlink(join(elsewhere, kind), join(cwd, ".opencode", kind));
    }
    const { stdout, exitCode } = await run(repoRoot, { cwd, ps });
    expect(exitCode).toBe(0);
    expect(stdout).toMatch(/Skills: +4\n +Agents: +3\n +Commands: +3\n/);
    expect(await installedPaths(elsewhere)).toEqual(INSTALLED);
  });

  only("a skill folder that is a link is a collision, also when it leads to a folder with none of the plugin's files", async () => {
    const [cwd, elsewhere] = [await tmp("proj"), await tmp("elsewhere")];
    await place(elsewhere, { "notes.md": "Mine\n" });
    await mkdir(join(cwd, ".opencode/skills"), { recursive: true });
    await symlink(elsewhere, join(cwd, ".opencode/skills/stride-opencode-lite-init"));

    const refused = await run(repoRoot, { cwd, ps });
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("refusing to overwrite 1 existing file(s)");
    expect(refused.stderr).toContain("  skills/stride-opencode-lite-init\n");
    expect(await installedPaths(elsewhere)).toEqual(["notes.md"]);

    expect((await run(repoRoot, { cwd, ps, args: [force] })).exitCode).toBe(0);
    expect(await installedPaths(elsewhere)).toEqual(["notes.md"]);
    expect(await installedPaths(join(cwd, ".opencode"))).toEqual(INSTALLED);
  });

  only("a lib folder that cannot be written does not end a global install with an error", async () => {
    const [home, dir] = [await tmp("home"), await tmp("xdg")];
    await place(join(home, ".config/opencode"), { "lib/slugify.md": "old\n" });
    const lib = join(dir, "opencode/lib");
    await place(dir, { "opencode/lib/another-plugins.md": "Theirs\n" });
    await chmod(lib, 0o555);
    try {
      const { stderr, exitCode } = await run(repoRoot, { home, ps, args: [global], settings: { XDG_CONFIG_HOME: dir } });
      expect(exitCode).toBe(0);
      expect(listed(stderr, FORMER_NOTE, home)).toEqual([".config/opencode/lib/slugify.md"]);
    } finally {
      await chmod(lib, 0o755);
    }
  });

  only("a project install says nothing about an older global one", async () => {
    const [home, dir] = [await tmp("home"), await tmp("xdg")];
    await place(join(home, ".config/opencode"), { "commands/create-goal.md": "old\n" });
    const { stderr } = await run(repoRoot, { home, ps, settings: { XDG_CONFIG_HOME: dir } });
    expect(stderr).not.toContain(FORMER_NOTE);
  });

  only("a link in the place of a file or a skill is a collision, and an update replaces the link and not what it leads to", async () => {
    const [cwd, elsewhere] = [await tmp("proj"), await tmp("elsewhere")];
    const dest = join(cwd, ".opencode");
    await place(elsewhere, { "mine.md": "Mine\n", "skill/SKILL.md": "Mine\n", "skill/notes.md": "Mine\n" });
    await place(dest, { "commands/other.md": "Theirs\n", "skills/other/SKILL.md": "Theirs\n" });
    await symlink(join(elsewhere, "mine.md"), join(dest, "commands/create-goal.md"));
    await symlink(join(elsewhere, "nowhere.md"), join(dest, "commands/create-task.md"));
    await symlink(join(elsewhere, "skill"), join(dest, "skills/stride-opencode-lite-init"));

    const refused = await run(repoRoot, { cwd, ps });
    expect(refused.exitCode).toBe(1);
    for (const path of ["commands/create-goal.md", "commands/create-task.md", "skills/stride-opencode-lite-init/SKILL.md"]) expect(refused.stderr).toContain(`  ${path}\n`);
    expect(await readlink(join(dest, "commands/create-goal.md"))).toBe(join(elsewhere, "mine.md"));

    const update = await run(repoRoot, { cwd, ps, args: [force] });
    expect(update.exitCode).toBe(0);
    expect(await installedPaths(elsewhere)).toEqual(["mine.md", "skill/SKILL.md", "skill/notes.md"]);
    for (const path of ["mine.md", "skill/SKILL.md", "skill/notes.md"]) expect(await readFile(join(elsewhere, path), "utf8")).toBe("Mine\n");
    for (const path of INSTALLED) expect({ path, same: await sameBytes(join(repoRoot, path), join(dest, path)) }).toEqual({ path, same: true });
    // Files again, and not links to files with the right text.
    await expect(readlink(join(dest, "commands/create-goal.md"))).rejects.toThrow();
  });
});

describe("install.sh without a home folder", () => {
  it("installs into XDG_CONFIG_HOME, and without that says that HOME is not set and writes nothing", async () => {
    const [cwd, dir] = [await tmp("proj"), await tmp("xdg")];
    const start = (settings: Record<string, string>) =>
      Bun.spawnSync(["bash", join(repoRoot, "install.sh"), "--global"], { cwd, env: { PATH: process.env.PATH!, ...settings } });
    expect(start({ XDG_CONFIG_HOME: dir }).exitCode).toBe(0);
    expect(await installedPaths(join(dir, "opencode"))).toEqual(INSTALLED);
    const without = start({});
    expect(without.exitCode).toBe(1);
    expect(without.stderr.toString()).toContain("HOME is not set");
    expect(await installedPaths(cwd)).toEqual([]);
  });
});

describe.each([["install.sh", false], ["install.ps1", true]] as const)("%s outside a whole clone", (script, ps) => {
  it.skipIf(ps && !pwshPresent)("copies nothing and says to start it from the project", async () => {
    const alone = await tmp("alone");
    await cp(join(repoRoot, script), join(alone, script));
    const { stderr, exitCode, cwd } = await run(alone, { ps });

    expect(exitCode).toBe(1);
    expect(stderr).toContain("start the installer of that clone from your project.");
    expect(await readdir(cwd)).toEqual([]);
  }, PWSH_TIMEOUT_MS);
});

describe("the install steps of the README, run as they stand there", () => {
  const CLONE = "git clone https://github.com/cheezy/stride-opencode-lite.git ~/stride-opencode-lite";

  /** The commands of Step 2's block in this language, with a made-up project for the example's. */
  const step2 = async (language: string, project: string): Promise<string[]> => {
    const readme = await Bun.file(join(repoRoot, "README.md")).text();
    const section = readme.split("### Step 2")[1]!.split("\n#### ")[0]!;
    const block = section.split(`\n\`\`\`${language}\n`)[1]!.split("\n```")[0]!;
    return block.split("\n").map((line) => line.replace("/path/to/your/project", `"${project}"`));
  };

  /** A home folder that holds the clone, and a project that has nothing yet. */
  const place = async () => {
    const [home, project] = [await tmp("home"), await tmp("proj")];
    await symlink(repoRoot, join(home, "stride-opencode-lite"));
    return { home, project };
  };

  const start = (cmd: string[], cwd: string, home: string) =>
    Bun.spawnSync(cmd, { cwd, env: { PATH: process.env.PATH, HOME: home } }).exitCode;

  it("a person who follows them gets the files in the project and in the settings folder", async () => {
    const { home, project } = await place();
    const [clone, ...lines] = await step2("bash", project);
    expect(clone).toBe(CLONE);
    expect(start(["bash", "-ec", lines.join("\n")], home, home)).toBe(0);

    const inProject = await installedPaths(join(project, ".opencode"));
    expect(inProject).toContain("commands/create-goal.md");
    expect(await installedPaths(join(home, ".config/opencode"))).toEqual(inProject);
  });

  it.skipIf(!pwshPresent)("the PowerShell lines do the same", async () => {
    const { home, project } = await place();
    const [clone, ...lines] = await step2("powershell", project);
    expect(clone).toBe('git clone https://github.com/cheezy/stride-opencode-lite.git "$HOME/stride-opencode-lite"');
    expect(start(["pwsh", "-NoProfile", "-Command", lines.join("\n")], home, home)).toBe(0);

    const inProject = await installedPaths(join(project, ".opencode"));
    expect(inProject).toContain("commands/create-goal.md");
    const settings = join(home, ".config/opencode");
    expect(existsSync(join(settings, "commands/create-goal.md"))).toBe(true);
  }, PWSH_TIMEOUT_MS);
});

describe("what an install leaves out", () => {
  it("no command, agent or skill names a file of this repository that an install does not hold", async () => {
    // Everything here that is not installed, as a text would name it.
    const left = (await installedPaths(join(repoRoot, "lib"))).filter((name) => name.endsWith(".md")).flatMap((name) => [`lib/${name}`, name]);
    expect(left).toHaveLength(8);
    left.push("fixtures/", "test/host");
    for (const path of INSTALLED) {
      const text = await readFile(join(repoRoot, path), "utf8");
      expect({ path, names: left.filter((name) => text.includes(name)) }).toEqual({ path, names: [] });
    }
  });
});
