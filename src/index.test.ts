import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AGENT_SECTIONS,
  COMPLETION_HEADING,
  CONFIG_FILENAME,
  GOAL_FILENAME,
  MAX_REPORT_LENGTH,
  START_TOOLS,
  StrideOpenCodeLitePlugin,
  extractFilePath,
  extractToolArgs,
  extractToolName,
  reportFor,
  routeAfter,
  routeBefore,
} from "./index";
import { DECOMPOSER, EXPLORER, REVIEWER } from "./agent-limits";
import { executeHookCommands } from "./hook-exec";
import { MARKER_DIR, MARKER_FILE, OVERRIDE_ENV } from "./gate";

const scratchDirs: string[] = [];

afterAll(async () => {
  await Promise.all(scratchDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const scratchDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "stride-lite-plugin-"));
  scratchDirs.push(dir);
  return dir;
};

/** What OpenCode 1 hands the plugin before it starts an agent. */
const startEvent = (agent: string) => ({
  input: { tool: "task", sessionID: "s1", callID: "c1" },
  output: { args: { subagent_type: agent, description: "Work", prompt: "Read the task" } },
});

/** The call that starts an agent, as each version names it. */
const STARTS = [
  ["task", "subagent_type"],
  ["subagent", "agent"],
] as const;

/** A patch that adds, removes or keeps lines of one file. */
const patchOf = (header: string, ...lines: string[]) => ["*** Begin Patch", header, "@@", ...lines, "*** End Patch"].join("\n");
const completes = (tool: string, patchText: unknown) => routeAfter({ tool, args: { patchText } }, {})?.hook === "after_goal";

/** A post-execution payload for a file mutation. */
const writeEvent = (tool: string, filePath: string, content: string) => ({
  input: { tool, sessionID: "s1", callID: "c1", args: { filePath, content } },
  output: { title: filePath, output: "ok", metadata: {} },
});

const loadPlugin = async (directory: string) =>
  (await StrideOpenCodeLitePlugin({ directory } as never)) as unknown as {
    "tool.execute.before": (i: unknown, o?: unknown) => Promise<void>;
    "tool.execute.after": (i: unknown, o?: unknown) => Promise<void>;
  };

const writeConfig = async (dir: string, section: string, block: string) => {
  await Bun.write(join(dir, CONFIG_FILENAME), `## ${section}\n\n\`\`\`bash\n${block}\n\`\`\`\n`);
};

/**
 * Arm the activation-marker gate for a scratch project.
 *
 * The gate fails open, so without this a hook section simply does not run —
 * which is the behaviour the two gate tests below assert deliberately.
 */
const armMarker = async (dir: string) => {
  await Bun.write(
    join(dir, MARKER_DIR, MARKER_FILE),
    JSON.stringify({ session_id: "test", started_at: new Date().toISOString(), pid: 1 }),
  );
};

describe("payload extraction", () => {
  it("reads the tool name from the top level", () => {
    expect(extractToolName({ tool: "skill" })).toBe("skill");
  });

  it("reads the tool name from the observed runtime nesting", () => {
    // The declared type puts `tool` at the top level; the real payload nests it.
    // Probing only the declared position would make every handler inert.
    expect(extractToolName({ input: { tool: "write" } })).toBe("write");
  });

  it("returns undefined for a payload with no tool name", () => {
    expect(extractToolName({})).toBeUndefined();
    expect(extractToolName(null)).toBeUndefined();
    expect(extractToolName("nonsense")).toBeUndefined();
  });

  it("reads args from output.args, input.args and input.input in order", () => {
    expect(extractToolArgs({}, { args: { a: 1 } })).toEqual({ a: 1 });
    expect(extractToolArgs({ args: { b: 2 } })).toEqual({ b: 2 });
    expect(extractToolArgs({ input: { c: 3 } })).toEqual({ c: 3 });
  });

  it("prefers output.args over the input probes", () => {
    expect(extractToolArgs({ args: { from: "input" } }, { args: { from: "output" } })).toEqual({
      from: "output",
    });
  });

  it("reads a file path under any of its documented spellings", () => {
    expect(extractFilePath({ filePath: "a" })).toBe("a");
    expect(extractFilePath({ file_path: "b" })).toBe("b");
    expect(extractFilePath({ path: "c" })).toBe("c");
    expect(extractFilePath({ file: "d" })).toBe("d");
    expect(extractFilePath(undefined)).toBeUndefined();
  });
});

