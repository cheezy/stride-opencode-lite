import { afterAll, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, cp, mkdtemp, mkdir, rm, writeFile, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
 */

const repoRoot = new URL("..", import.meta.url).pathname;
const scratch: string[] = [];
/** What each OpenCode version needs in its settings, as both installers print it. */
const REGISTRATION = [
  '{ "plugin": ["github:cheezy/stride-opencode-lite"] }     (OpenCode 1)',
  '{ "plugins": ["github:cheezy/stride-opencode-lite"] }    (OpenCode 2)',
];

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

interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  cwd: string;
  home: string;
}

const run = async (
  src: string,
  opts: { args?: string[]; cwd?: string; home?: string; ps?: boolean } = {},
): Promise<RunResult> => {
  const cwd = opts.cwd ?? (await tmp("proj"));
  const home = opts.home ?? (await tmp("home"));
  const cmd = opts.ps
    ? ["pwsh", "-NoProfile", "-File", join(src, "install.ps1"), ...(opts.args ?? [])]
    : ["bash", join(src, "install.sh"), ...(opts.args ?? [])];

  const proc = Bun.spawn(cmd, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, HOME: home },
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
      (p) => /^(skills|agents|commands|lib)\//.test(p) && p.endsWith(".md"),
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
    const edited = join(dest, "lib/slugify.md");
    await writeFile(edited, (await readFile(edited, "utf8")) + "\nUSER EDIT\n");
    // Delete a DIFFERENT installed file. If the refusal happened mid-copy, this
    // one would be restored — which is the partial install the refusal exists
    // to prevent.
    await rm(join(dest, "agents/stride-opencode-lite-task-reviewer.md"));

    const second = await run(src, { cwd: first.cwd, home: first.home });

    expect(second.exitCode).not.toBe(0);
    expect(second.stderr).toContain("refusing to overwrite");
    expect(second.stderr).toContain("lib/slugify.md");
    expect(await readFile(edited, "utf8")).toContain("USER EDIT");
    expect(existsSync(join(dest, "agents/stride-opencode-lite-task-reviewer.md"))).toBe(false);
  });

  it("--force overwrites and purges stale files inside a skill", async () => {
    const src = await stagedSource();
    const first = await run(src);
    const dest = join(first.cwd, ".opencode");
    const edited = join(dest, "lib/slugify.md");
    await writeFile(edited, "clobbered\n");
    const stale = join(dest, "skills/stride-opencode-lite-init/STALE.md");
    await writeFile(stale, "stale\n");

    const second = await run(src, { args: ["--force"], cwd: first.cwd, home: first.home });

    expect(second.exitCode).toBe(0);
    expect(await sameBytes(join(src, "lib/slugify.md"), edited)).toBe(true);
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
    await writeFile(join(src, "lib/slugify.md"), "");

    const { stderr, exitCode } = await run(src);

    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("INSTALL IS INCOMPLETE");
    expect(stderr).toContain("Empty in the source:");
    expect(stderr).toContain("lib/slugify.md (empty)");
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
    expect(without.stderr).toContain("no opencode.json I can");
    for (const line of REGISTRATION) expect(without.stderr).toContain(line);

    const cwd = await tmp("registered");
    await writeFile(
      join(cwd, "opencode.json"),
      JSON.stringify({ plugin: ["github:cheezy/stride-opencode-lite"] }),
    );
    const withCfg = await run(src, { cwd });
    expect(withCfg.exitCode).toBe(0);
    expect(withCfg.stderr).not.toContain("no opencode.json I can");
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
    const edited = join(first.cwd, ".opencode/lib/slugify.md");
    await writeFile(edited, "clobbered\n");

    const refused = await run(src, { ps: true, cwd: first.cwd, home: first.home });
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain("refusing to overwrite");
    expect(await readFile(edited, "utf8")).toBe("clobbered\n");

    const forced = await run(src, { ps: true, args: ["-Force"], cwd: first.cwd, home: first.home });
    expect(forced.exitCode).toBe(0);
    expect(await sameBytes(join(src, "lib/slugify.md"), edited)).toBe(true);
  }, PWSH_TIMEOUT_MS);

  it("fails verification on an empty source file, with the same attribution", async () => {
    const src = await stagedSource();
    await writeFile(join(src, "lib/slugify.md"), "");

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
