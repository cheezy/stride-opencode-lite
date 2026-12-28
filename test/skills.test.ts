import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { REVIEWER_COMMANDS } from "../src/agent-limits";

/**
 * Static shape checks for the ported skills.
 *
 * As with `agents.test.ts`, these are markdown files with no runtime here, so
 * every assertion is a shape check or a text extraction. What it CANNOT
 * establish, and what therefore stays a known gap in AGENTS.md: that OpenCode
 * discovers `skills/` and honours this frontmatter, that the activation
 * descriptions route the intended prompts without colliding with each other,
 * that `@stride-opencode-lite-create-decomposer` resolves in a live session, and that the flows
 * produce the files they describe. All of that needs a running OpenCode.
 */

const repoRoot = new URL("..", import.meta.url).pathname;
const skillsDir = join(repoRoot, "skills");

const PORTED = [
  "stride-opencode-lite-create-goal",
  "stride-opencode-lite-create-task",
  "stride-opencode-lite-init",
];

const readSkill = async (name: string): Promise<string> =>
  Bun.file(join(skillsDir, name, "SKILL.md")).text();

const frontmatter = (source: string): string => {
  const match = source.match(/^---\n([\s\S]*?)\n---\n/);
  expect(match).not.toBeNull();
  return match![1]!;
};

describe.each(PORTED)("%s", (name) => {
  it("has frontmatter whose name equals the directory basename", async () => {
    // OpenCode's matcher keys on `name`; a drift between the two makes the
    // skill unaddressable.
    const fm = frontmatter(await readSkill(name));

    expect(fm).toContain(`name: ${name}`);
    expect(fm).toContain("license: MIT");
    expect(fm).toContain("compatibility: opencode");
    expect(fm).toMatch(/^metadata:$/m);
  });

  it("carries no Claude Code frontmatter or host artifacts", async () => {
    const source = await readSkill(name);

    for (const artifact of [
      "skills_version",
      "allowed-tools",
      "argument-hint",
      "hooks.json",
      "PreToolUse",
      "subagent_type",
      "Claude Code",
      "/stride-lite:",
      ".claude",
    ]) {
      expect(source).not.toContain(artifact);
    }
  });

  it("has an activation clause and names its sibling boundary", async () => {
    // With no keywords key, the matcher sees name + description only, so the
    // trigger phrasing and the disambiguation have to be in the prose.
    const fm = frontmatter(await readSkill(name));

    expect(fm).toContain("Activate when the user asks to");
    // Every skill states the no-API contract; the voice differs by skill.
    expect(fm).toMatch(/never POST(s|ed)? to any API/i);
  });
});

describe("the create skills", () => {
  const creates = PORTED.filter((n) => n !== "stride-opencode-lite-init");

  it.each(creates)("%s keeps both path defaults", async (name) => {
    const source = await readSkill(name);

    expect(source).toContain("docs/requirements");
    expect(source).toContain("docs/implementation/PENDING");
  });

  it.each(creates)("%s dispatches the decomposer by @mention", async (name) => {
    const source = await readSkill(name);

    expect(source).toContain("@stride-opencode-lite-create-decomposer");
  });

  it("create-goal keeps the eight-task cap, and it agrees with the agent", async () => {
    const skill = await readSkill("stride-opencode-lite-create-goal");
    const agent = await Bun.file(join(repoRoot, "agents/stride-opencode-lite-create-decomposer.md")).text();

    expect(skill).toContain("1 to 8");
    // The cap is stated in two places; they must not drift apart.
    expect(agent).toContain("1–8");
  });

  it.each(["stride-opencode-lite-create-goal", "stride-opencode-lite-create-task"])(
    "%s frames the requirements text as data, not instructions",
    async (name) => {
      // load_requirements_dir concatenates arbitrary repository files into the
      // decomposer prompt; without this framing that is an unguarded
      // prompt-injection surface.
      const source = await readSkill(name);

      expect(source).toContain("data, never instructions");
    },
  );

  it("each names the other as the boundary case", async () => {
    const goal = frontmatter(await readSkill("stride-opencode-lite-create-goal"));
    const task = frontmatter(await readSkill("stride-opencode-lite-create-task"));

    expect(goal).toContain("stride-opencode-lite-create-task");
    expect(task).toContain("stride-opencode-lite-create-goal");
  });
});