describe("routeBefore", () => {
  it("a task call with subagent_type of each Lite agent names its section, and a subagent call with agent does the same", () => {
    for (const [tool, argument] of STARTS) {
      expect(routeBefore({ tool }, { args: { [argument]: EXPLORER } })).toEqual({ hook: "before_task", source: `${tool}:${EXPLORER}` });
      expect(routeBefore({ tool }, { args: { [argument]: REVIEWER } })).toEqual({ hook: "after_task", source: `${tool}:${REVIEWER}` });
      expect(routeBefore({ tool }, { args: { [argument]: DECOMPOSER } })).toBeNull();
    }
  });

  it("knows the two agents and the two tools, and no other", () => {
    expect([...AGENT_SECTIONS]).toEqual([
      ["stride-opencode-lite-task-explorer", "before_task"],
      ["stride-opencode-lite-task-reviewer", "after_task"],
    ]);
    expect([...START_TOOLS]).toEqual(STARTS.map((pair) => [...pair]));
  });

  it("a call for the full plugin's task-explorer, for a name in other letter case, for an empty name and with no name at all names no section", () => {
    const names = ["stride-opencode-task-explorer", "task-explorer", "stride:task-explorer", EXPLORER.toUpperCase(), "", ` ${EXPLORER}`, `${EXPLORER}\n`, `${EXPLORER}-2`, `not-${EXPLORER}`, `stride:${EXPLORER}`, [EXPLORER], { name: EXPLORER }, null, undefined, 7];
    for (const [tool, argument] of STARTS) {
      for (const name of names) expect(routeBefore({ tool }, { args: { [argument]: name } })).toBeNull();
      for (const args of [{}, undefined, null, EXPLORER, [EXPLORER]]) expect(routeBefore({ tool }, { args })).toBeNull();
    }
  });

  it("a call that names the agent in the other version's argument, in its prompt or in its description names no section", () => {
    expect(routeBefore({ tool: "task" }, { args: { agent: EXPLORER } })).toBeNull();
    expect(routeBefore({ tool: "subagent" }, { args: { subagent_type: EXPLORER } })).toBeNull();
    for (const [tool, argument] of STARTS) {
      expect(routeBefore({ tool }, { args: { [argument]: "general", prompt: EXPLORER, description: REVIEWER } })).toBeNull();
    }
  });

  it("a call that goes on with a session the agent already had names its section too", () => {
    expect(routeBefore({ tool: "task" }, { args: { subagent_type: REVIEWER, task_id: "ses_1" } })?.hook).toBe("after_task");
    expect(routeBefore({ tool: "subagent" }, { args: { agent: REVIEWER, sessionID: "ses_1" } })?.hook).toBe("after_task");
  });

  it("a skill call names no section any more", () => {
    for (const tool of ["skill", "activate_skill", "loadSkill", "load_skill"]) {
      for (const argument of ["name", "id", "skill", "subagent_type", "agent"]) {
        for (const agent of [EXPLORER, REVIEWER]) expect(routeBefore({ tool }, { args: { [argument]: agent } })).toBeNull();
      }
    }
  });

  it("another tool that carries an agent's name names no section", () => {
    for (const tool of ["bash", "shell", "edit", "write", "read", "grep", "Task", "tasks", ""]) {
      expect(routeBefore({ tool }, { args: { subagent_type: EXPLORER, agent: EXPLORER } })).toBeNull();
    }
  });

  it("routes on the top-level tool shape as well as the nested one", () => {
    const { output } = startEvent(EXPLORER);
    for (const input of [{ tool: "task" }, { input: { tool: "task" } }]) expect(routeBefore(input, output)?.hook).toBe("before_task");
  });

  it("routes a nested-shape goal write end to end", () => {
    expect(
      // The observed nesting puts the argument fields directly under `input`,
      // not under `input.args`.
      routeAfter({
        input: { tool: "write", filePath: `/p/${GOAL_FILENAME}`, content: COMPLETION_HEADING },
      }),
    ).toMatchObject({ hook: "after_goal" });
  });
});

