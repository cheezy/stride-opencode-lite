import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentDraft, DECOMPOSER, EXPLORER, REVIEWER, REVIEWER_COMMANDS } from "./agent-limits";
import { MARKER_DIR, MARKER_FILE } from "./gate";
import { HOOKS_ACTIVE_ENV, hooksActiveValue } from "./hooks-active";
import { COMPLETION_HEADING, CONFIG_FILENAME } from "./index";
import * as entry from "./plugin";
import { setup, type V2Context } from "./v2";

const REPO = new URL("..", import.meta.url).pathname;
const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
const root = mkdtempSync(join(tmpdir(), "lite-plugin-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const FRESH = () => JSON.stringify({ session_id: "test", started_at: new Date().toISOString(), pid: 1 });

/** A project whose sections write their name into ran.txt. */
function project(name: string, { marker = FRESH(), before = "echo before_task >> ran.txt", goal = "echo after_goal >> ran.txt" }: { marker?: string | null; before?: string; goal?: string } = {}) {
  const dir = join(root, name);
  mkdirSync(join(dir, MARKER_DIR), { recursive: true });
  const section = (title: string, command: string) => `## ${title}\n\n\`\`\`bash\n${command}\n\`\`\`\n`;
  writeFileSync(join(dir, CONFIG_FILENAME), section("before_task", before) + section("after_goal", goal));
  if (marker !== null) writeFileSync(join(dir, MARKER_DIR, MARKER_FILE), marker);
  return dir;
}
const ran = (dir: string) => (existsSync(join(dir, "ran.txt")) ? readFileSync(join(dir, "ran.txt"), "utf8").trim().split("\n") : []);

/** The reply of a tool that wrote a file. */
const REPLY = "Wrote file successfully.";

/** One tool call as a version hands it to its part, and the plugin's end in that version. */
interface Loaded {
  /** `agent` is the one that calls; its session has its name. */
  before(tool: string, args: unknown, agent?: string): Promise<void>;
  /** Returns the reply that the model reads. */
  after(tool: string, args: unknown, agent?: string): Promise<string>;
  env(): Promise<Record<string, string>>;
  unload(): Promise<void>;
}

async function loadV1(directory: string): Promise<Loaded> {
  const hooks = (await entry.default.server({ directory } as never)) as any;
  const facts = (tool: string, sessionID: string) => ({ tool, sessionID, callID: "c" });
  return {
    async before(tool, args, agent = "build") {
      await hooks["chat.message"]({ sessionID: agent }, { message: { agent }, parts: [] });
      await hooks["tool.execute.before"](facts(tool, agent), { args });
    },
    async after(tool, args, agent = "build") {
      const output = { title: "", output: REPLY, metadata: {} };
      await hooks["chat.message"]({ sessionID: agent }, { message: { agent }, parts: [] });
      await hooks["tool.execute.after"]({ ...facts(tool, agent), args }, output);
      return output.output;
    },
    async env() {
      const output = { env: {} };
      await hooks["shell.env"]({ cwd: directory }, output);
      return output.env;
    },
    unload: () => hooks.dispose(),
  };
}

/** A stand-in for OpenCode 2 that keeps the hooks it is given. */
function hostV2(directory: string, transform = async (_change: (draft: AgentDraft) => void) => {}) {
  const hooks: Record<string, (event: any) => unknown> = {};
  const hook = async (name: string, run: (event: any) => unknown) => void (hooks[name] = run);
  return { hooks, ctx: { location: { directory }, tool: { hook }, agent: { transform }, session: { hook }, shell: { hook } } as unknown as V2Context };
}

async function loadV2(directory: string): Promise<Loaded> {
  const { hooks, ctx } = hostV2(directory);
  const unload = await entry.default.setup(ctx);
  const facts = (tool: string, input: unknown) => ({ tool, input, sessionID: "s", id: "c" });
  return {
    before: async (tool, args, agent = "build") => void (await hooks["execute.before"]({ ...facts(tool, args), agent })),
    async after(tool, args, agent = "build") {
      const event = { ...facts(tool, args), agent, status: "completed", result: { content: [{ type: "text", text: REPLY }] } };
      await hooks["execute.after"](event);
      return event.result.content.map(({ text }) => text).join("");
    },
    async env() {
      const event = { env: {} };
      await hooks["create.before"](event);
      return event.env;
    },
    unload: async () => unload(),
  };
}

const PARTS = { V1: loadV1, V2: loadV2 };
const VERSIONS = ["V1", "V2"] as const;
/** The call that starts the explorer in each version. */
const START: Record<"V1" | "V2", [string, object]> = { V1: ["task", { subagent_type: EXPLORER }], V2: ["subagent", { agent: EXPLORER }] };
const PATH_KEY = { V1: "filePath", V2: "path" };
const goal = (version: "V1" | "V2", dir: string) => ({ [PATH_KEY[version]]: join(dir, "goal/goal.md"), content: `# Goal\n\n${COMPLETION_HEADING}\n` });

/** What `work` wrote to the error stream. */
async function errorsOf(work: () => Promise<unknown>): Promise<string> {
  let text = "";
  const spy = spyOn(process.stderr, "write").mockImplementation((chunk) => ((text += chunk), true));
  try {
    await work();
  } finally {
    spy.mockRestore();
  }
  return text;
}

describe("the module OpenCode loads", () => {
  test("the module package.json names has one export, an object with an id, a server function and a setup function", () => {
    expect(Object.keys(entry)).toEqual(["default"]);
    const { id, server, setup } = entry.default;
    expect(id).toBe("stride-opencode-lite");
    expect([typeof server, typeof setup]).toEqual(["function", "function"]);
  });

  test("package.json's main and its exports name that file and it exists in the packed files", () => {
    expect([pkg.main, pkg.module]).toEqual(["src/plugin.ts", "src/plugin.ts"]);
    expect(pkg.exports).toEqual({ ".": "./src/plugin.ts", "./server": "./src/plugin.ts" });
    const { stdout, exitCode } = Bun.spawnSync([process.execPath, "pm", "pack", "--dry-run", "--ignore-scripts"], { cwd: REPO });
    expect(exitCode).toBe(0);
    const packed = stdout.toString().split("\n").map((line) => line.trim().split(/\s+/).at(-1));
    for (const name of ["plugin", "index", "v2", "hooks-active", "gate", "hook-exec", "parser"]) expect(packed).toContain(`src/${name}.ts`);
    expect(packed.filter((name) => name?.endsWith(".test.ts"))).toEqual([]);
  });

  test("a package that names OpenCode's types does not make a person install them", () => {
    for (const name of Object.keys(pkg.peerDependencies)) expect(pkg.peerDependenciesMeta[name]).toEqual({ optional: true });
    expect(pkg.dependencies).toBeUndefined();
  });
});

describe("both parts", () => {
  test("the OpenCode 1 part and the OpenCode 2 part pass the same tool name and arguments to the shared routing", async () => {
    for (const version of VERSIONS) {
      const dir = project(`same-${version}`);
      const plugin = await PARTS[version](dir);
      await plugin.before(...START[version]);
      expect(ran(dir)).toEqual(["before_task"]);
      await plugin.before("grep", START[version][1]);
      await plugin.before("skill", { name: EXPLORER });
      await plugin.after("write", goal(version, dir));
      await plugin.after("read", goal(version, dir));
      await plugin.after("write", { ...goal(version, dir), content: "# Goal\n" });
      expect(ran(dir)).toEqual(["before_task", "after_goal"]);
    }
  });

  test("the reply of the write that finishes goal.md says whether after_goal passed, and what failed, in both", async () => {
    for (const version of VERSIONS) {
      const passed = await PARTS[version](project(`passed-${version}`));
      expect(await passed.after("write", goal(version, "/p"))).toBe(`${REPLY}\n\nstride-opencode-lite: after_goal passed. Commands run: 1.`);
      expect(await passed.after("write", { ...goal(version, "/p"), content: "# Goal" })).toBe(REPLY);
      const failed = await PARTS[version](project(`failed-${version}`, { goal: "echo the reason; exit 4" }));
      let reply = "";
      await errorsOf(async () => (reply = await failed.after("write", goal(version, "/p"))));
      for (const part of [`${REPLY}\n\n`, "after_goal failed", "exit code 4: echo the reason; exit 4", "the reason"]) expect(reply).toContain(part);
    }
  });

  test("an agent of Lite's own that wrote a goal.md does not start after_goal, in both", async () => {
    for (const version of VERSIONS) {
      const dir = project(`own-${version}`);
      const plugin = await PARTS[version](dir);
      for (const agent of [DECOMPOSER, EXPLORER, REVIEWER]) {
        expect(await plugin.after("write", goal(version, dir), agent)).toBe(REPLY);
        expect(await plugin.after("patch", { patchText: `*** Add File: goal.md\n+${COMPLETION_HEADING}` }, agent)).toBe(REPLY);
      }
      expect(ran(dir)).toEqual([]);
      expect(await plugin.after("write", goal(version, dir), "build")).toContain("after_goal passed");
      expect(ran(dir)).toEqual(["after_goal"]);
    }
  });

  test("a section that failed runs again when the agent is started again after a fix, in both", async () => {
    for (const version of VERSIONS) {
      const dir = project(`again-${version}`, { before: "test -f fixed && echo before_task >> ran.txt" });
      const plugin = await PARTS[version](dir);
      await expect(plugin.before(...START[version])).rejects.toThrow('"exit_code":1');
      expect(ran(dir)).toEqual([]);
      writeFileSync(join(dir, "fixed"), "");
      await plugin.before(...START[version]);
      expect(ran(dir)).toEqual(["before_task"]);
    }
  });

  test("two agents started in one reply run their sections one after the other, in both", async () => {
    for (const version of VERSIONS) {
      const dir = project(`together-${version}`, { before: "echo start >> ran.txt; sleep 0.2; echo end >> ran.txt" });
      const plugin = await PARTS[version](dir);
      await Promise.all([plugin.before(...START[version]), plugin.before(...START[version])]);
      expect(ran(dir)).toEqual(["start", "end", "start", "end"]);
    }
  });

  test("a section that fails holds up neither the next one nor its result, in both", async () => {
    for (const version of VERSIONS) {
      const dir = project(`first-fails-${version}`, { before: "echo x >> ran.txt; test $(wc -l < ran.txt) -gt 1" });
      const plugin = await PARTS[version](dir);
      const results = await Promise.allSettled([plugin.before(...START[version]), plugin.before(...START[version])]);
      expect(results.map(({ status }) => status)).toEqual(["rejected", "fulfilled"]);
    }
  });

  test("a blocking section that fails stops the call in both", async () => {
    for (const version of VERSIONS) {
      const dir = project(`stops-${version}`, { before: "echo no; false" });
      const plugin = await PARTS[version](dir);
      await expect(plugin.before(...START[version])).rejects.toThrow('"hook":"before_task"');
    }
  });

  test("a patch that moves a file onto the hook file is stopped in both, in each spelling that is the same file on a Mac", async () => {
    const patch = (to: string) => `*** Begin Patch\n*** Update File: notes.md\n${to}\n@@\n-a\n+b\n*** End Patch`;
    for (const version of VERSIONS) {
      const dir = project(`moves-${version}`, { marker: null });
      const plugin = await PARTS[version](dir);
      for (const tool of ["apply_patch", "patch"]) {
        const call = (to: string) => plugin.before(tool, { patchText: patch(to) });
        for (const path of [CONFIG_FILENAME, join(dir, CONFIG_FILENAME), `docs/../${CONFIG_FILENAME}`, `${CONFIG_FILENAME}/.`, `${CONFIG_FILENAME}//.`, `${CONFIG_FILENAME}/x/..`, `${join(dir, CONFIG_FILENAME)}/.`, ".STRIDE_LITE.md", ".\u017ftride_lite.md", ".\ufb06ride_lite.md", `${CONFIG_FILENAME}\r`]) {
          await expect(call(`*** Move to: ${path}`)).rejects.toThrow("may not move a file onto .stride_lite.md");
        }
        await call("*** Move to: other.md");
        await call(`*** Move to: ${CONFIG_FILENAME}/other.md`);
        await call(`+*** Move to: ${CONFIG_FILENAME}`);
        await call("");
        for (const args of [undefined, null, {}, { patchText: 7 }]) await plugin.before(tool, args);
      }
      await plugin.before("write", { content: patch(`*** Move to: ${CONFIG_FILENAME}`) });
    }
  });

  test("the reviewer runs its two commands and no other, the explorer none, and another agent any, in both", async () => {
    for (const version of VERSIONS) {
      const plugin = await PARTS[version](project(`shell-${version}`, { marker: null }));
      const shell = { V1: "bash", V2: "shell" }[version];
      for (const command of REVIEWER_COMMANDS) await plugin.before(shell, { command }, REVIEWER);
      for (const command of ["ls", `export A=b; ${REVIEWER_COMMANDS[1]}`]) await expect(plugin.before(shell, { command }, REVIEWER)).rejects.toThrow("the reviewer may run only");
      await expect(plugin.before(shell, { command: REVIEWER_COMMANDS[1] }, EXPLORER)).rejects.toThrow("may run no command");
      await expect(plugin.before("apply_patch", { patchText: "*** Move to: package.json" }, EXPLORER)).rejects.toThrow("may not move a file");
      await plugin.before(shell, { command: "ls" });
      await plugin.before("apply_patch", { patchText: "*** Move to: package.json" });
    }
  });

  test("a tool call with no arguments, with null arguments and with arguments that are not an object runs no section and throws nothing", async () => {
    for (const version of VERSIONS) {
      const dir = project(`odd-${version}`);
      const plugin = await PARTS[version](dir);
      for (const args of [undefined, null, "goal.md", 7, true, [], [null], {}]) {
        for (const tool of ["task", "subagent", "write", "edit", "patch", "apply_patch", ""]) {
          await plugin.before(tool, args);
          await plugin.after(tool, args);
        }
      }
      expect(ran(dir)).toEqual([]);
    }
  });

  test("a marker that is missing, older than four hours or not valid JSON runs no section in either part", async () => {
    const old = JSON.stringify({ started_at: new Date(Date.now() - 4 * 3_600_000 - 1000).toISOString() });
    const markers = { missing: [null, "no activation marker"], old: [old, "is stale"], broken: ["{", "is not valid JSON"] } as const;
    for (const version of VERSIONS) {
      for (const [name, [marker, reason]] of Object.entries(markers)) {
        const dir = project(`${name}-${version}`, { marker });
        const plugin = await PARTS[version](dir);
        const said = await errorsOf(async () => {
          await plugin.before(...START[version]);
          await plugin.after("write", goal(version, dir));
        });
        expect(ran(dir)).toEqual([]);
        expect(said.split(reason)).toHaveLength(3);
      }
    }
  });

  test("the plugin named twice for one folder runs each section once, from the copy that is still loaded", async () => {
    for (const version of VERSIONS) {
      const dir = project(`twice-${version}`);
      const other = project(`other-${version}`);
      const [first, second, elsewhere] = [await PARTS[version](dir), await PARTS[version](dir), await PARTS[version](other)];
      const call = async () => {
        for (const copy of [first, second]) await copy.before(...START[version]);
        for (const copy of [first, second]) await copy.after("write", goal(version, dir));
      };
      await call();
      expect(ran(dir)).toEqual(["before_task", "after_goal"]);
      await elsewhere.before(...START[version]);
      expect(ran(other)).toEqual(["before_task"]);
      await second.unload();
      await second.unload();
      await first.before(...START[version]);
      expect(ran(dir)).toEqual(["before_task", "after_goal", "before_task"]);
      await first.unload();
      await elsewhere.unload();
    }
  });
});

describe("the README", () => {
  const readme = readFileSync(join(REPO, "README.md"), "utf8");

  test("tells users of both versions what to put in their settings, and names the entry file for a clone", () => {
    const settings = [...readme.matchAll(/```json\n(.*?)\n```/gs)].map(([, block]) => JSON.parse(block));
    const github = ["github:cheezy/stride-opencode-lite"];
    expect(settings.slice(0, 2)).toEqual([{ plugin: github }, { plugins: github }]);
    expect(settings[2].plugins[0]).toMatch(/^file:\/\/\/.*\/stride-opencode-lite$/);
    expect(readme).toContain(`The file OpenCode then loads is\n\`${pkg.main}\`, which \`package.json\` names.`);
  });

  test("gives the one command that says whether the hooks are loaded", () => {
    expect(readme).toContain(`\`\`\`bash\nprintenv ${HOOKS_ACTIVE_ENV}\n\`\`\``);
  });

  test("says that OpenCode keeps its own copy, and its removal commands match only this plugin's", () => {
    expect(readme).toContain("which it may not refresh");
    const home = join(root, "home");
    const cache = (name: string) => join(home, ".cache/opencode", name);
    const own = ["packages/github:cheezy/stride-opencode-lite", "packages/github:cheezy/stride-opencode-lite#v1.0.0", "npm/git-stride-opencode-lite-130805ebf99b"].map(cache);
    const others = ["packages/github:cheezy/stride-opencode", "npm/git-stride-opencode-130805ebf99b", "npm/git-stride-opencode-ideation-130805ebf99b"].map(cache);
    for (const dir of [...own, ...others]) mkdirSync(dir, { recursive: true });
    const commands = [...readme.matchAll(/- OpenCode [12]: `(rm -rf [^`]+)`/g)].map(([, command]) => command);
    expect(commands).toHaveLength(2);
    // They run in a real shell, so nothing else may ever stand there.
    for (const command of commands) expect(command).toMatch(/^rm -rf ~\/\.cache\/opencode\/(?!.*\.\.)[\w.:\/-]+\*$/);
    for (const command of commands) Bun.spawnSync(["sh", "-c", command], { env: { HOME: home, PATH: process.env.PATH } });
    expect(own.filter(existsSync)).toEqual([]);
    expect(others.filter(existsSync)).toEqual(others);
  });
});

describe("the check command's variable", () => {
  test("holds the plugin's version in the shell commands of both versions", async () => {
    for (const version of VERSIONS) expect(await (await PARTS[version](project(`env-${version}`))).env()).toEqual({ [HOOKS_ACTIVE_ENV]: pkg.version });
  });

  test("is the plugin's own, so stride-opencode beside it neither answers for it nor shares its id", () => {
    expect(HOOKS_ACTIVE_ENV).toBe("STRIDE_OPENCODE_LITE_HOOKS_ACTIVE");
    expect(HOOKS_ACTIVE_ENV).not.toBe("STRIDE_HOOKS_ACTIVE");
    expect(entry.default.id).not.toBe("stride");
  });

  test("is unknown, and never empty or a text of another kind, when package.json gives no version", () => {
    const value = (text: string) => hooksActiveValue(() => text);
    expect(value('{"version":"1.2.3"}')).toBe("1.2.3");
    expect(value('{"version":"1.2.3-rc.1"}')).toBe("1.2.3-rc.1");
    for (const text of ["", "{", "null", "{}", '{"version":""}', '{"version":7}', '{"version":"/home/you"}', '{"version":"1.2.3\\nx"}']) expect(value(text)).toBe("unknown");
    expect(hooksActiveValue(() => { throw new Error("no file"); })).toBe("unknown");
  });
});

describe("the OpenCode 1 part", () => {
  test("adds the reviewer's commands to the settings, and a session that goes on with another agent has that agent's limits", async () => {
    const dir = project("sessions", { marker: null });
    const hooks = (await entry.default.server({ directory: dir } as never)) as any;
    const settings = { agent: { [REVIEWER]: { permission: { "*": "deny" } as Record<string, unknown> } } };
    await hooks.config(settings);
    expect(Object.keys(settings.agent[REVIEWER].permission.bash as object)).toEqual(["*", ...REVIEWER_COMMANDS]);

    const message = (sessionID: string, agent: string) => hooks["chat.message"]({ sessionID }, { message: { agent }, parts: [] });
    const run = (sessionID: string) => hooks["tool.execute.before"]({ tool: "bash", sessionID, callID: "c" }, { args: { command: "ls" } });
    await message("one", REVIEWER);
    await message("two", "build");
    await expect(run("one")).rejects.toThrow("the reviewer may run only");
    await run("two");
    await run("never seen");
    await message("one", "build");
    await run("one");
  });
});

describe("the OpenCode 2 part", () => {
  test("adds the reviewer's commands once, at the first tool call and before it goes on", async () => {
    const rules = [{ action: "*", resource: "*", effect: "deny" }];
    const draft: AgentDraft = { list: () => [{ id: REVIEWER, permissions: rules }], update: (_id, change) => change({ permissions: rules }) };
    let changes = 0;
    const { hooks, ctx } = hostV2(project("adds", { marker: null }), async (change) => {
      await Bun.sleep(5);
      changes++;
      change(draft);
    });
    await setup(ctx);
    expect(changes).toBe(0);
    const call = () => hooks["execute.before"]({ tool: "read", agent: "build", input: {} });
    await Promise.all([call(), call()].map(async (made) => {
      await made;
      expect(rules).toHaveLength(4);
    }));
    await call();
    expect(changes).toBe(1);
  });

  test("takes the tools that are not an agent's own out of what it is offered, and leaves any other agent's", async () => {
    const { hooks, ctx } = hostV2(project("offers", { marker: null }));
    await setup(ctx);
    const offered = (agent: string | undefined) => {
      const tools: Record<string, unknown> = { read: {}, edit: {}, shell: {}, opencode_worktree_remove: {}, a_later_tool: {} };
      hooks["context"]({ agent, tools });
      return Object.keys(tools);
    };
    expect(offered(DECOMPOSER)).toEqual([]);
    expect(offered(EXPLORER)).toEqual(["read", "edit"]);
    expect(offered(REVIEWER)).toEqual(["read", "edit", "shell"]);
    for (const agent of ["build", "", undefined]) expect(offered(agent)).toHaveLength(5);
    // Nothing to take away, and nothing that can be read as tools.
    for (const tools of [{}, undefined, null, "read", ["read"]]) hooks["context"]({ agent: EXPLORER, tools });
  });

  test("a host that refuses the reviewer's commands stops no call, and the plugin says so once", async () => {
    const dir = project("no-agents");
    const { hooks, ctx } = hostV2(dir, async () => { throw new Error("not here"); });
    await setup(ctx);
    const said = await errorsOf(async () => {
      for (let i = 0; i < 2; i++) await hooks["execute.before"]({ tool: "subagent", agent: "build", input: START.V2[1] });
    });
    expect(said.split("the reviewer has no shell, because the plugin could not add its commands: Error: not here")).toHaveLength(2);
    expect(ran(dir)).toEqual(["before_task", "before_task"]);
  });

  test("setup called with a host that lacks a hook the plugin needs throws nothing and says so once on the error stream", async () => {
    const lacks: Record<string, (ctx: any) => void> = {
      "no location": (ctx) => delete ctx.location,
      "no folder": (ctx) => delete ctx.location.directory,
      "no tool hooks": (ctx) => delete ctx.tool,
      "no shell hooks": (ctx) => delete ctx.shell,
      "a refused hook": (ctx) => (ctx.shell.hook = async () => { throw new Error("no such hook"); }),
    };
    for (const [name, take] of Object.entries(lacks)) {
      const dir = project(name);
      const working = await loadV2(dir);
      const { hooks, ctx } = hostV2(dir);
      take(ctx);
      let unload = () => {};
      const said = await errorsOf(async () => (unload = await setup(ctx)));
      expect(said).toMatch(/^stride-opencode-lite: no hook section will run, because the plugin could not register its hooks: .*\n$/);
      // The hooks it did get do nothing, and a copy that works is not held back.
      await hooks["execute.before"]?.({ tool: "subagent", input: START.V2[1] });
      await hooks["execute.after"]?.({ tool: "write", input: goal("V2", dir), status: "completed" });
      expect(ran(dir)).toEqual([]);
      unload();
      await working.before(...START.V2);
      expect(ran(dir)).toEqual(["before_task"]);
    }
    await errorsOf(async () => expect(await setup(undefined as never)).toBeFunction());
  });

  test("setup says nothing in OpenCode 1, which calls it with a context of its own while the other part works", async () => {
    const dir = project("small-context");
    const plugin = await loadV1(dir);
    const smaller = { options: {}, agent: {}, command: {}, plugin: {}, skill: {} };
    let unload: unknown;
    expect(await errorsOf(async () => (unload = await setup(smaller as never)))).toBe("");
    expect(unload).toBeFunction();
    await plugin.before(...START.V1);
    expect(ran(dir)).toEqual(["before_task"]);
  });

  test("the text goes to the end of a reply in parts, and not into a reply that the model does not read", async () => {
    const { hooks, ctx } = hostV2(project("parts"));
    await setup(ctx);
    const after = async (result: any, more = {}): Promise<any> => {
      const event = { ...more, tool: "write", input: goal("V2", "/p"), status: "completed", result };
      await hooks["execute.after"](event);
      return event.result;
    };
    const image = { type: "image", data: "" };
    const added = "\n\nstride-opencode-lite: after_goal passed. Commands run: 1.";
    const parts = await after({ content: [{ type: "text", text: "a" }, image] });
    expect(parts).toEqual({ content: [{ type: "text", text: `a${added}` }, image] });
    const two = [{ type: "text", text: "a" }, image, { type: "text", text: "b" }];
    expect(await after({ content: two })).toEqual({ content: [two[0], image, { type: "text", text: `b${added}` }] });
    expect(await after({ content: [image] })).toEqual({ content: [image, { type: "text", text: added }] });
    expect(await after({ content: "a" })).toEqual({ content: `a${added}` });
    for (const result of [undefined, null, {}, { content: "" }, { content: [] }]) {
      const before = structuredClone(result);
      expect(await after(result)).toEqual(before);
    }
    expect(await after({ content: "a" }, { codemode: true })).toEqual({ content: "a" });
  });

  test("a write that did not complete runs no section", async () => {
    const dir = project("failed");
    const { hooks, ctx } = hostV2(dir);
    await setup(ctx);
    for (const status of ["error", "running", undefined]) await hooks["execute.after"]({ tool: "write", input: goal("V2", dir), status });
    expect(ran(dir)).toEqual([]);
  });

  test("after it is unloaded it runs no section and sets no variable", async () => {
    const dir = project("unloaded");
    const plugin = await loadV2(dir);
    await plugin.unload();
    await plugin.before(...START.V2);
    await plugin.after("write", goal("V2", dir));
    expect(ran(dir)).toEqual([]);
    expect(await plugin.env()).toEqual({});
  });
});