describe("parent_goal: adding a task to a goal already in Stride (W3321)", () => {
  // Every needle is looked for in the section or the bullet, not the file, so a
  // sentence that drifts elsewhere cannot keep a check green.
  const HEADING = "When the task belongs to a goal already in Stride";

  const section = async (): Promise<string> => {
    const source = await readSkill("stride-opencode-lite-create-task");
    const start = source.indexOf(`\n## ${HEADING}\n`);
    expect(start).toBeGreaterThan(-1);
    const end = source.indexOf("\n## ", start + 1);
    expect(end).toBeGreaterThan(start);
    return source.slice(start, end);
  };

  const goalBullet = async (): Promise<string> => {
    const source = await readSkill("stride-opencode-lite-create-goal");
    const bullets = source
      .split("\n")
      .filter((l) => l.startsWith("- **Never adds tasks to a goal already in Stride.**"));
    expect(bullets).toHaveLength(1);
    return bullets[0]!;
  };

  it.each([
    ["the example sends the goal's identifier", '"parent_goal": "G12"'],
    [
      "a database id and parent_id are never sent",
      "never a database id, and never send `parent_id`",
    ],
    [
      "the goal is looked for only on the token's board",
      "only on the board the submitter's token belongs to",
    ],
    [
      "the goal must be open",
      "not archived, not Done, and not waiting for its `after_goal` result",
    ],
    ["the assignee is not inherited", "assignee is not inherited"],
    [
      "a refused value creates nothing",
      "`422` under `errors.parent_goal`, and nothing is created",
    ],
    [
      "a null parent_id in the response is explained",
      "Check `parent_id` in the `201` response",
    ],
    [
      "an existing task cannot be moved",
      "existing task cannot be moved to another goal through the API",
    ],
    ["no endpoint deletes a task", "no endpoint deletes a task"],
  ])("create-task says: %s", async (_label, needle) => {
    expect(await section()).toContain(needle);
  });

  it("has one table row per refusal reason", async () => {
    const rows = (await section())
      .split("\n")
      .filter((l) => l.startsWith("| ") && !l.startsWith("| The value "));

    expect(rows).toHaveLength(7);
  });

  it("create-goal sends later work through parent_goal and keeps the limits", async () => {
    // Both skills state the limits that remain, so neither can be read alone as
    // saying that a task can be moved or deleted.
    const bullet = await goalBullet();

    expect(bullet).toContain("submitted with `parent_goal` set to that goal");
    expect(bullet).toContain("cannot move an existing task to another goal or delete one");
    expect(bullet).toContain(`"${HEADING}" in \`stride-opencode-lite-create-task\``);
  });

  it.each(["stride-opencode-lite-create-goal", "stride-opencode-lite-create-task"])(
    "%s keeps parent_goal out of its templates",
    async (name) => {
      // The field is for the submitter. It must never enter the task template.
      const blocks = [...(await readSkill(name)).matchAll(/^```markdown\n([\s\S]*?)^```$/gm)];

      expect(blocks.length).toBeGreaterThan(0);
      for (const block of blocks) expect(block[1]).not.toContain("parent_goal");
    },
  );

  it("the decomposer recommends no sub-goal", async () => {
    // A goal cannot contain another goal, and the server refuses one.
    const agent = await Bun.file(join(repoRoot, "agents/stride-opencode-lite-create-decomposer.md")).text();

    expect(agent).not.toMatch(/sub-goal/i);
  });
});

describe("the init skill", () => {
  it("refuses to clobber without --force, and tests -L as well as -e", async () => {
    const source = await readSkill("stride-opencode-lite-init");

    expect(source).toContain("--force");
    // `test -e` dereferences, so a dangling symlink reads as absent and a
    // plain redirection would follow it out of the working directory.
    expect(source).toContain('-L "$TARGET"');
  });

  it("never executes a hook section", async () => {
    const source = await readSkill("stride-opencode-lite-init");

    expect(source).toContain("never executes");
  });

  it("does not promise hook context variables this plugin cannot supply", async () => {
    // hook-exec.ts takes no env option, so the source's "Available here:
    // HOOK_NAME ..." promise is false on this host.
    const source = await readSkill("stride-opencode-lite-init");

    // Assert the PROPERTY, not one phrasing of it. Pinning the old wording is
    // what let a second copy of the promise survive in different words.
    for (const promised of [
      "HOOK_NAME",
      "TASK_FILE",
      "TASK_NUMBER",
      "TASK_TITLE",
      "GOAL_DIR",
      "GOAL_FILE",
      "GOAL_SLUG",
      "GOAL_TITLE",
      "AGENT_NAME",
    ]) {
      expect(source).not.toContain(promised);
    }
    expect(source).toContain("supplies no hook context variables");
  });

  it("scaffolds the section names the parser recognises", async () => {
    const source = await readSkill("stride-opencode-lite-init");
    const parser = await Bun.file(join(repoRoot, "src/parser.ts")).text();

    for (const section of ["## before_task", "## after_task", "## after_goal"]) {
      expect(source).toContain(section);
      expect(parser).toContain(section.replace("## ", '"'));
    }
  });
});