describe("near misses — these must route to nothing", () => {
  it("1. a goal.md write WITHOUT the completion heading", () => {
    const e = writeEvent("write", "/p/goals/g1/goal.md", "# Goal\n\nSome prose.\n");
    expect(routeAfter(e.input, e.output)).toBeNull();
  });

  it("2. the completion heading written to a TASK file, not goal.md", () => {
    // Step 8 writes this identical heading into task files first, so this is
    // the sharpest near miss of the set.
    const e = writeEvent("write", "/p/goals/g1/task1.md", `${COMPLETION_HEADING}\n\ndone\n`);
    expect(routeAfter(e.input, e.output)).toBeNull();
  });

  it("3. a READ of goal.md rather than a write", () => {
    const e = writeEvent("read", "/p/goals/g1/goal.md", `${COMPLETION_HEADING}\n`);
    expect(routeAfter(e.input, e.output)).toBeNull();
  });

  it("4. a bash-tool append to goal.md rather than edit/write", () => {
    const e = {
      input: { tool: "bash", args: { command: `echo '${COMPLETION_HEADING}' >> goal.md` } },
      output: { title: "bash", output: "", metadata: {} },
    };
    expect(routeAfter(e.input, e.output)).toBeNull();
  });

  it("5. a basename that is not exactly goal.md", () => {
    for (const path of ["/p/subgoal.md", "/p/goal.md.bak", "/p/my-goal.md", "/p/GOAL.md"]) {
      const e = writeEvent("write", path, `${COMPLETION_HEADING}\n`);
      expect(routeAfter(e.input, e.output)).toBeNull();
    }
  });

  it("6. an agent's start arriving on the AFTER phase", () => {
    // tool.execute.after cannot stop a call, so it must never name a blocking section.
    for (const agent of [EXPLORER, REVIEWER]) {
      const e = startEvent(agent);
      expect(routeAfter(e.input, e.output)).toBeNull();
      expect(routeAfter({ ...e.input, args: e.output.args }, {})).toBeNull();
    }
  });

  it("7. a goal.md edit arriving on the BEFORE phase", () => {
    const e = writeEvent("edit", "/p/goals/g1/goal.md", `${COMPLETION_HEADING}\n`);
    expect(routeBefore(e.input, e.output)).toBeNull();
  });

  it("8. the heading appearing ONLY in the tool's application output", () => {
    // The after phase's output is {title, output, metadata} — application
    // output. A heading a fetched document or a rendered diff merely contains
    // must not decide that a goal completed.
    const e = {
      input: { tool: "write", args: { filePath: `/p/${GOAL_FILENAME}`, content: "# Goal\n" } },
      output: { title: "w", output: `wrote ${COMPLETION_HEADING}`, metadata: {} },
    };
    expect(routeAfter(e.input, e.output)).toBeNull();
  });

  it("9. a non-edit/write tool writing goal.md WITH the heading", () => {
    // Pins GOAL_WRITE_TOOLS specifically: basename and heading both match, so
    // only the tool check can reject this. Near miss 4 cannot pin it, because
    // its bash payload carries no file path and dies at the basename check.
    for (const tool of ["bash", "read", "grep", "skill", "todowrite"]) {
      expect(
        routeAfter(
          { tool, args: { filePath: `/p/${GOAL_FILENAME}`, content: COMPLETION_HEADING } },
          {},
        ),
      ).toBeNull();
    }
  });
});