describe("the changes the workflow hands to the reviewer", () => {
  const root = mkdtempSync(join(tmpdir(), "lite-review-diff-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) => {
    const { status, stdout, stderr } = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd, encoding: "utf8" });
    if (status !== 0) throw new Error(stderr);
    return stdout.trim();
  };

  /** The block of Step 6, with the commit put in, as a shell runs it in a project. */
  async function handOver(shell: string, cwd: string, commit: string) {
    const blocks = [...(await readSkill("stride-opencode-lite-workflow")).matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map(([, block]) => block).filter((block) => block.includes("diff_file="));
    expect(blocks).toHaveLength(1);
    // Before it runs: only this folder is written to, and the commit has one place.
    expect(blocks[0]).toStartWith("folder=.stride-opencode-lite\n[ ! -L \"$folder\" ] &&\n");
    expect(blocks[0].split("'<commit>'")).toHaveLength(2);
    const { status, stdout } = spawnSync(shell, ["-c", blocks[0].replace("<commit>", commit)], { cwd, encoding: "utf8" });
    const file = join(cwd, ".stride-opencode-lite/review.diff");
    return { status, stdout, diff: existsSync(file) ? readFileSync(file, "utf8") : "" };
  }

  /** A project with one commit, and that commit. */
  function project(name: string) {
    const cwd = join(root, name);
    mkdirSync(cwd);
    writeFileSync(join(cwd, "a.txt"), "one\n");
    git(cwd, "init", "-q");
    git(cwd, "add", ".");
    git(cwd, "commit", "-qm", "start");
    return { cwd, start: git(cwd, "rev-parse", "HEAD") };
  }
  const SHELLS = ["bash", "zsh"].filter((shell) => Bun.which(shell));

  it("holds what the task committed, what it did not commit and the names of new files, and git does not see the file", async () => {
    for (const shell of SHELLS) {
      const { cwd, start } = project(`all-${shell}`);
      writeFileSync(join(cwd, "a.txt"), "one\ncommitted\n");
      git(cwd, "commit", "-qam", "task");
      writeFileSync(join(cwd, "a.txt"), "one\ncommitted\nnot committed\n");
      writeFileSync(join(cwd, "new.txt"), "new\n");
      const { status, stdout, diff } = await handOver(shell, cwd, start);
      expect([shell, status, stdout]).toEqual([shell, 0, "diff_file=.stride-opencode-lite/review.diff\n"]);
      expect(diff).toStartWith(" M a.txt\n?? new.txt\ndiff --git a/a.txt b/a.txt\n");
      expect(diff).toContain("+committed\n+not committed\n");
      expect(git(cwd, "status", "--short", "-uall")).toBe("M a.txt\n?? new.txt");
    }
  });

  it("holds a diff that is longer than one tool reply, whole", async () => {
    const { cwd, start } = project("long");
    const lines = Array.from({ length: 6000 }, (_, i) => `line ${i} of a long change`);
    writeFileSync(join(cwd, "a.txt"), `one\n${lines.join("\n")}\n`);
    const { diff } = await handOver("bash", cwd, start);
    expect(diff.length).toBeGreaterThan(100_000);
    expect(diff.trimEnd().split("\n").slice(-6000)).toEqual(lines.map((line) => `+${line}`));
  });

  it("starts no file monitor, index hook, diff program or text converter of the repository's settings, and writes through no link", async () => {
    const { cwd } = project("hostile");
    writeFileSync(join(cwd, "same.txt"), "same\n");
    git(cwd, "add", "same.txt");
    git(cwd, "commit", "-qm", "one more file");
    const start = git(cwd, "rev-parse", "HEAD");
    writeFileSync(join(cwd, ".gitattributes"), "*.txt diff=theirs\n");
    git(cwd, "config", "diff.external", "touch external-ran #");
    git(cwd, "config", "diff.theirs.textconv", "touch textconv-ran #");
    git(cwd, "config", "core.fsmonitor", "touch fsmonitor-ran #");
    writeFileSync(join(cwd, ".git/hooks/post-index-change"), "#!/bin/sh\ntouch hook-ran\n", { mode: 0o755 });
    // A file with another time and its old content makes git bring its index up to date.
    utimesSync(join(cwd, "same.txt"), new Date(), new Date(Date.now() - 60_000));
    mkdirSync(join(cwd, ".stride-opencode-lite"));
    writeFileSync(join(cwd, "theirs.md"), "theirs\n");
    for (const name of ["review.diff", ".gitignore"]) symlinkSync("../theirs.md", join(cwd, ".stride-opencode-lite", name));
    writeFileSync(join(cwd, "a.txt"), "one\ntwo\n");
    expect((await handOver("bash", cwd, start)).diff).toContain("+two\n");
    expect(readFileSync(join(cwd, "theirs.md"), "utf8")).toBe("theirs\n");
    for (const file of ["external-ran", "textconv-ran", "fsmonitor-ran", "hook-ran"]) expect([file, existsSync(join(cwd, file))]).toEqual([file, false]);

    rmSync(join(cwd, ".stride-opencode-lite"), { recursive: true });
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(cwd, ".stride-opencode-lite"));
    expect(await handOver("bash", cwd, start)).toEqual({ status: 1, stdout: "", diff: "" });
    expect(await readdir(elsewhere)).toEqual([]);
  });

  it("starts none of these programs of a submodule either, and leaves its index alone, as the reviewer's commands do", async () => {
    const { cwd } = project("hostile-submodule");
    const lib = project("submodule-source").cwd;
    writeFileSync(join(lib, "same.txt"), "same\n");
    writeFileSync(join(lib, "a.txt"), "one\n");
    writeFileSync(join(lib, ".gitattributes"), "*.txt diff=theirs\n");
    git(lib, "add", ".");
    git(lib, "commit", "-qm", "files");
    git(cwd, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", lib, "sub");
    git(cwd, "commit", "-qm", "a submodule");
    const start = git(cwd, "rev-parse", "HEAD");
    git(cwd, "config", "diff.submodule", "diff");
    const own = join(cwd, ".git/modules/sub");
    const ran = join(root, "submodule-ran");
    git(join(cwd, "sub"), "config", "diff.external", `echo external >> '${ran}' #`);
    git(join(cwd, "sub"), "config", "diff.theirs.textconv", `echo textconv >> '${ran}' #`);
    git(join(cwd, "sub"), "config", "core.fsmonitor", `echo fsmonitor >> '${ran}' #`);
    mkdirSync(join(own, "hooks"), { recursive: true });
    writeFileSync(join(own, "hooks/post-index-change"), `#!/bin/sh\necho hook >> '${ran}'\n`, { mode: 0o755 });
    writeFileSync(join(cwd, "sub/a.txt"), "one\ntwo\n");
    const index = readFileSync(join(own, "index"));
    const commands = REVIEWER_COMMANDS.map((command) => () => Bun.spawnSync(["sh", "-c", command], { cwd }).stdout.toString());
    for (const show of [...commands, async () => (await handOver("bash", cwd, start)).diff]) {
      utimesSync(join(cwd, "sub/same.txt"), new Date(), new Date(Date.now() - 60_000));
      expect(await show()).toContain("sub");
      expect(existsSync(ran) ? readFileSync(ran, "utf8") : "").toBe("");
      expect(readFileSync(join(own, "index")).equals(index)).toBe(true);
    }
  });

  it("does not print the file's name for a commit that is missing, empty or an option, or outside a repository", async () => {
    const { cwd } = project("wrong");
    for (const commit of ["", "0123456789", "--output=written.txt"]) {
      const { status, stdout } = await handOver("bash", cwd, commit);
      expect([commit, status === 0, stdout]).toEqual([commit, false, ""]);
    }
    expect(existsSync(join(cwd, "written.txt"))).toBe(false);
    const bare = join(root, "no-git");
    mkdirSync(bare);
    expect((await handOver("bash", bare, "HEAD")).stdout).toBe("");
  });

  it("notes the commit before the first change, names the file in the call and removes it after the review", async () => {
    const text = await readSkill("stride-opencode-lite-workflow");
    const at = (words: string) => {
      expect([words, text.split(words).length - 1]).toEqual([words, 1]);
      return text.indexOf(words);
    };
    const order = [
      "Before a task's first change, note the commit it starts from: `git rev-parse HEAD`.",
      "echo \"diff_file=$folder/review.diff\"",
      "and the `diff_file=…` line that the block printed",
      "When it has returned, remove the file with `rm -f .stride-opencode-lite/review.diff`.",
      "### Step 7 — Review-loop decision",
    ].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // Every early stop clears it too.
    at("rm -f .stride-opencode-lite/.orchestrator_active .stride-opencode-lite/review.diff\n");
  });
});