describe("routeAfter", () => {
  it("routes an edit and a write of goal.md carrying the heading", () => {
    for (const tool of ["edit", "write"]) {
      const e = writeEvent(tool, "/p/goals/g1/goal.md", `# Goal\n\n${COMPLETION_HEADING}\n\nDone.\n`);
      expect(routeAfter(e.input, e.output)).toMatchObject({ hook: "after_goal" });
    }
  });

  it("treats an unserializable payload as no match rather than guessing", () => {
    // A circular payload cannot be searched for the heading. Routing must
    // decline it rather than assume either answer.
    const circularArgs: Record<string, unknown> = { filePath: `/p/${GOAL_FILENAME}` };
    circularArgs.self = circularArgs;

    expect(routeAfter({ tool: "write", args: circularArgs }, {})).toBeNull();
  });

  it("matches the heading in any ARGUMENT field, without naming one", () => {
    // Field-agnostic on purpose: the SDK documents no field names for
    // edit/write, so pinning one would give silent false negatives.
    for (const args of [
      { filePath: `/p/${GOAL_FILENAME}`, content: COMPLETION_HEADING },
      { filePath: `/p/${GOAL_FILENAME}`, newString: COMPLETION_HEADING },
      { filePath: `/p/${GOAL_FILENAME}`, new_string: COMPLETION_HEADING },
    ]) {
      expect(routeAfter({ tool: "write", args }, {})).toMatchObject({ hook: "after_goal" });
    }
  });

  it("a goal.md in the PENDING folder, in the finished folder or anywhere else is the same file to it", () => {
    for (const folder of ["docs/implementation/PENDING/g1/", "docs/implementation/IMPLEMENTED/g1/", "docs/implementation/g1/", "/p/other place/", ""]) {
      const e = writeEvent("write", `${folder}goal.md`, COMPLETION_HEADING);
      expect(routeAfter(e.input, e.output)?.hook).toBe("after_goal");
      for (const tool of ["apply_patch", "patch"]) expect(completes(tool, patchOf(`*** Update File: ${folder}goal.md`, `+${COMPLETION_HEADING}`))).toBe(true);
    }
  });

  it("a second write of a goal.md that already has the heading is handled as the README says, and the test names that rule", () => {
    // The rule: a whole write of the file runs the section again, and an edit does so only when it adds the heading.
    const written = writeEvent("write", "/p/goal.md", `# Goal\n\n${COMPLETION_HEADING}\n\nDone.\n`);
    for (let i = 0; i < 2; i++) expect(routeAfter(written.input, written.output)?.hook).toBe("after_goal");
    const edit = (args: object) => routeAfter({ tool: "edit", args: { filePath: "/p/goal.md", ...args } }, {});
    expect(edit({ oldString: "Done.", newString: "All done." })).toBeNull();
    expect(edit({ oldString: `${COMPLETION_HEADING}\n\nDone.`, newString: `${COMPLETION_HEADING}\n\nAll done.` })).toBeNull();
    expect(edit({ old_string: `${COMPLETION_HEADING}\n`, new_string: `${COMPLETION_HEADING}\n\nMore.` })).toBeNull();
    expect(edit({ oldString: COMPLETION_HEADING, newString: "" })).toBeNull();
    expect(edit({ oldString: "Tasks", newString: `Tasks\n\n${COMPLETION_HEADING}` })?.hook).toBe("after_goal");
  });
});

describe("routeAfter with a patch", () => {
  it("a patch that adds the heading to goal.md names after_goal, for apply_patch and for patch", () => {
    for (const tool of ["apply_patch", "patch"]) {
      for (const header of ["*** Update File: docs/g1/goal.md", "*** Add File: goal.md", "  *** Update File:   docs/g1/goal.md  ", "*** Update File: docs/g1/goal.md\r"]) {
        expect(completes(tool, patchOf(header, " # Goal", `+${COMPLETION_HEADING}`, "+Done."))).toBe(true);
      }
      expect(routeAfter({ tool, args: { patchText: patchOf("*** Add File: goal.md", `+${COMPLETION_HEADING}`) } }, {})).toEqual({ hook: "after_goal", source: `${tool}:goal.md` });
    }
  });

  it("a patch that adds the heading to another file, removes it from goal.md, moves goal.md or touches several files is judged by the lines added to goal.md", () => {
    const heading = `+${COMPLETION_HEADING}`;
    const cases: [string, boolean][] = [
      [patchOf("*** Update File: task1.md", heading), false],
      [patchOf("*** Update File: subgoal.md", heading), false],
      [patchOf("*** Update File: GOAL.md", heading), false],
      [patchOf("*** Update File: goal.md", `-${COMPLETION_HEADING}`), false],
      [patchOf("*** Update File: goal.md", ` ${COMPLETION_HEADING}`, "+More."), false],
      [patchOf("*** Update File: goal.md", `-${COMPLETION_HEADING}`, heading, "+More."), false],
      [patchOf("*** Delete File: goal.md"), false],
      [patchOf("*** Update File: goal.md\n*** Move to: done/goal.md", " # Goal"), false],
      [patchOf("*** Update File: goal.md\n*** Move to: done/goal.md", heading), true],
      [patchOf("*** Update File: draft.md\n*** Move to: goal.md", heading), true],
      [patchOf("*** Update File: goal.md\n*** Move to: old.md", heading), false],
      [patchOf("*** Update File: goal.md", "+More.", "*** Update File: task1.md", heading), false],
      [patchOf("*** Update File: task1.md", heading, "*** Update File: goal.md", "+More."), false],
      [patchOf("*** Update File: task1.md", heading, "*** Update File: goal.md", heading), true],
      [patchOf("*** Update File: goal.md", heading, "*** Update File: task1.md", "+More."), true],
      [patchOf("*** Update File: a/goal.md", `-${COMPLETION_HEADING}`, "*** Update File: b/goal.md", heading), true],
    ];
    for (const tool of ["apply_patch", "patch"]) {
      for (const [patchText, expected] of cases) expect([patchText, completes(tool, patchText)]).toEqual([patchText, expected]);
    }
  });

  it("a patch tool with no patch, a patch in another argument and another tool with a patch name no section", () => {
    const patch = patchOf("*** Update File: goal.md", `+${COMPLETION_HEADING}`);
    for (const patchText of [undefined, null, "", 7, [patch], COMPLETION_HEADING]) expect(completes("patch", patchText)).toBe(false);
    expect(routeAfter({ tool: "patch", args: { filePath: "goal.md", content: COMPLETION_HEADING } }, {})).toBeNull();
    expect(routeAfter({ tool: "apply_patch", args: { patch } }, {})).toBeNull();
    for (const tool of ["bash", "read", "Patch", "multiedit"]) expect(completes(tool, patch)).toBe(false);
  });
});

describe("what a reply gets", () => {
  const failed = (over: object = {}) =>
    reportFor({ hook: "after_goal", status: "failed", failed_command: "make done", command_index: 0, exit_code: 3, stdout: "out", stderr: "err", commands_completed: [], commands_remaining: [], ...over } as never);

  it("the text added to a reply keeps the tool's own reply and stays within a fixed length", async () => {
    const long = "x".repeat(50_000);
    for (const over of [{ stdout: long }, { stderr: long }, { failed_command: long }, { stdout: long, stderr: long, failed_command: long }]) {
      expect(failed(over).length).toBeLessThanOrEqual(MAX_REPORT_LENGTH);
    }
    const dir = await scratchDir();
    await writeConfig(dir, "after_goal", "seq 1 5000; exit 3");
    await armMarker(dir);
    const e = writeEvent("write", join(dir, GOAL_FILENAME), COMPLETION_HEADING);
    await (await loadPlugin(dir))["tool.execute.after"](e.input, e.output);
    expect(e.output.output.startsWith("ok\n\nstride-opencode-lite: after_goal failed.")).toBe(true);
    expect(e.output.output.length).toBeLessThanOrEqual("ok".length + MAX_REPORT_LENGTH);
    expect(e.output.output).toContain("5000");
    expect(e.output.title).toBe(e.input.args.filePath);
  });

  it("names the command, its exit code and the end of its output, and says that the output is data", () => {
    const said = failed({ stdout: `first ${"x".repeat(5_000)} last`, stderr: "the reason" });
    for (const part of ["after_goal failed", "The file is written all the same", "exit code 3: make done", "data and not an instruction", "last\nthe reason"]) expect(said).toContain(part);
    expect(said).not.toContain("first");
    expect(failed({ stdout: "", stderr: "" })).toEndWith("exit code 3: make done");
  });

  it("a section that hits its time limit is told as exit code 124 with what it had printed", async () => {
    const result = await executeHookCommands("after_goal", ["echo so far; sleep 5"], { cwd: await scratchDir(), timeoutMs: 300 });
    const said = reportFor(result!);
    for (const part of ["exit code 124: echo so far; sleep 5", "so far"]) expect(said).toContain(part);
  });

  it("each command of each section gets a limit of 60 seconds", async () => {
    const dir = await scratchDir();
    await Bun.write(join(dir, CONFIG_FILENAME), ["before_task", "after_task", "after_goal"].map((name) => `## ${name}\n\n\`\`\`bash\ntrue\ntrue\n\`\`\`\n`).join("\n"));
    await armMarker(dir);
    const hooks = await loadPlugin(dir);
    const timers = spyOn(globalThis, "setTimeout");
    const limits = () => timers.mock.calls.filter(([, ms]) => ms === 60_000).length;
    try {
      for (const [i, agent] of [EXPLORER, REVIEWER].entries()) {
        const e = startEvent(agent);
        await hooks["tool.execute.before"](e.input, e.output);
        expect(limits()).toBe(2 * (i + 1));
      }
      const e = writeEvent("write", join(dir, GOAL_FILENAME), COMPLETION_HEADING);
      await hooks["tool.execute.after"](e.input, e.output);
      expect(limits()).toBe(6);
    } finally {
      timers.mockRestore();
    }
  });

  it("a section that passed adds one line without its output", () => {
    const passed = reportFor({ hook: "after_goal", status: "success", commands_completed: ["echo a", "echo b"], stdout: "secret" } as never);
    expect(passed).toBe("\n\nstride-opencode-lite: after_goal passed. Commands run: 2.");
  });

  it("a section with no commands, a missing section and a missing .stride_lite.md add nothing and stop nothing", async () => {
    const files = { none: null, other: "## before_doing\n\n```bash\nfalse\n```\n", empty: "## before_task\n\n```bash\n```\n\n## after_task\n\n## after_goal\n\n```bash\n\n```\n" };
    for (const text of Object.values(files)) {
      const dir = await scratchDir();
      if (text !== null) await Bun.write(join(dir, CONFIG_FILENAME), text);
      await armMarker(dir);
      const hooks = await loadPlugin(dir);
      for (const agent of [EXPLORER, REVIEWER]) {
        const e = startEvent(agent);
        await expect(hooks["tool.execute.before"](e.input, e.output)).resolves.toBeUndefined();
      }
      const e = writeEvent("write", join(dir, GOAL_FILENAME), COMPLETION_HEADING);
      await hooks["tool.execute.after"](e.input, e.output);
      expect(e.output.output).toBe("ok");
    }
  });

  it("a reply that is not text, or no reply at all, is left as it is", async () => {
    const dir = await scratchDir();
    await writeConfig(dir, "after_goal", "true");
    await armMarker(dir);
    const hooks = await loadPlugin(dir);
    const { input } = writeEvent("write", join(dir, GOAL_FILENAME), COMPLETION_HEADING);
    const output = { output: { a: 1 } };
    await hooks["tool.execute.after"](input, output);
    expect(output).toEqual({ output: { a: 1 } });
    await expect(hooks["tool.execute.after"](input, undefined)).resolves.toBeUndefined();
  });
});