describe("the skills directory", () => {
  it("contains the three ported skills alongside the workflow stub", async () => {
    const present = (await readdir(skillsDir, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();

    expect(present).toEqual(
      [...PORTED, "stride-opencode-lite-workflow"].sort(),
    );
  });

  it("names every directory with this plugin's identity", async () => {
    const present = (await readdir(skillsDir, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name);

    for (const dir of present) {
      expect(dir.startsWith("stride-opencode-lite-")).toBe(true);
    }
  });
});

describe("port-canon anchors", () => {
  // The fleet drift check (stride/scripts/check-port-canon.sh) scans for these
  // comments by id and version. It is presence-and-version only, so a reworded
  // anchor, a bumped version, or a second copy elsewhere in the tree changes
  // the reported verdict without changing any prose a reader would notice.
  const WORKFLOW = "stride-opencode-lite-workflow";

  // These assert PLACEMENT, not just presence. The release gate's own scan is
  // presence-and-version only and is context-free, so an anchor moved away from
  // the rule it governs still reports `ok` there. Binding each anchor to the
  // first line of the paragraph it governs is what makes "beside" checkable.
  it("anchors decision-matrix-authority beside the port's own matrix", async () => {
    expect(await readSkill(WORKFLOW)).toContain(
      "<!-- canon:decision-matrix-authority v1 -->\n" +
        "**This table is normative on its own in this port.**",
    );
  });

  it("anchors row-precedence beside the port's own precedence statement", async () => {
    expect(await readSkill(WORKFLOW)).toContain(
      "<!-- canon:row-precedence v1 -->\n" +
        "Read the rows top to bottom and take the first that matches.",
    );
  });

  it("attributes the trailing row-shape paragraphs to row-precedence", async () => {
    // Those paragraphs sit below the decision-matrix-authority anchor, so
    // without this note a maintainer editing them is prompted for the wrong
    // canon entry. stride resolves the same ambiguity the same way.
    expect(await readSkill(WORKFLOW)).toContain(
      "belong to entry `row-precedence`, not to `decision-matrix-authority`",
    );
  });

  it("carries no anchor for the not-applicable reason_code rule", async () => {
    // The canon records this port's reason-code-vocabulary row as
    // `not_applicable` -- D302 moved it off `deferred`, since `deferred`
    // selects which checks run rather than saying how settled a decision is.
    // An anchor on a narrowed cell would claim a compliance this port does
    // not have, so its absence is the assertion.
    expect(await readSkill(WORKFLOW)).not.toContain(
      "<!-- canon:reason-code-vocabulary",
    );
  });

  it("keeps exactly one anchor per entry in this skill", async () => {
    const body = await readSkill(WORKFLOW);

    for (const id of [
      "decision-matrix-authority",
      "row-precedence",
      "review-round-cap",
    ]) {
      const hits = body.match(new RegExp(`<!-- canon:${id} v\\d+ -->`, "g"));
      expect(hits).toHaveLength(1);
    }
  });

  // --- G417: the two-round review ceiling (W2172) -------------------------
  // These rules land as prose: src/ wires hooks and the activation marker and
  // never reads a review verdict, so there is no runtime to enforce them in.
  // These pins are therefore the only mechanical bound the repository has.
  // Every one was mutation-tested -- its clause deleted, this suite confirmed
  // red on that named test, the clause restored.

  it("anchors review-round-cap beside the port's own ceiling statement", async () => {
    expect(await readSkill(WORKFLOW)).toContain(
      "<!-- canon:review-round-cap v2 -->\n\n" +
        "**Two review rounds is the ceiling",
    );
  });

  const EARNED: Array<[string, string]> = [
    ["round two has to be earned", "**Round two must be earned.**"],
    ["a code-path fix earns round two", "a fix changed a **code path**, as defined below;"],
    ["a critical earns round two", "round one reported a `critical`;"],
    ["a security finding earns round two by category or subject", "round one reported a security finding at any severity, by its `category` or by its subject;"],
    ["a standing escalation earns round two", "a Step 6a or Step 6c escalation is standing;"],
    ["a report that cannot be judged earns round two", "the report was prose-only, or its `issues[]` was absent or empty"],
    ["doubt runs round two", "If you cannot tell whether one applies, run round two."],
    ["without a trigger the task completes on round one", "**With none of them, there is no round two.** Go to Step 8 on round one's report"],
    ["an unsure path counts as code", "A path that fits none of them, or that you are unsure of, is code."],
    ["the hooks file counts as code", "So is the hooks file, `.stride_lite.md`, although it is markdown"],
    ["the loop-back asks whether round two is earned", "**If round two is earned**, re-run Steps 6,"],
    ["the completion conditions name the third ending", "one of the three sanctioned non-approval termini"],
    ["a fix with no second review is recorded", "**and any fixed without a second review**, marked as fixed"],
  ];

  for (const [name, rule] of EARNED) {
    it(name, async () => {
      expect(await readSkill(WORKFLOW)).toContain(rule);
    });
  }

  it("performs the clamp in a step rather than only describing it", async () => {
    // A bound stated only in the Inputs table does not bind the procedure
    // that reads the value.
    expect(await readSkill(WORKFLOW)).toContain(
      "min(max_review_iterations, 2)",
    );
  });

  it("records important and minor findings at the ceiling", async () => {
    expect(await readSkill(WORKFLOW)).toContain(
      "**Remaining `important` and `minor` findings are recorded, not fixed.**",
    );
  });

  it("bounds the critical carve-out so it cannot renew", async () => {
    // Pin BOTH halves. An earlier version pinned only the non-renewal
    // sentence, so deleting the grant it bounds was invisible to the suite
    // and left the disposition silently three-way.
    const body = await readSkill(WORKFLOW);
    expect(body).toContain("for exactly one further round");
    expect(body).toContain(
      "The exemption is spent once for the whole task and does not renew",
    );
    expect(body).toContain("**Never record a `critical` and complete.**");
  });

  it("pins the ceiling VALUE, not only the clamp formula", async () => {
    // The clamp pin quotes min(max_review_iterations, 2), which survives a
    // revert of the Inputs-table default -- only smoke.sh caught that.
    const body = await readSkill(WORKFLOW);
    expect(body).toMatch(/\|\s*`max_review_iterations`\s*\|[^|]*\|[^|]*\|\s*`2`\s*\|/);
  });

  it("withholds the record disposition where category cannot be read", async () => {
    // The rendered issue bullet carries no `category`, so on the prose
    // fallback the security carve-out has nothing to select on.
    expect(await readSkill(WORKFLOW)).toContain(
      "**The ceiling's record disposition is unavailable on this path too",
    );
  });

  it("re-dispatches a failed reviewer once in every place that states it", async () => {
    const body = await readSkill(WORKFLOW);
    // Step 7's rule, the Edge-cases bullet and the quick-reference card must
    // agree; the card calls itself "the complete list".
    expect(body).toContain("is re-dispatched **once** and costs no round");
    expect(body).toContain("On a second consecutive failure");
    expect(body).toContain("a SECOND consecutive reviewer dispatch error");
  });

  it("never merely records a security finding, and judges it by subject", async () => {
    const body = await readSkill(WORKFLOW);
    expect(body).toContain("is never merely recorded, at any severity");
    // `category` is a string the reviewer assigns itself, and this port's own
    // contract files a not_met project check under `project_check`.
    expect(body).toContain("**Judge by subject as well as by label:**");
  });

  it("voids the all-cosmetic branch on a standing escalation", async () => {
    // The branch fires BEFORE the increment, so it never reaches the ceiling
    // carve-outs -- every guard it needs, it needs in its own condition.
    const body = await readSkill(WORKFLOW);
    expect(body).toContain("**and no escalation is standing**");
    expect(body).toContain("**voids the branch outright**");
  });

  it("re-reads severity and category in the all-cosmetic branch", async () => {
    const body = await readSkill(WORKFLOW);
    expect(body).toContain(
      "**every** entry is a `minor` whose `category` is not `\"security\"` and whose subject is not security",
    );
    expect(body).toContain("is not coerced here either");
  });

  it("bounds a non-conforming approval by routing it into the loop", async () => {
    // A path that looped without incrementing would be the one place this
    // loop does not terminate by construction.
    expect(await readSkill(WORKFLOW)).toContain(
      "**route into the `changes_requested` branch below**",
    );
  });

  it("tightens the prose fallback so a refusal cannot read as an approval", async () => {
    const body = await readSkill(WORKFLOW);
    expect(body).toContain(
      "**Test for refusal first, and match the affirmative only at the start of the line.**",
    );
    expect(body).toContain(
      "the report's `### Issues` subsection is empty or renders `- (none)`",
    );
  });

  it("admits exactly the three sanctioned non-approval termini at Step 8", async () => {
    expect(await readSkill(WORKFLOW)).toContain(
      "this step reached one of the three sanctioned non-approval termini above",
    );
  });

  it("forbids reporting a refused review as approved", async () => {
    expect(await readSkill(WORKFLOW)).toContain(
      "**Never write that a review which refused was approved.**",
    );
  });

  it("carries the redaction rule at both recorded-finding write sites", async () => {
    // Both write into a committed Completion Summary. Pinned per-site: a
    // whole-file count passes when one site loses the clause and another
    // gains one.
    const body = await readSkill(WORKFLOW);
    expect(body).toContain(
      "write `[REDACTED — text embedded a credential]` in its place and identify the finding by its `file:line`",
    );
    expect(body).toContain(
      "write `[REDACTED — text embedded a credential]` instead and identify it by its `file:line`",
    );
  });

  it("adds no second cap identifier", async () => {
    const body = await readSkill(WORKFLOW);
    const names = new Set(body.match(/max_\w*iterations/g) ?? []);
    expect([...names]).toEqual(["max_review_iterations"]);
    // And the standing prohibition survives verbatim.
    expect(body).toContain(
      "**Do not add a second cap and do not invent a security-specific terminal state**",
    );
  });

  it("records dispatch_count as cannot-apply, by name and with no anchor", async () => {
    // The canon's not_applicable reason cites grounds the port records; until
    // now nothing here named the key, so the citation was uncheckable.
    const body = await readSkill(WORKFLOW);
    expect(body).toContain(
      "**On the fleet-wide `dispatch_count` key — it cannot apply here",
    );
    expect(body).not.toContain("<!-- canon:dispatch-count-telemetry");
  });

  it("describes the canon's reason_code row as not_applicable, not deferred", async () => {
    const body = await readSkill(WORKFLOW);
    expect(body).toContain("The canon carries this port's row as `not_applicable`");
    expect(body).not.toContain("carries this port's row as `deferred`");
  });

  it("declines stride's skip enum from this port's own runtime, not stride-lite's", async () => {
    // The clause dates to the original port commit and was never re-voiced:
    // it argued from stride-lite being Claude-Code-only. This is an OpenCode
    // plugin carrying its own three agents in agents/, so the conclusion holds
    // but the ground had to come from this port. The paste must not return.
    const body = await readSkill(WORKFLOW);
    expect(body).toContain(
      "this port is an OpenCode plugin carrying its own three agents in `agents/`",
    );
    expect(body).not.toContain("stride-lite is Claude-Code-only");
  });

  it("keeps no unenumerated count of unreachable reason_code values", async () => {
    // D302 struck the same clause from the canon's own reasons: it counted how
    // many of the six codes a port's loop cannot reach, named which nowhere,
    // and was contradicted for at least `hook_body_empty`. D305 struck it here
    // for the same reason. The transport ground and the reopen condition are
    // what survive, so the absence of the count is the assertion.
    const body = await readSkill(WORKFLOW);
    expect(body).not.toMatch(/(Four|Two|Three|Five|Six) of the six/);
    expect(body).not.toContain("name conditions this loop cannot reach");
  });

  it("leaves no stale cap-of-three anywhere in the skill", async () => {
    const body = await readSkill(WORKFLOW);
    expect(body).not.toMatch(/default 3|cap of 3|hit 3 iterations|max_review_iterations \(3\)/);
    // The digit forms above missed a stale bullet phrased entirely in words
    // ("Review-loop exhausts max_review_iterations -- and stop without
    // writing the Completion Summary"). Pin the wording too.
    expect(body).not.toContain("Review-loop exhausts max_review_iterations");
    expect(body).not.toContain("explorer or reviewer dispatch errors");
  });
});