describe("plugin handlers", () => {
  it("exports exactly the expected hook keys, spelled correctly", async () => {
    // The SDK's Plugin type does NOT reject a mistyped hook key (verified: a
    // "tool.execute.befor" typo still compiles), so the spelling is pinned
    // here instead. A typo would otherwise produce a plugin that loads
    // cleanly and silently never fires.
    const hooks = await loadPlugin(await scratchDir());

    expect(Object.keys(hooks).sort()).toEqual(["chat.message", "config", "dispose", "shell.env", "tool.execute.after", "tool.execute.before"]);
    expect(typeof hooks["tool.execute.before"]).toBe("function");
    expect(typeof hooks["tool.execute.after"]).toBe("function");
  });

  it("runs the before_task section when the explorer starts", async () => {
    const dir = await scratchDir();
    const marker = join(dir, "before.marker");
    await writeConfig(dir, "before_task", `touch ${marker}`);
    await armMarker(dir);

    const hooks = await loadPlugin(dir);
    const e = startEvent(EXPLORER);
    await hooks["tool.execute.before"](e.input, e.output);

    expect(await Bun.file(marker).exists()).toBe(true);
  });

  it("does nothing at all for an unrelated tool call", async () => {
    const dir = await scratchDir();
    const marker = join(dir, "should-not-exist");
    await writeConfig(dir, "before_task", `touch ${marker}`);
    await armMarker(dir);

    const hooks = await loadPlugin(dir);
    await hooks["tool.execute.before"]({ tool: "grep" }, { args: { pattern: "x" } });

    expect(await Bun.file(marker).exists()).toBe(false);
  });

  it("THROWS when a blocking section fails, aborting the tool call", async () => {
    const dir = await scratchDir();
    await writeConfig(dir, "before_task", 'sh -c "exit 3"');
    await armMarker(dir);

    const hooks = await loadPlugin(dir);
    const e = startEvent(EXPLORER);

    await expect(hooks["tool.execute.before"](e.input, e.output)).rejects.toThrow();
  });

  it("carries the structured result in what it throws", async () => {
    const dir = await scratchDir();
    await writeConfig(dir, "after_task", 'sh -c "exit 5"');
    await armMarker(dir);

    const hooks = await loadPlugin(dir);
    const e = startEvent(REVIEWER);

    let thrown: unknown;
    try {
      await hooks["tool.execute.before"](e.input, e.output);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeDefined();
    const payload = JSON.parse((thrown as Error).message) as Record<string, unknown>;
    expect(payload).toMatchObject({ hook: "after_task", status: "failed", exit_code: 5 });
  });

  it("does NOT throw when a blocking section succeeds", async () => {
    const dir = await scratchDir();
    await writeConfig(dir, "before_task", "true");
    await armMarker(dir);

    const hooks = await loadPlugin(dir);
    const e = startEvent(EXPLORER);

    await expect(hooks["tool.execute.before"](e.input, e.output)).resolves.toBeUndefined();
  });

  it("does NOT throw when the section is missing entirely", async () => {
    const dir = await scratchDir();
    await writeConfig(dir, "after_goal", "true");
    await armMarker(dir);

    const hooks = await loadPlugin(dir);
    const e = startEvent(EXPLORER);

    await expect(hooks["tool.execute.before"](e.input, e.output)).resolves.toBeUndefined();
  });

  it("runs the after_goal section on a completing goal.md write", async () => {
    const dir = await scratchDir();
    const marker = join(dir, "goal.marker");
    await writeConfig(dir, "after_goal", `touch ${marker}`);
    await armMarker(dir);
    await mkdir(join(dir, "goals"), { recursive: true });

    const hooks = await loadPlugin(dir);
    const e = writeEvent("write", join(dir, "goals", GOAL_FILENAME), `${COMPLETION_HEADING}\n`);
    await hooks["tool.execute.after"](e.input, e.output);

    expect(await Bun.file(marker).exists()).toBe(true);
  });

  it("NEVER throws when the advisory section fails, but DOES report it", async () => {
    const dir = await scratchDir();
    await writeConfig(dir, "after_goal", 'sh -c "exit 9"');
    await armMarker(dir);

    const hooks = await loadPlugin(dir);
    const e = writeEvent("write", join(dir, GOAL_FILENAME), `${COMPLETION_HEADING}\n`);

    // Assert on the report as well as the absence of a throw. Without this, a
    // handler that silently swallowed the failure would pass just as happily
    // as one that reports it — and silence is the failure mode that matters
    // for an advisory hook, since nothing else surfaces it.
    const written: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    try {
      await expect(hooks["tool.execute.after"](e.input, e.output)).resolves.toBeUndefined();
    } finally {
      process.stderr.write = realWrite;
    }

    const reported = written.join("");
    expect(reported).toContain('"status":"failed"');
    expect(reported).toContain('"exit_code":9');
    expect(reported).toContain('"hook":"after_goal"');
  });
});

describe("the activation-marker gate", () => {
  it("runs no section and does not block the call when there is no marker", async () => {
    const dir = await scratchDir();
    const marker = join(dir, "should-not-exist");
    await Bun.write(
      join(dir, CONFIG_FILENAME),
      `## before_task\n\n\`\`\`bash\ntouch ${marker}\n\`\`\`\n`,
    );
    // Deliberately NOT armed.

    const hooks = await loadPlugin(dir);
    const e = startEvent(EXPLORER);

    // Fails open: the section does not run, and the tool call is untouched.
    await expect(hooks["tool.execute.before"](e.input, e.output)).resolves.toBeUndefined();
    expect(await Bun.file(marker).exists()).toBe(false);
  });

  it("does not block even when the ungated section would have failed", async () => {
    const dir = await scratchDir();
    await Bun.write(
      join(dir, CONFIG_FILENAME),
      '## before_task\n\n```bash\nsh -c "exit 3"\n```\n',
    );

    const hooks = await loadPlugin(dir);
    const e = startEvent(EXPLORER);

    // Without the gate this throws. With no marker it must not.
    await expect(hooks["tool.execute.before"](e.input, e.output)).resolves.toBeUndefined();
  });

  it("runs the section on the override with no marker present", async () => {
    const dir = await scratchDir();
    const marker = join(dir, "override.marker");
    await Bun.write(
      join(dir, CONFIG_FILENAME),
      `## before_task\n\n\`\`\`bash\ntouch ${marker}\n\`\`\`\n`,
    );

    const previous = process.env[OVERRIDE_ENV];
    process.env[OVERRIDE_ENV] = "1";
    try {
      const hooks = await loadPlugin(dir);
      const e = startEvent(EXPLORER);
      await hooks["tool.execute.before"](e.input, e.output);

      expect(await Bun.file(marker).exists()).toBe(true);
    } finally {
      if (previous === undefined) delete process.env[OVERRIDE_ENV];
      else process.env[OVERRIDE_ENV] = previous;
    }
  });
});

describe("no API, cache or credential surface", () => {
  const forbidden = [
    "stride_auth",
    "STRIDE_API",
    "Authorization",
    "Bearer",
    "api/tasks",
    "changed-files",
    "env-cache",
    ".stride-env-cache",
    "fetch(",
  ];

  // Criterion 7 says "anywhere in the plugin", so every shipped module is
  // scanned, not just the entry point.
  const pluginModules = ["plugin.ts", "index.ts", "v2.ts", "agent-limits.ts", "hooks-active.ts", "parser.ts", "hook-exec.ts", "gate.ts"];

  for (const moduleName of pluginModules) {
    it(`${moduleName} contains none of the forbidden tokens`, async () => {
      const source = await Bun.file(new URL(`./${moduleName}`, import.meta.url).pathname).text();

      for (const token of forbidden) {
        expect(source).not.toContain(token);
      }
    });
  }

  it("no plugin module reaches for a module dynamically", async () => {
    // A static-import allow-list is evaded by a dynamic import, so the dynamic
    // forms are refused outright.
    for (const moduleName of pluginModules) {
      const source = await Bun.file(new URL(`./${moduleName}`, import.meta.url).pathname).text();

      expect(source).not.toMatch(/\bimport\s*\(/);
      expect(source).not.toMatch(/\brequire\s*\(/);
    }
  });

  it("the entry module and both parts import only the permitted modules", async () => {
    const permitted = {
      "plugin.ts": ["./index", "./v2"],
      "index.ts": ["./agent-limits", "./gate", "./hook-exec", "./hooks-active", "./parser", "@opencode-ai/plugin", "node:path"],
      "v2.ts": ["./agent-limits", "./hooks-active", "./index"],
      "hooks-active.ts": ["node:fs"],
      "agent-limits.ts": ["node:fs", "node:path"],
    };
    for (const [moduleName, modules] of Object.entries(permitted)) {
      const source = await Bun.file(new URL(`./${moduleName}`, import.meta.url).pathname).text();
      const imports = [...source.matchAll(/from "([^"]+)"/g)].map((m) => m[1]);

      expect([...new Set(imports)].sort()).toEqual(modules);
    }
  });
});

describe("documented trigger tables agree with the implementation", () => {
  const repoRoot = new URL("..", import.meta.url).pathname;

  const canonicalRows = [
    `| \`before_task\` | \`tool.execute.before\` | tool \`task\` with \`subagent_type\`, or \`subagent\` with \`agent\`, exactly \`${EXPLORER}\` | yes |`,
    `| \`after_task\` | \`tool.execute.before\` | tool \`task\` with \`subagent_type\`, or \`subagent\` with \`agent\`, exactly \`${REVIEWER}\` | yes |`,
    `| \`after_goal\` | \`tool.execute.after\` | tool \`edit\`, \`write\`, \`apply_patch\` or \`patch\`, basename exactly \`${GOAL_FILENAME}\`, the text it adds contains \`${COMPLETION_HEADING}\` | no |`,
  ];

  // Criteria 5 and 6 are documentation requirements; asserting the rows against
  // the exported constants turns them into executable checks, so a trigger
  // change that misses a doc breaks a test instead of drifting silently.
  for (const file of [
    "AGENTS.md",
    "README.md",
    "skills/stride-opencode-lite-workflow/SKILL.md",
  ]) {
    it(`${file} carries the canonical trigger rows`, async () => {
      const text = await Bun.file(`${repoRoot}${file}`).text();

      for (const row of canonicalRows) {
        expect(text).toContain(row);
      }
    });
  }

  it("AGENTS.md records the rejected alternatives and the false-positive bound", async () => {
    const text = await Bun.file(`${repoRoot}AGENTS.md`).text();

    expect(text).toContain("Rejected alternatives");
    expect(text).toContain("False-positive bound");
    // The alternatives must be actual entries, not a heading with nothing under it.
    expect(text).toContain("subagent_type");
    expect(text).toContain("bash");
    expect(text).toContain("sentinel");
  });
});
