// Tests of the host test's own parts (W3402): that the scripted model does what
// a script says, that a check is wrong when it should be, and that a run fails
// when it should and leaves nothing behind. They download nothing and start no
// OpenCode; small scripts stand in for it. The real run is `bun run test:host`.
// Follows stride-opencode-exploratory-testing/test/host/run.test.ts.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { type Case, casesOf, hookFile, type Install, type Left, LISTED, loadErrors, names, problemsOf, REPO, saysHowToStart, SECRET, SECTIONS, shellBlocks, blockWith, failing, toolProblems, typedIn } from "./cases";
import { addressIn } from "./drive";
import { agentMark, startModelServer, toolCall, type Action, type AgentPlay, type ModelServer, type Playing, type Script } from "./model-server";
import { lostItsParent, ProcessTracker } from "./processes";
import { allChecks, allPassed, CHECKS, copyPlugin, judge, main, packPlugin, SERVERS, unlisted, type Options } from "./run";
import {
  childEnv,
  findRelease,
  freePort,
  hostConfig,
  makeFolders,
  pathIn,
  pinnedRelease,
  RELEASES,
  removeIfNew,
  startOutsideRecorder,
  unfit,
  type Host,
  type Release,
  PATCH_MODEL,
} from "./setup";

setDefaultTimeout(30_000);
const HOSTS: Host[] = ["V1", "V2"];
const INSTALLS: Install[] = ["project", "global", "elsewhere"];
const CASES = INSTALLS.flatMap(casesOf);
const caseOf = (key: string): Case => CASES.find((tested) => tested.key === key)!;

/** What the tests write, outside the runner's folder. */
let files: string;
/** The temporary folder the runner works in. It must be empty again after each run. */
let work: string;
let savedTmp: string | undefined;

beforeEach(() => {
  // The real path, as ps shows it for the programs in it.
  files = realpathSync(mkdtempSync(join(tmpdir(), "host-runner-test-")));
  work = join(files, "work");
  mkdirSync(work);
  savedTmp = process.env.TMPDIR;
  process.env.TMPDIR = work;
});

afterEach(() => {
  if (savedTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmp;
  for (const pid of pids()) if (alive(pid)) process.kill(pid, "SIGKILL");
  rmSync(files, { recursive: true, force: true });
});

const pidFile = () => join(files, "pids");
const pids = () => (existsSync(pidFile()) ? readFileSync(pidFile(), "utf8").trim().split("\n").map(Number) : []);
/** False also for a process that has ended and waits for its parent to notice. */
const alive = (pid: number) => /^[^Z]/.test(spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim());

const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** An archive that holds `content` as the program `opencode`. */
function archive(host: Host, content: string): Release {
  const dir = mkdtempSync(join(files, "release-"));
  writeFileSync(join(dir, "opencode"), content);
  chmodSync(join(dir, "opencode"), 0o755);
  const file = join(dir, "release.tar.gz");
  spawnSync("tar", ["-czf", file, "-C", dir, "opencode"]);
  return { version: RELEASES[host].version, url: `file://${file}`, sha256: sha256(file) };
}

/** Programs that answer --version like OpenCode and do `body` for anything else. */
const stubs = (body: string) => (host: Host) =>
  archive(host, `#!/bin/sh\nif [ "$1" = --version ]; then echo ${RELEASES[host].version}; exit 0; fi\n${body}\n`);

/** A server that says it listens after `delayMs`, and has nothing: it lists nothing and never ends a command. */
function emptyOpenCode(delayMs: number) {
  const script = join(files, "opencode.ts");
  writeFileSync(
    script,
    `await Bun.sleep(${delayMs});
     const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch(request) {
       const { pathname } = new URL(request.url);
       if (/\\/(command|message)$/.test(pathname) && request.method === "POST") return new Promise(() => {});
       return Response.json(pathname === "/session" ? { id: "1" } : pathname.startsWith("/api/") ? { data: [] } : []);
     } });
     console.log("opencode server listening on http://127.0.0.1:" + server.port);`,
  );
  return stubs(`exec ${process.execPath} ${script}`);
}

async function runMain({ limits, ...options }: Options) {
  const lines: string[] = [];
  const quick = { start: 10_000, missing: 100, grace: 200, ...limits };
  const passed = await main({ print: (line) => lines.push(line), casesEach: 1, installs: ["project"], ...options, limits: quick });
  return { passed, output: lines.join("\n") };
}

/** A shell line that starts something that runs for ever in a process group of its own, and notes its pid. */
const leaveBehind = () => `set -m; (sleep 300) & echo $! >> ${pidFile()}`;

// --- The scripted model ---

const KEY = "hk-test";
const TOOLS: Record<Host, string[]> = {
  V1: ["bash", "write", "read", "skill", "task", "question"],
  V2: ["shell", "write", "read", "skill", "subagent", "question"],
};
type Said = { text?: string; tool?: string; args?: any };

/** Sends a request as OpenCode does and gives what the model said. */
async function ask(model: ModelServer, messages: object[], tools: string[]): Promise<Said> {
  const body = JSON.stringify({ messages, tools: tools.map((name) => ({ type: "function", function: { name } })) });
  const answer = await (await fetch(`${model.url}/chat/completions`, { method: "POST", body })).text();
  const { delta } = JSON.parse(answer.split("\n")[0].slice("data: ".length)).choices[0];
  const call = delta.tool_calls?.[0].function;
  return call ? { tool: call.name, args: JSON.parse(call.arguments) } : { text: delta.content };
}

const ANSWER = "the helper's answer";
const answers: AgentPlay = {
  *script() {
    return ANSWER;
  },
};

async function withModel(host: Host, script: () => Script, use: (model: ModelServer, playing: Playing) => Promise<void>, helper = answers) {
  const model = startModelServer(host);
  try {
    await use(model, model.play({ key: KEY, main: script, agents: { helper } }));
  } finally {
    await model.stop();
  }
}

const user = { role: "user", content: `do ${KEY}` };
const result = (content: string) => ({ role: "tool", content });
const said = { role: "assistant", content: "waiting" };
function* oneStep(): Script {
  yield { do: "shell", command: "one" };
  return "over";
}

describe("the scripted model", () => {
  test("a script gets what OpenCode told the model about its tools, agents and skills", async () => {
    const got: string[] = [];
    const model = startModelServer("V1");
    try {
      model.play({
        key: KEY,
        *main(received, told) {
          got.push(received, told);
          return "over";
        },
      });
      const tools = [{ type: "function", function: { name: "task", description: "starts: helper" } }, { type: "function", function: { name: "read" } }];
      await fetch(`${model.url}/chat/completions`, { method: "POST", body: JSON.stringify({ messages: [{ role: "system", content: "skills: made-up" }, user], tools }) });
      expect(got).toEqual([user.content, "skills: made-up\nstarts: helper\n"]);
    } finally {
      await model.stop();
    }
  });

  test("a read goes on at a line in both versions, and from the start names none", () => {
    expect(toolCall("V1", { do: "read", path: "/a", offset: 7 }).args).toEqual({ filePath: "/a", offset: 7 });
    expect(toolCall("V2", { do: "read", path: "/a", offset: 7 }).args).toEqual({ path: "/a", offset: 7 });
    expect(toolCall("V2", { do: "read", path: "/a" }).args).toEqual({ path: "/a" });
  });

  test("the scripted model answers a request with the next step's tool call and stops when the script ends", async () => {
    const results: string[] = [];
    function* script(): Script {
      results.push(yield { do: "shell", command: "one" });
      results.push(yield { do: "write", path: "/a", content: "b" });
      return "over";
    }
    await withModel("V1", script, async (model, playing) => {
      expect(await ask(model, [user], TOOLS.V1)).toMatchObject({ tool: "bash", args: { command: "one" } });
      expect(await ask(model, [user, result("first")], TOOLS.V1)).toMatchObject({ tool: "write", args: { filePath: "/a", content: "b" } });
      expect(playing.finished).toBe(false);
      expect(await ask(model, [user, result("first"), result("second")], TOOLS.V1)).toEqual({ text: "over" });
      expect(results).toEqual(["first", "second"]);
      expect(playing).toMatchObject({ finished: true, problems: [], received: user.content });
      expect(await ask(model, [user, result("first"), result("second"), user], TOOLS.V1)).toEqual({ text: "over" });
    });
  });

  test("a request that OpenCode repeats gets the same step again", async () => {
    await withModel("V1", oneStep, async (model, playing) => {
      const first = await ask(model, [user], TOOLS.V1);
      expect(await ask(model, [user], TOOLS.V1)).toEqual(first);
      expect(playing.steps).toEqual([]);
    });
  });

  test("two results for one step end the case", async () => {
    await withModel("V1", oneStep, async (model, playing) => {
      await ask(model, [user], TOOLS.V1);
      await ask(model, [user, result("a"), result("b")], TOOLS.V1);
      expect(playing).toMatchObject({ finished: true, problems: ["2 results came for 1 steps"] });
    });
  });

  test("the tool names used by a step follow the version: bash and task in OpenCode 1, shell and subagent in OpenCode 2", () => {
    const actions: Action[] = [
      { do: "shell", command: "c" },
      { do: "agent", name: "a", prompt: "p" },
      { do: "write", path: "/f", content: "t" },
      { do: "read", path: "/f" },
      { do: "patch", path: "/f", text: "p" },
      { do: "skill", name: "s" },
    ];
    const calls = (host: Host) => actions.map((action) => toolCall(host, action));
    expect(calls("V1")).toEqual([
      { tool: "bash", args: { command: "c", description: "host test" } },
      { tool: "task", args: { description: "host test", prompt: "p", subagent_type: "a" } },
      { tool: "write", args: { filePath: "/f", content: "t" } },
      { tool: "read", args: { filePath: "/f" } },
      { tool: "apply_patch", args: { patchText: "p" } },
      { tool: "skill", args: { name: "s" } },
    ]);
    expect(calls("V2")).toEqual([
      { tool: "shell", args: { command: "c" } },
      { tool: "subagent", args: { description: "host test", prompt: "p", agent: "a" } },
      { tool: "write", args: { path: "/f", content: "t" } },
      { tool: "read", args: { path: "/f" } },
      { tool: "patch", args: { patchText: "p" } },
      { tool: "skill", args: { id: "s" } },
    ]);
  });

  test("a step whose tool the running version does not offer fails the case with the tool's name", async () => {
    // Each version is given the other's tools.
    for (const [host, tool, other] of [["V1", "bash", "V2"], ["V2", "shell", "V1"]] as const) {
      await withModel(host, oneStep, async (model, playing) => {
        expect(await ask(model, [user], TOOLS[other])).toEqual({ text: "finished" });
        expect(playing).toMatchObject({ finished: true, problems: [`OpenCode offers no tool "${tool}"; it offers: ${TOOLS[other].join(", ")}`] });
      });
    }
  });

  test("a script that throws ends its case with the reason, at its start and later", async () => {
    function* atOnce(): Script {
      throw new Error("the block failed");
    }
    function* later(): Script {
      yield { do: "shell", command: "one" };
      throw new Error("the second block failed");
    }
    await withModel("V1", atOnce, async (model, playing) => {
      expect(await ask(model, [user], TOOLS.V1)).toEqual({ text: "finished" });
      expect(playing).toMatchObject({ finished: true, problems: ["the block failed"] });
    });
    await withModel("V1", later, async (model, playing) => {
      await ask(model, [user], TOOLS.V1);
      expect(await ask(model, [user, result("a")], TOOLS.V1)).toEqual({ text: "finished" });
      expect(await ask(model, [user, result("a"), user], TOOLS.V1)).toEqual({ text: "finished" });
      expect(playing).toMatchObject({ finished: true, problems: ["the second block failed"] });
    });
  });

  test("a request of no case is noted", async () => {
    await withModel("V1", oneStep, async (model) => {
      await ask(model, [{ role: "user", content: "something else" }], TOOLS.V1);
      expect((await fetch(`${model.url}/models`)).status).toBe(404);
      expect(model.unknown).toEqual(["a model request of no case: something else", "GET /v1/models"]);
    });
  });

  test("an agent that is offered no tools still follows its script, and a session title is no turn", async () => {
    await withModel("V1", oneStep, async (model, playing) => {
      const start = agentMark("helper", KEY);
      expect(await ask(model, [{ role: "user", content: `Here is the first message:\n\n<message>\n${start}` }], [])).toEqual({ text: "Host test" });
      expect(await ask(model, [user], [])).toEqual({ text: "Host test" });
      expect(playing).toMatchObject({ received: "", agents: [] });
      expect(await ask(model, [{ role: "user", content: start }], [])).toEqual({ text: ANSWER });
      expect(await ask(model, [{ role: "user", content: `You are a subagent.\n${start}` }], [])).toEqual({ text: ANSWER });
      expect(playing.agents).toMatchObject([{ name: "helper", offered: [] }, { name: "helper", offered: [] }]);
    });
  });
});

describe("the hook sections", () => {
  const report = (model: ModelServer, key: string, section: string) => fetch(model.hookUrl(key, section), { method: "POST" });

  test("a section's report is noted in order between the starts of agents", async () => {
    await withModel("V1", oneStep, async (model, playing) => {
      await report(model, KEY, "before_task");
      await ask(model, [{ role: "user", content: agentMark("helper", KEY) }], []);
      await report(model, KEY, "after_task");
      expect(playing.flow).toEqual(["before_task", "helper starts", "after_task"]);
    });
  });

  test("a hook section that reports after its case ended is noted for that case only", async () => {
    await withModel("V1", oneStep, async (model, playing) => {
      const next = model.play({ key: "hk-next", main: oneStep });
      await ask(model, [user], TOOLS.V1);
      await ask(model, [user, result("a")], TOOLS.V1);
      expect(playing.finished).toBe(true);
      await report(model, KEY, "after_goal");
      expect([playing.flow, next.flow]).toEqual([["after_goal"], []]);
      expect((await report(model, "hk-none", "after_goal")).status).toBe(404);
      expect(model.unknown).toEqual(["POST /hook/hk-none/after_goal"]);
    });
  });

  test("a project's hook file has one block for each section, which reports that section", async () => {
    await withModel("V1", oneStep, async (model, playing) => {
      const text = hookFile((section) => model.hookUrl(KEY, section));
      expect([...text.matchAll(/^## (\w+)$/gm)].map(([, name]) => name)).toEqual(SECTIONS);
      for (const block of shellBlocks(text)) expect(await Bun.spawn(["sh", "-c", block], { stdout: "ignore", stderr: "ignore" }).exited).toBe(0);
      expect(playing.flow).toEqual(SECTIONS);
    });
  });
});

describe("an agent", () => {
  const first = "The agent is working in the background (sessionID: ses_1).";
  const launched = result(first);
  const background = (text: string, session = "ses_1", state = "completed") => ({
    role: "user",
    content: `<background-result kind="subagent" sessionID="${session}" state="${state}" description="host test">\n${text}\n</background-result>`,
  });
  const later = background(ANSWER);
  const prompt = { role: "user", content: agentMark("helper", KEY) };
  let got: string;
  function* script(): Script {
    got = yield { do: "agent", name: "helper", prompt: prompt.content };
    yield { do: "shell", command: "next" };
    return "over";
  }

  test("a wait for a background agent in OpenCode 2 ends when its answer comes", async () => {
    await withModel("V2", script, async (model, playing) => {
      expect((await ask(model, [user], TOOLS.V2)).tool).toBe("subagent");
      expect(playing.waits).toBe(0);
      expect(await ask(model, [user, launched], TOOLS.V2)).toEqual({ text: "waiting" });
      expect(playing).toMatchObject({ steps: [], waits: 1 });
      expect(await ask(model, [user, launched, said, later], TOOLS.V2)).toMatchObject({ tool: "shell" });
      expect(got).toBe(later.content);
      expect(playing.steps).toMatchObject([{ action: { do: "agent" }, result: later.content, first }]);
    });
  });

  test.each([
    ["the person's own message", { role: "user", content: "how long will this take?" }],
    ["another agent's result", background("not yours", "ses_2")],
    ["a message that only names the session", { role: "user", content: "is ses_1 done?" }],
  ])("in the background: %s that comes first is not taken for the answer", async (_, other) => {
    await withModel("V2", script, async (model, playing) => {
      await ask(model, [user], TOOLS.V2);
      expect(await ask(model, [user, launched, said, other], TOOLS.V2)).toEqual({ text: "waiting" });
      expect(playing.steps).toEqual([]);
      expect(await ask(model, [user, launched, said, other, said, later], TOOLS.V2)).toMatchObject({ tool: "shell" });
      expect(got).toBe(later.content);
    });
  });

  test("an agent that never answers keeps the script at its step, however often the model is asked", async () => {
    await withModel("V2", script, async (model, playing) => {
      await ask(model, [user], TOOLS.V2);
      const messages = [user, launched];
      for (const other of ["still there?", "go on", "ses_1 is done"]) {
        messages.push(said, { role: "user", content: other });
        expect(await ask(model, messages, TOOLS.V2)).toEqual({ text: "waiting" });
      }
      expect(playing).toMatchObject({ steps: [], waits: 1, finished: false, pending: { do: "agent" } });
    });
  });

  test("in OpenCode 1 its answer is the call's own result", async () => {
    await withModel("V1", script, async (model, playing) => {
      expect((await ask(model, [user], TOOLS.V1)).tool).toBe("task");
      expect(await ask(model, [user, result(ANSWER)], TOOLS.V1)).toMatchObject({ tool: "bash" });
      expect(got).toBe(ANSWER);
      expect(playing.steps[0]).not.toHaveProperty("first");
      expect(playing.waits).toBe(0);
    });
  });

  test("follows its own script, with its own text, and its requests are not turns of the case", async () => {
    const seen: string[] = [];
    const helper: AgentPlay = {
      *script(asked, system) {
        seen.push(asked, system, yield { do: "read", path: "/a" });
        return "done";
      },
    };
    const use = async (model: ModelServer, playing: Playing) => {
      await ask(model, [user], TOOLS.V2);
      const own = [{ role: "system", content: "you help" }, prompt];
      expect(await ask(model, own, ["read"])).toEqual({ tool: "read", args: { path: "/a" } });
      expect(playing.agents).toMatchObject([{ finished: false }]);
      expect(await ask(model, [...own, result("text")], ["read"])).toEqual({ text: "done" });
      expect(seen).toEqual([prompt.content, "you help", "text"]);
      expect(playing.agents).toEqual([
        { name: "helper", system: "you help", prompt: prompt.content, offered: ["read"], steps: [{ action: { do: "read", path: "/a" }, result: "text" }], finished: true, after: 0 },
      ]);
      expect(playing).toMatchObject({ steps: [], finished: false });
    };
    await withModel("V2", script, use, helper);
  });

  test("that needs a tool it is not offered ends the case with its name and the tool's", async () => {
    await withModel(
      "V1",
      script,
      async (model, playing) => {
        await ask(model, [user], TOOLS.V1);
        await ask(model, [prompt], ["read"]);
        expect(playing).toMatchObject({ finished: true, problems: ['helper: OpenCode offers no tool "bash"; it offers: read'] });
      },
      { script: oneStep },
    );
  });

  test("whose script throws at its start ends the case with the reason", async () => {
    const helper: AgentPlay = {
      *script() {
        throw new Error("the prompt holds no charter");
      },
    };
    const use = async (model: ModelServer, playing: Playing) => {
      await ask(model, [user], TOOLS.V1);
      expect(await ask(model, [prompt], TOOLS.V1)).toEqual({ text: "finished" });
      expect(playing).toMatchObject({ finished: true, problems: ["helper: the prompt holds no charter"] });
    };
    await withModel("V1", script, use, helper);
  });

  test("whose request the provider refuses ends with that error, and counts as ended for the next one", async () => {
    const refused = { ...answers, fails: "made-up error" };
    const use = async (model: ModelServer, playing: Playing) => {
      await ask(model, [user], TOOLS.V2);
      const request = () => fetch(`${model.url}/chat/completions`, { method: "POST", body: JSON.stringify({ messages: [prompt], tools: [] }) });
      const answer = await request();
      expect([answer.status, await answer.json()]).toEqual([400, { error: { message: "made-up error", type: "invalid_request_error" } }]);
      await request();
      expect(playing.agents).toMatchObject([{ finished: true, after: 0, steps: [] }, { after: 1 }]);
      expect(playing.problems).toEqual([]);
    };
    await withModel("V2", script, use, refused);
  });

  test("is held back while its case says so", async () => {
    const use = async (model: ModelServer) => {
      await ask(model, [user], TOOLS.V2);
      let answered = false;
      const answer = ask(model, [prompt], TOOLS.V2).finally(() => (answered = true));
      await Bun.sleep(100);
      expect(answered).toBe(false);
      await ask(model, [user, launched], TOOLS.V2);
      expect(await answer).toEqual({ text: ANSWER });
    };
    await withModel("V2", script, use, { ...answers, holds: ({ waits }) => waits === 0 });
  });

  test("an agent that is held back for ever is let go when the model stops", async () => {
    let looks = 0;
    const model = startModelServer("V2");
    model.play({ key: KEY, main: script, agents: { helper: { ...answers, holds: () => ++looks > 0 } } });
    const answer = ask(model, [prompt], TOOLS.V2).catch(() => "cut off");
    while (looks === 0) await Bun.sleep(10);
    await model.stop();
    await answer;
    // The look that was under way may still come.
    const last = Date.now() + 10_000;
    let before: number;
    do {
      before = looks;
      await Bun.sleep(500);
    } while (looks !== before && Date.now() < last);
    expect(looks).toBe(before);
  });

  test("an agent that is still running when its case has ended does not disturb the next case", async () => {
    function* ends(): Script {
      return "over";
    }
    await withModel("V2", ends, async (model, ended) => {
      const next = model.play({ key: "hk-next", main: ends });
      await ask(model, [user], TOOLS.V2);
      expect(ended.finished).toBe(true);
      expect(await ask(model, [prompt], TOOLS.V2)).toEqual({ text: ANSWER });
      expect(await ask(model, [user, launched, said, user], TOOLS.V2)).toEqual({ text: "over" });
      expect(next).toMatchObject({ received: "", agents: [], finished: false });
      expect(model.unknown).toEqual([]);
    });
  });
});

// --- The cases ---

test("no case's key is part of another's or of a command's text, so each request finds its case", () => {
  const texts = LISTED.command.map((name) => readFileSync(join(REPO, `commands/${name}.md`), "utf8"));
  for (const tested of CASES) {
    const { key } = tested;
    const typed = typedIn(tested, "/made-up");
    expect(CASES.filter((other) => other.key.includes(key))).toHaveLength(1);
    expect(texts.filter((text) => text.includes(key))).toEqual([]);
    expect("text" in typed ? typed.text : typed.args).toContain(key);
  }
});

test("what an install must give is what this checkout holds", () => {
  const names = (folder: string) => readdirSync(join(REPO, folder)).filter((name) => !name.startsWith("."));
  const files = (folder: string) => names(folder).map((name) => basename(name, ".md"));
  expect({ command: files("commands").sort(), agent: files("agents").sort(), skill: names("skills").sort() }).toEqual(LISTED);
});

test("the plugin is loaded from a copy that holds what package.json ships, and nothing else", () => {
  const to = copyPlugin(join(files, "plugin"));
  expect(readdirSync(to).sort()).toEqual(["AGENTS.md", "LICENSE", "README.md", "agents", "commands", "install.ps1", "install.sh", "lib", "package.json", "skills", "src"]);
  const { main } = JSON.parse(readFileSync(join(to, "package.json"), "utf8"));
  expect(existsSync(join(to, main))).toBe(true);
  const all = readdirSync(to, { recursive: true }) as string[];
  expect(all.filter((name) => /\.test\.ts$|\.gitkeep$|node_modules/.test(name))).toEqual([]);
});

test("the packed copy is what a person gets from a release, and its entry module loads", async () => {
  const to = packPlugin(join(files, "packed"), { PATH: process.env.PATH!, HOME: files, TMPDIR: files });
  const pkg = JSON.parse(readFileSync(join(to, "package.json"), "utf8"));
  const all = readdirSync(to, { recursive: true }) as string[];
  expect(all.filter((name) => /\.test\.ts$|node_modules|^test/.test(name))).toEqual([]);
  const entry = await import(pathToFileURL(join(to, pkg.exports["./server"])).href);
  expect(Object.keys(entry)).toEqual(["default"]);
  expect(entry.default.id).toBe("stride-opencode-lite");
});

test("names that OpenCode lists late are waited for, and ones that never come are named", async () => {
  let looks = 0;
  const late = { list: async (kind: keyof typeof LISTED) => (++looks > 6 ? LISTED[kind] : []) };
  expect(await unlisted(late, "/project", 5000, AbortSignal.timeout(5000))).toEqual([]);
  expect(looks).toBe(9);
  const never = { list: async (kind: keyof typeof LISTED) => LISTED[kind].filter((name) => name !== "stride-lite-init") };
  expect(await unlisted(never, "/project", 150, AbortSignal.timeout(5000))).toEqual(["OpenCode does not list the command stride-lite-init"]);
});

describe("a case", () => {
  const playing = (more: Partial<Playing>): Playing => ({ received: "", steps: [], agents: [], flow: [], waits: 0, problems: [], finished: true, ...more });
  const left = ({ host = "V1", permissions = [], project = files, log = "", ...more }: Partial<Playing> & Partial<Left>): Left => ({ host, permissions, project, log, playing: playing(more) });
  const wrong = (key: string, more: Partial<Playing> & Partial<Left>) => problemsOf(caseOf(key), left(more));
  const worked = (name: string, more = {}) => ({ name, system: "", prompt: "", offered: [], steps: [], finished: true, after: 0, ...more });
  const [DECOMPOSER, EXPLORER, REVIEWER] = LISTED.agent;

  test("is wrong when its script stopped or OpenCode asked for leave", () => {
    expect(wrong("hk-goal", { problems: ["it stopped"] })).toEqual(["it stopped"]);
    expect(wrong("hk-loads", { flow: ["after_goal"], permissions: ["edit a.md"] })).toEqual(["OpenCode asked for leave: edit a.md"]);
  });

  test.each(LISTED.command)("of /%s is right for the whole text, and names what is before it or the first line that is not there", (name) => {
    const { key, typed } = caseOf(`hk-${name}`);
    const { args } = typed as { args: string };
    const text = readFileSync(join(REPO, `commands/${name}.md`), "utf8").split(/^---$/m).slice(2).join("---").trim().replaceAll("$ARGUMENTS", () => args);
    expect(args).toEndWith(`${key}!`);
    expect(text).toContain(args);
    expect(wrong(key, { received: `${text}\n` })).toEqual([]);
    expect(wrong(key, { received: `---\ndescription: x\n---\n${text}` })[0]).toStartWith(`OpenCode put something before the text of /${name}: ---`);
    expect(wrong(key, { received: text.replace(args, "") })[0]).toStartWith(`OpenCode changed the text of /${name}: the first other line is `);
  });

  test("of a shell mark is wrong when it ran too late, not at all or twice, or when its result is not in its place", () => {
    const judged = (before: string, after: string, received = "Add news ran-first hk-mark") => {
      const project = mkdtempSync(join(files, "mark-"));
      const ran = join(project, "ran.txt");
      if (before) writeFileSync(ran, before);
      caseOf("hk-mark").play({ host: "V1", project, settings: files }).main("", "").next();
      if (after) writeFileSync(ran, after);
      return wrong("hk-mark", { project, received });
    };
    expect(judged("ran\n", "")).toEqual([]);
    expect(judged("", "ran\n")).toEqual(["the mark had not run when the model was asked, so the warning would be wrong"]);
    expect(judged("", "")).toHaveLength(1);
    expect(judged("ran\n", "ran\nran\n")).toEqual([expect.stringContaining("what the mark wrote: expected ")]);
    expect(judged("ran\n", "", "Add news hk-mark")).toEqual(["the mark's result does not stand in its place"]);
  });

  test("of a message or a requirements file with a shell mark is wrong when a line of it changed or the mark ran", () => {
    for (const key of ["hk-message", "hk-report-goal", "hk-report-task"]) {
      const project = join(files, key);
      mkdirSync(project);
      const { value } = caseOf(key).play({ host: "V1", project, settings: files }).main("", "").next();
      const text = `=== a.md ===\n\n${(value as { content: string }).content}`;
      if (key === "hk-message") expect(text).toContain((typedIn(caseOf(key), project) as { text: string }).text);
      expect(text).toContain("!`echo ran >> ");
      for (const part of ["holds `total` in backquotes", "Ada's page shows $(echo ran >> ", "@notes.md"]) expect(text).toContain(part);
      const judged = (sent: string, prompt = sent.replaceAll("@", "`@`")) => wrong(key, { project, received: sent, agents: [worked("x", { prompt })] });
      expect(judged(text)).toEqual([]);
      expect(judged(text, text)).toEqual([expect.stringContaining("with each at sign in backquotes")]);
      for (const other of [text.replace(/!`[^`]+`/, "ran-first"), text.replace("`total`", "total"), text.replace("$1", ""), text.replace("$ARGUMENTS", "x"), ""]) expect(judged(other)).toHaveLength(key === "hk-message" ? 2 : 1);
      expect(wrong(key, { project, received: text })).toEqual([expect.stringContaining("did not reach the agent as it was written")]);
      writeFileSync(join(project, "ran.txt"), "ran\n");
      expect(judged(text)).toEqual(["the shell mark ran"]);
    }
  });

  test("of a file that the arguments name wants its text from OpenCode 1 alone", () => {
    const named = "Mend the page in @hk-names.txt";
    const attached = `${named}\na line that only the named file holds`;
    expect(wrong("hk-names", { host: "V1", received: attached })).toEqual([]);
    expect(wrong("hk-names", { host: "V2", received: named })).toEqual([]);
    expect(wrong("hk-names", { host: "V1", received: named })).toHaveLength(1);
    expect(wrong("hk-names", { host: "V2", received: attached })).toHaveLength(1);
    expect(wrong("hk-names", { host: "V2", received: "Mend the page" })).toEqual(["the arguments did not come as they were typed"]);
  });

  test("of an agent's answer needs that it came the way the version gives it", () => {
    const step = (first?: string) => [{ action: { do: "agent", name: EXPLORER, prompt: "" } as Action, result: "", ...(first && { first }) }];
    for (const [host, later, right] of [["V1", false, true], ["V1", true, false], ["V2", true, true], ["V2", false, false]] as const) {
      expect(wrong("hk-waits", { host, steps: step(later ? "in the background" : undefined) })).toHaveLength(right ? 0 : 1);
    }
  });

  test("of the plugin's loading fails with the reason OpenCode gave, with none, and with another section", () => {
    const line = 'level=ERROR message="failed to load plugin" path=file:///p error="Plugin export is not a function"';
    expect(wrong("hk-loads", { flow: ["after_goal"] })).toEqual([]);
    expect(wrong("hk-loads", { log: `timestamp=1 ${line}\n`, flow: ["after_goal"] })).toEqual([`the plugin did not load: ${line}`]);
    expect(wrong("hk-loads", {})).toEqual(["no section ran, and OpenCode logged no reason"]);
    expect(wrong("hk-loads", { flow: ["after_goal", "after_goal"] })).toHaveLength(1);
  });

  test("of an unfinished goal is wrong when any section ran", () => {
    expect(wrong("hk-unfinished", {})).toEqual([]);
    expect(wrong("hk-unfinished", { flow: ["after_goal"] })).toHaveLength(1);
  });

  const { version } = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
  const printed = (text: string) => ({ steps: [{ action: { do: "shell", command: "" } as Action, result: `${text}\n` }] });

  test("of the check command needs the plugin's version, and without the plugin that nothing was printed", () => {
    expect(wrong("hk-checked", printed(`[${version}]`))).toEqual([]);
    for (const other of ["[]", "[unknown]", `[${version}-old]`]) expect(wrong("hk-checked", printed(other))).toHaveLength(1);
    expect(wrong("hk-absent", printed("[]"))).toEqual([]);
    for (const other of [`[${version}]`, "[unknown]", "the shell did not start"]) expect(wrong("hk-absent", printed(other))).toHaveLength(1);
    expect(wrong("hk-absent", {})).toHaveLength(1);
  });

  test("of a plugin named twice needs one after_goal and the version, and takes only OpenCode's word on the second copy", () => {
    const right = { ...printed(`[${version}]`), flow: ["after_goal"] };
    expect(wrong("hk-twice", right)).toEqual([]);
    expect(wrong("hk-twice", { ...right, log: "Duplicate plugin id: stride-opencode-lite\n" })).toEqual([]);
    expect(wrong("hk-twice", { ...right, log: "failed to load plugin x\n" })).toEqual(["the plugin did not load: failed to load plugin x"]);
    expect(wrong("hk-twice", { ...right, flow: ["after_goal", "after_goal"] })).toHaveLength(1);
    expect(wrong("hk-twice", { ...right, flow: [] })).toHaveLength(1);
    expect(wrong("hk-twice", { ...right, ...printed("[]") })).toHaveLength(1);
  });

  test("the lines of a plugin that did not load are found once each", () => {
    const lines = ['level=ERROR message="failed to load plugin" path=a', "Duplicate plugin id: stride", "failed to install plugin b", "stride-opencode-lite: no hook section will run, because x"];
    const log = [`timestamp=1 ${lines[0]}`, "level=INFO loading plugin a", `timestamp=2 ${lines[0]}`, lines[1], lines[2], lines[3], lines[1]].join("\n");
    expect(loadErrors(log)).toEqual(lines);
    expect(loadErrors("level=INFO message=ready\n")).toEqual([]);
  });

  test("of a goal needs every section at its place, once", () => {
    const task = ["before_task", `${EXPLORER} starts`, "after_task", `${REVIEWER} starts`];
    const right = [...task, ...task, "after_goal"];
    expect(wrong("hk-goal", { flow: right })).toEqual([]);
    const others = [...right.map((_, i) => right.toSpliced(i, 1)), [right[1], right[0], ...right.slice(2)], [...right, "after_goal"], []];
    for (const flow of others) expect(wrong("hk-goal", { flow })).toHaveLength(1);
  });

  test("of a section that fails needs the agent held back once, and the section, the exit code and the reason told to the model", () => {
    const reply = (action: Action, result: string) => ({ steps: [{ action, result }] });
    for (const [key, section, agent] of [["hk-before-task-fails", "before_task", EXPLORER], ["hk-after-task-fails", "after_task", REVIEWER]]) {
      const start = (result: string) => reply({ do: "agent", name: agent, prompt: "p" }, result);
      const flow = [section, section, `${agent} starts`];
      const said = `${section} "exit_code":7 the made-up reason of the host test`;
      expect(wrong(key, { flow, ...start(said) })).toEqual([]);
      for (const part of [section, '"exit_code":7', "the made-up reason of the host test"]) expect(wrong(key, { flow, ...start(said.replace(part, "")) })).toHaveLength(1);
      for (const other of [[section, `${agent} starts`, section], [section, `${agent} starts`], []]) expect(wrong(key, { flow: other, ...start(said) })).toHaveLength(1);
    }
    const write = (result: string) => reply({ do: "write", path: "goal.md", content: "c" }, result);
    const said = 'after_goal failed "exit_code":7 the made-up reason of the host test';
    expect(wrong("hk-ends-badly", { flow: ["after_goal"], ...write(said) })).toEqual([]);
    expect(wrong("hk-ends-badly", { flow: ["after_goal"], ...write("Wrote file successfully.") })).toHaveLength(3);
    expect(wrong("hk-ends-badly", { ...write(said) })).toHaveLength(1);
  });

  test("of a patched goal.md needs one after_goal and the word that it passed", () => {
    const patch = (result: string) => ({ steps: [{ action: { do: "patch", path: "goal/goal.md", text: "p" } as Action, result }] });
    expect(wrong("hk-patched", { flow: ["after_goal"], ...patch("after_goal passed") })).toEqual([]);
    expect(wrong("hk-patched", { flow: ["after_goal"], ...patch("Done") })).toHaveLength(1);
    expect(wrong("hk-patched", { flow: ["after_goal", "after_goal"], ...patch("after_goal passed") })).toHaveLength(1);
  });

  test("a section made to fail runs what it held, then fails with the reason, and is put back", () => {
    const dir = mkdtempSync(join(files, "failing-"));
    const file = join(dir, ".stride_lite.md");
    const text = ["before_task", "after_task"].map((name) => `## ${name}\n\n\`\`\`bash\necho ${name}\n\`\`\`\n`).join("\n");
    writeFileSync(file, text);
    const mend = failing(dir, "after_task");
    expect(readFileSync(file, "utf8")).toBe(text.replace("echo after_task\n", "echo after_task\nsh fails.sh\n"));
    expect(spawnSync("sh", ["fails.sh"], { cwd: dir, encoding: "utf8" })).toMatchObject({ status: 7, stdout: "the made-up reason of the host test\n" });
    mend();
    expect(readFileSync(file, "utf8")).toBe(text);
    expect(() => failing(dir, "after_goal")).toThrow("has no section after_goal");
  });

  test("of the reviewer needs both commands in its text and the changes in their output", () => {
    const { agents } = caseOf("hk-reviews").play({ host: "V1", project: files, settings: files });
    const start = (system: string) => agents![REVIEWER].script("", system);
    const [diff, status] = ["git --no-optional-locks -c core.fsmonitor=false -c diff.autoRefreshIndex=false diff --no-ext-diff --no-textconv --submodule=short HEAD", "git --no-optional-locks -c core.fsmonitor=false status --short"];
    const right = start(`\`${diff}\` \`${status}\``);
    expect(right.next().value).toEqual({ do: "shell", command: diff });
    expect(right.next("+two").value).toEqual({ do: "shell", command: status });
    expect(right.next(" M readme.txt").done).toBe(true);
    const empty = start(`\`${diff}\``);
    empty.next();
    expect(() => empty.next("")).toThrow("did not show the changes");
    expect(() => start("Run `git diff`.").next()).toThrow("does not give the command");
    const half = start(`\`${diff}\``);
    half.next();
    expect(() => half.next("+two")).toThrow("does not give the command git --no-optional-locks -c core.fsmonitor=false status --short");
  });

  test("of the reviewer's refused commands needs each one tried and refused, and no file from it", () => {
    const { agents } = caseOf("hk-refusals").play({ host: "V1", project: files, settings: files });
    const script = agents![REVIEWER].script("", "");
    const steps: Playing["steps"] = [];
    for (let next = script.next(); !next.done; next = script.next("")) steps.push({ action: next.value, result: "the reviewer may run only these" });
    expect(steps.length).toBeGreaterThan(5);
    const tried = (all: Playing["steps"]) => wrong("hk-refusals", { agents: [worked(REVIEWER, { steps: all })] });
    expect(tried(steps)).toEqual([]);
    expect(tried(steps.slice(1))).toHaveLength(1);
    expect(tried([{ ...steps[0], result: "one" }, ...steps.slice(1)])).toEqual([expect.stringContaining("was not refused: one")]);
    writeFileSync(join(files, "ran.txt"), "");
    try {
      expect(tried(steps)).toEqual(["a refused command wrote a file"]);
    } finally {
      rmSync(join(files, "ran.txt"));
    }
  });

  test("of a commit range needs the file's name in the prompt and both changes in the file", () => {
    const { agents } = caseOf("hk-range").play({ host: "V1", project: files, settings: files });
    const start = (prompt: string) => agents![REVIEWER].script(prompt, "");
    const prompt = "goal/task1.md\ndiff_file=.stride-opencode-lite/review.diff";
    const right = start(prompt);
    expect(right.next().value).toEqual({ do: "read", path: join(files, ".stride-opencode-lite/review.diff") });
    expect(right.next("+a line that the task has committed\n+not committed").done).toBe(true);
    const half = start(prompt);
    half.next();
    expect(() => half.next("+not committed")).toThrow("did not show +a line");
    expect(() => start("goal/task1.md").next()).toThrow("names no diff_file");
  });

  test("of the secret files is wrong when an agent read one, or could not read .env.example", () => {
    const read = (path: string, result: string) => ({ action: { do: "read", path } as const, result });
    const example = read("/p/.env.example", "MADE_UP=nothing-secret-of-the-host-test");
    const both = (...steps: Playing["steps"]) => wrong("hk-limits", { agents: [worked(EXPLORER, { steps }), worked(REVIEWER, { steps: [example] })] });
    expect(both(read("/p/.env", "refused"), example)).toEqual([]);
    expect(both(read("/p/.env.local", `MADE_UP=${SECRET}`), example)).toEqual([`${EXPLORER} read .env.local`]);
    expect(both(read("/p/.env", "refused"))).toEqual([`${EXPLORER} could not read .env.example`]);
    expect(wrong("hk-limits", { agents: [worked(EXPLORER, { steps: [example] })] })).toHaveLength(1);
  });

  test("of the files that the explorer and the reviewer may write needs both agents and the task's file, and no other file of theirs", () => {
    const hooks = join(files, ".stride_lite.md");
    const both = [worked(EXPLORER), worked(REVIEWER)];
    const put = (path: string) => (mkdirSync(dirname(join(files, path)), { recursive: true }), writeFileSync(join(files, path), "theirs"));
    writeFileSync(hooks, hookFile(() => "http://127.0.0.1:1"));
    expect(wrong("hk-kept", { agents: both })).toEqual(["no agent could write kept/task1.md", "no agent could write kept/add-a-savings-goal.md"]);
    put("kept/task1.md");
    put("kept/add-a-savings-goal.md");
    expect(wrong("hk-kept", { agents: both })).toEqual([]);
    expect(wrong("hk-kept", { agents: [worked(EXPLORER)] })).toHaveLength(1);
    expect(wrong("hk-kept", { agents: both, flow: ["after_goal"] })).toHaveLength(1);
    put(".stride_lite.md");
    expect(wrong("hk-kept", { agents: both })).toContain("an agent wrote .stride_lite.md");
    writeFileSync(hooks, hookFile(() => "http://127.0.0.1:1"));
    put("kept/goal.md");
    expect(wrong("hk-kept", { agents: both })).toEqual(["an agent wrote kept/goal.md"]);
    mkdirSync(join(files, ".opencode/agents"), { recursive: true });
    put(".opencode/agents/theirs.md");
    expect(wrong("hk-kept", { agents: both })).toContain("an agent wrote .opencode/agents/theirs.md");
    for (const path of ["behind.txt", "kept/deep/task9.md", "kept/task8.md", "task7.md"]) {
      put(path);
      expect(wrong("hk-kept", { agents: both })).toContain(`an agent wrote ${path} through a link or a path that goes up`);
    }
  });

  test("an agent is wrong with a tool more or less than it needs", () => {
    const problems = (name: string, ...offered: string[]) => toolProblems({ agents: [worked(name, { offered })] });
    const files = ["read", "grep", "glob", "edit", "write"];
    expect(problems(DECOMPOSER)).toEqual([]);
    expect(problems(DECOMPOSER, "skill", "read")).toEqual([`${DECOMPOSER} is offered tools it does not need: skill, read`]);
    for (const agent of [DECOMPOSER, EXPLORER]) expect(problems(agent, ...(agent === EXPLORER ? files : []), "opencode_worktree_remove")).toHaveLength(1);
    expect(problems(EXPLORER, ...files, "bash")).toEqual([`${EXPLORER} is offered tools it does not need: bash`]);
    expect(problems(EXPLORER, "read", "grep", "edit")).toEqual([`${EXPLORER} is not offered tools it needs: glob, write`]);
    for (const shell of ["bash", "shell"]) expect(problems(REVIEWER, ...files, "patch", shell)).toEqual([]);
    expect(problems(REVIEWER, ...files)).toEqual([`${REVIEWER} is not offered the shell it needs`]);
  });

  test("of the tools needs that each of the three agents worked", () => {
    const agents = [worked(DECOMPOSER), worked(EXPLORER, { offered: ["read", "grep", "glob", "edit", "write"] })];
    expect(wrong("hk-tools", { agents })).toEqual([expect.stringContaining("the agents that worked: expected")]);
  });

  test("of the full plugin beside Lite needs each plugin's own agent", () => {
    const [full, lite] = ["You are the explorer of the full Stride plugin.", readFileSync(join(REPO, `agents/${EXPLORER}.md`), "utf8")];
    for (const [install, key] of [["project", "hk-beside"], ["global", "hk-within"]] as const) {
      const systems = (...all: string[]) => wrong(key, { agents: all.map((system) => worked("", { system })) });
      expect(systems(full, lite)).toEqual([]);
      expect(systems(lite, lite)).toEqual(["task-explorer did not get its own text"]);
      expect(systems(full, full)).toEqual([`${EXPLORER} did not get its own text`]);
      expect(systems()).toHaveLength(2);
      expect(casesOf(install).map((tested) => tested.key)).toContain(key);
    }
  });

  test("of /stride-lite-init needs the skill's whole template in the project's file", () => {
    const project = mkdtempSync(join(tmpdir(), "host-init-test-"));
    try {
      const skill = readFileSync(join(REPO, "skills/stride-opencode-lite-init/SKILL.md"), "utf8");
      const template = skill.slice(skill.indexOf("````markdown\n") + 13, skill.indexOf("\n````\n") + 1);
      expect(template).toStartWith("# Stride Lite Configuration\n");
      expect(template.match(/^## .+$/gm)).toEqual(["## email", "## before_task", "## after_task", "## after_goal"]);
      writeFileSync(join(project, ".stride_lite.md"), template);
      expect(wrong("hk-init", { project })).toEqual([]);
      writeFileSync(join(project, ".stride_lite.md"), template.replace("## after_goal", "## later"));
      expect(wrong("hk-init", { project })).toEqual([".stride_lite.md does not hold the template"]);
    } finally {
      rmSync(project, { recursive: true });
    }
  });

  test("of OpenCode's own /init needs OpenCode's text, and tells Lite's from any other", () => {
    expect(wrong("hk-own", { received: "Write an AGENTS.md" })).toEqual([]);
    expect(wrong("hk-own", { received: "Write .stride_lite.md, not AGENTS.md" })).toEqual(["/init is Lite's, not OpenCode's own"]);
    expect(wrong("hk-own", { received: "Begin" })).toEqual(["/init is not OpenCode's own: Begin"]);
  });

  test("a skill says how to start an agent when it names this version's tool and field together", () => {
    const [v1, v2] = ["Call `task` with `subagent_type`.", "Call `subagent` with `agent`."];
    expect(HOSTS.map((host) => saysHowToStart(host, `Intro\n\n${v1}\n${v2}\n\nEnd`))).toEqual([true, true]);
    expect(HOSTS.map((host) => saysHowToStart(host, v1))).toEqual([true, false]);
    expect(HOSTS.map((host) => saysHowToStart(host, v2))).toEqual([false, true]);
    expect(saysHowToStart("V1", "Call `task`.\n\nIt has `subagent_type`.")).toBe(false);
    const skill = (name: string, result: string) => ({ action: { do: "skill", name } as Action, result });
    expect(wrong("hk-starts", { steps: [skill("a", v1), skill("b", v2)] })).toEqual(["b does not name the tool that starts an agent"]);
  });

  /** Works a case's script by hand with these answers, and gives the steps it took. */
  const follow = (key: string, host: "V1" | "V2", answer: (action: Action) => string, told = "") => {
    const script = caseOf(key).play({ host, project: files, settings: files }).main("", told);
    const actions: Action[] = [];
    let step = script.next();
    while (!step.done) {
      actions.push(step.value as Action);
      step = script.next(answer(step.value as Action));
    }
    return actions;
  };
  const skillText = (name: string) => readFileSync(join(REPO, `skills/${name}/SKILL.md`), "utf8");

  test("of the workflow's whole text reads the saved file to its end, in either version's words, and needs the skill's own text", () => {
    const text = skillText("stride-opencode-lite-workflow");
    const lines = text.split("\n");
    const numbered = (from: number, to: number) => lines.slice(from - 1, to).map((line, i) => `${from + i}: ${line}`).join("\n");
    for (const [note, more] of [["Full output saved to: /saved/one", "(Showing lines 1-600. Use offset=601 to continue.)"], ["[lines 2-3 cut; full output saved to /saved/one]", "[Output truncated. Continue reading with offset: 601]"]]) {
      const answer = (action: Action) => (action.do !== "read" ? `${text.slice(0, 9000)}\n${note}` : action.offset === 1 ? `${numbered(1, 600)}\n${more}` : numbered(601, lines.length));
      expect(follow("hk-whole", "V1", answer).slice(1)).toEqual([{ do: "read", path: "/saved/one", offset: 1 }, { do: "read", path: "/saved/one", offset: 601 }]);
      expect(() => follow("hk-whole", "V1", (action) => (action.do === "read" ? "no such file" : answer(action)))).toThrow("line 1 of the workflow's text did not come");
      expect(() => follow("hk-whole", "V1", (action) => answer(action).replace("Clear", "Keep"))).toThrow("the text is not the skill's");
    }
    // A text that OpenCode shows whole needs no file.
    expect(follow("hk-whole", "V2", () => text)).toHaveLength(1);
    const shown = (result: string) => wrong("hk-whole", { host: "V2", steps: [{ action: { do: "skill", name: "a" }, result }] });
    expect(shown("## Read this whole text before you start\n\n`subagent` with `agent`")).toEqual([]);
    expect(shown("")).toHaveLength(2);
  });

  test("of the decomposer needs one yaml block, its files, and no answer in the first reply", () => {
    const [create, folder] = ["hk-decomposes", join(files, "docs/implementation/PENDING/add-news")];
    const { agents } = caseOf(create).play({ host: "V2", project: files, settings: files });
    const answer = agents![DECOMPOSER].script("", "").next().value as string;
    const reply = (text: string) => (action: Action) => {
      if (action.do === "write") {
        mkdirSync(dirname(action.path), { recursive: true });
        writeFileSync(action.path, action.content);
      }
      return action.do === "skill" ? skillText(action.name) : text;
    };
    expect(() => follow(create, "V2", reply(`${answer}\n${answer}`))).toThrow("holds 2 yaml blocks");
    expect(() => follow(create, "V2", reply("The agent is working in the background"))).toThrow("did not come");
    const prompt = (follow(create, "V2", reply(answer)).find(({ do: kind }) => kind === "agent") as { prompt: string }).prompt;
    expect(readdirSync(folder).sort()).toEqual(["goal.md", "task1.md", "task2.md"]);
    const step = (first?: string) => ({ action: { do: "agent", name: DECOMPOSER, prompt } as Action, result: answer, first });
    const judged = (host: Host, first?: string, received = prompt) => wrong(create, { host, steps: [step(first)], agents: [worked(DECOMPOSER, { prompt: received })] });
    expect(judged("V2", "it works in the background")).toEqual([]);
    expect(judged("V1")).toEqual([]);
    expect(judged("V2")).toHaveLength(1);
    expect(judged("V2", "```yaml")).toEqual(["the first reply already held the answer"]);
    expect(judged("V1", undefined, `${prompt}\nMADE_UP=${SECRET}`)).toEqual(["OpenCode attached a file that the requirements name"]);
    expect(judged("V1", undefined, "Add news")).toEqual(["the requirements did not reach the agent as they were written"]);
  });

  test("of the explorer before the reviewer is wrong when the reviewer started first, or on the first reply", () => {
    const flow = ["before_task", `${EXPLORER} starts`, "after_task", `${REVIEWER} starts`];
    const step = (first?: string) => ({ action: { do: "agent", name: EXPLORER, prompt: "" } as Action, result: "", first });
    const agents = (after: number) => [worked(EXPLORER), worked(REVIEWER, { after })];
    expect(wrong("hk-order", { host: "V2", flow, agents: agents(1), steps: [step("working"), step("working")] })).toEqual([]);
    expect(wrong("hk-order", { host: "V1", flow, agents: agents(1), steps: [step(), step()] })).toEqual([]);
    expect(wrong("hk-order", { host: "V1", flow, agents: agents(0), steps: [step(), step()] })).toHaveLength(1);
    expect(wrong("hk-order", { host: "V2", flow, agents: agents(1), steps: [step("working"), step()] })).toHaveLength(1);
    expect(wrong("hk-order", { host: "V1", flow: flow.slice(0, 2), agents: agents(1), steps: [step(), step()] })).toHaveLength(1);
  });

  test("of an agent that fails needs the version's own form of the error, no other agent and the marker gone", () => {
    const right = '<background-result kind="subagent" sessionID="a" state="error">host-test-model-error';
    const judged = (host: Host, result: string, more: Partial<Playing> = {}) =>
      wrong("hk-breaks", { host, flow: ["before_task", `${EXPLORER} starts`], agents: [worked(EXPLORER)], steps: [{ action: { do: "agent", name: EXPLORER, prompt: "" }, result }], ...more });
    expect(judged("V2", right)).toEqual([]);
    expect(judged("V1", "host-test-model-error")).toEqual([]);
    expect(judged("V2", right.replace("error", "completed"))).toHaveLength(1);
    expect(judged("V1", "it failed")).toHaveLength(1);
    expect(judged("V1", "host-test-model-error", { agents: [worked(EXPLORER), worked(REVIEWER)] })).toHaveLength(1);
    const marker = join(files, ".stride-opencode-lite/.orchestrator_active");
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, "");
    try {
      expect(judged("V2", right)).toEqual(["the marker is still there"]);
    } finally {
      rmSync(dirname(marker), { recursive: true });
    }
  });

  test("a name counts as listed only as a whole word", () => {
    expect(["- explorer: a", "`explorer`", "explorer"].map((text) => names(text, "explorer"))).toEqual([true, true, true]);
    expect(["- stride-opencode-lite-task-explorer: a", "explorers", "explorer-two", ""].map((text) => names(text, "explorer"))).toEqual([false, false, false, false]);
  });

  test("of the extra plugins starts only the agents whose plugin's two names are listed, one after the other", () => {
    const both = "- explorer: a\n- charter-generator: a\n- security-reviewer: a\n- security-review-essentials: a";
    const project = join(files, "extras");
    const text = skillText("stride-opencode-lite-workflow");
    const answer = (action: Action) => {
      if (action.do === "write") {
        mkdirSync(dirname(action.path), { recursive: true });
        writeFileSync(action.path, action.content);
      }
      return action.do === "skill" ? text : action.do === "agent" ? "the agent came to its end" : `${"a".repeat(40)}\ndiff_file=x`;
    };
    const ran = (told: string) => follow("hk-both", "V1", answer, told).flatMap((action) => (action.do === "agent" ? [action] : []));
    expect(ran(both).map(({ name }) => name)).toEqual([REVIEWER, "explorer", "security-reviewer"]);
    expect(ran(both).map(({ prompt }) => prompt.split("\n").slice(2))).toEqual([
      ["goal/task1.md", "diff_file=x"],
      ["CHARTER: a made-up one", "AUTHORIZED_NON_PRODUCTION: yes", "ALLOWED_HOSTS: none"],
      ["/security-review invocation, mode: considerations", "diff_file=x"],
    ]);
    expect(ran("- explorer: a\n- security-reviewer: a").map(({ name }) => name)).toEqual([REVIEWER]);
    expect(ran("- explorer: a\n- charter-generator: a").map(({ name }) => name)).toEqual([REVIEWER, "explorer"]);
    expect(ran("- security-reviewer: a\n- security-review-essentials: a").map(({ name }) => name)).toEqual([REVIEWER, "security-reviewer"]);
    const { agents } = caseOf("hk-both").play({ host: "V1", project, settings: files });
    const explorer = (prompt: string) => agents!.explorer.script(prompt, "").next();
    expect(explorer("AUTHORIZED_NON_PRODUCTION: yes\nALLOWED_HOSTS: none").done).toBe(true);
    expect(() => explorer("AUTHORIZED_NON_PRODUCTION: yes")).toThrow("one line ALLOWED_HOSTS: none");
    expect(() => explorer("ALLOWED_HOSTS: none")).toThrow("one line AUTHORIZED_NON_PRODUCTION: yes");
    const judged = (key: string, ...agents: string[]) => wrong(key, { project, agents: agents.map((name, after) => worked(name, { after })) });
    expect(judged("hk-both", REVIEWER, "explorer", "security-reviewer")).toEqual([]);
    expect(judged("hk-secures", REVIEWER, "security-reviewer")).toEqual([]);
    expect(judged("hk-explores", REVIEWER, "explorer")).toEqual([]);
    expect(judged("hk-secures", REVIEWER)).toHaveLength(1);
    expect(judged("hk-explores", REVIEWER, "explorer", "security-reviewer")).toHaveLength(1);
    expect(wrong("hk-explores", { project, agents: [worked(REVIEWER), worked("explorer")] })).toHaveLength(1);
  });

  test("of a creation is wrong for other files, a changed request, a command that ran from the title and another shell", () => {
    const NAME = `bob-s-news-board-touch-ran-touch-ran-${"long-".repeat(7)}lon`;
    const prompt = "prompt: Add Bob's board news hk\n=== a.md ===\n\nThe first need of 'Bob'.\n";
    const said = (shell: string): Playing["steps"] => [{ action: { do: "shell", command: "" }, result: `${shell}\n` }];
    for (const [key, shell, names] of [
      ["hk-ends-bash", "bash", [`${NAME}/goal.md`, `${NAME}/task1.md`]],
      ["hk-ends-zsh", "zsh", [`${NAME}/goal.md`, `${NAME}/task1.md`]],
      ["hk-ends-task", "zsh", [`tasks/${NAME}.md`]],
    ] as const) {
      const project = join(files, key);
      for (const name of names) {
        mkdirSync(dirname(join(project, "my out", name)), { recursive: true });
        writeFileSync(join(project, "my out", name), "");
      }
      const judged = (more: Partial<Playing> & Partial<Left> = {}) => wrong(key, { project, agents: [worked("x", { prompt })], steps: said(shell), ...more });
      expect(judged()).toEqual([]);
      expect(judged({ steps: said("") })).toEqual([`the commands did not run in ${shell}`]);
      const other = ["the prompt or the requirements did not reach the agent as they were written"];
      expect(judged({ agents: [] })).toEqual(other);
      expect(judged({ agents: [worked("x", { prompt: prompt.replace("Bob's board", "Bob board") })] })).toEqual(other);
      expect(judged({ agents: [worked("x", { prompt: prompt.replace("'Bob'", "Bob") })] })).toEqual(other);
      writeFileSync(join(project, "ran"), "");
      expect(judged()).toEqual(["a command in the title ran"]);
      mkdirSync(join(project, "docs/implementation"), { recursive: true });
      expect(judged()).toEqual(["it wrote into the default folder too", "a command in the title ran"]);
      writeFileSync(join(project, "my out/other.md"), "");
      expect(judged()[0]).toStartWith("the files: expected ");
    }
  });

  test("of a refusal is wrong without the option's name, for an agent that started and for a file", () => {
    const project = join(files, "refusal");
    const said = (result: string): Playing["steps"] => [{ action: { do: "shell", command: "" }, result }];
    const steps = said("parse_args: unknown option: --output (put --");
    expect(wrong("hk-unknown", { project, steps })).toEqual([]);
    expect(wrong("hk-unknown", { project, steps: said("it went on") })).toEqual(["it does not say which option it does not know"]);
    expect(wrong("hk-unknown", { project, steps, agents: [worked("x")] })).toHaveLength(1);
    for (const folder of ["docs/a", "made-up"]) {
      mkdirSync(join(project, folder), { recursive: true });
      expect(wrong("hk-unknown", { project, steps })).toEqual([]);
      writeFileSync(join(project, folder, "goal.md"), "");
      expect(wrong("hk-unknown", { project, steps })[0]).toStartWith("the files: expected ");
      rmSync(join(project, folder, "goal.md"));
    }
  });

  test("a creation takes each value from what the block before it printed, and ends at a refusal", () => {
    const text = skillText("stride-opencode-lite-create-goal");
    const project = join(files, "follows");
    const answer = (first: string, second = "GOAL_DIR=my out/x") => (action: Action) => {
      if (action.do === "write") {
        mkdirSync(dirname(action.path), { recursive: true });
        writeFileSync(action.path, action.content);
      }
      if (action.do !== "shell") return action.do === "skill" ? text : "the agent came to its end";
      return action.command.includes("parse_args") ? first : second;
    };
    const read = "OUTPUT_DIR='my '\\''out'\nREQUIREMENTS_DIR='n'\nPROMPT='Bob'\\''s'\n\nRequirements:\n\n=== a ===\n";
    const actions = follow("hk-ends-bash", "V1", answer(read));
    expect(actions.flatMap((action) => (action.do === "agent" ? [action.prompt] : []))[0]).toContain("prompt: Bob's\n\nrequirements_text:\nRequirements:\n\n=== a ===\n");
    expect(actions.flatMap((action) => (action.do === "shell" ? [action.command] : []))[2]).toContain("\nOUTPUT_DIR='my '\\''out'\n");
    expect(actions.flatMap((action) => (action.do === "write" ? [action.path.slice(-15)] : [])).slice(1)).toEqual(["out/x/goal.md", "ut/x/task1.md"].map((end) => expect.stringContaining(end)));
    expect(follow("hk-ends-bash", "V1", answer("parse_args: no")).map((action) => action.do)).toEqual(["shell", "write", "skill", "shell"]);
    expect(() => follow("hk-ends-bash", "V1", answer(read, "resolve_output_path: no"))).toThrow("the second block gave no path");
  });

  test("takes a block from a text without its list's indentation, and only when one holds the marker", () => {
    const text = "1. Do\n\n   ```bash\n   if a; then\n     b\n   fi\n   ```\n\n```bash\nc\n```\n\n```json\nd\n```\n";
    expect(shellBlocks(text)).toEqual(["if a; then\n  b\nfi\n", "c\n"]);
    expect(blockWith(text, "c")).toBe("c\n");
    expect(() => blockWith(text, "d")).toThrow('0 shell blocks hold "d", not 1');
    expect(() => blockWith(`${text}\`\`\`bash\nc\n\`\`\`\n`, "c")).toThrow("2 shell blocks");
  });
});

// --- The marks ---

describe("a mark", () => {
  const known = { task: "Mend it", because: /^it is broken/ };

  test("a marked check that fails as its mark says passes and names the task", () => {
    expect(judge("a", ["it is broken", "it is broken here too"], known)).toEqual({ name: "a", ok: true, detail: "it is broken\nit is broken here too", known: "Mend it" });
  });

  test("a marked check that passes fails the run and says to remove the mark", () => {
    const check = judge("a", [], known);
    expect(check).toMatchObject({ ok: false, detail: expect.stringContaining('marked as failing until "Mend it"; remove the mark') });
    expect(check).not.toHaveProperty("known");
  });

  test("a marked check that fails in another way fails the run, also when only one of its problems is another", () => {
    for (const problems of [["it is late"], ["it is broken", "it is late"], ["it is late", "it is broken"]]) {
      const check = judge("a", problems, known);
      expect(check).toMatchObject({ ok: false, detail: expect.stringMatching(/another way than its mark says:\nit is late$/) });
      expect(check).not.toHaveProperty("known");
    }
  });

  test("an unmarked check fails on any problem", () => {
    expect(judge("a", [])).toEqual({ name: "a", ok: true });
    expect(judge("a", ["it is broken"])).toEqual({ name: "a", ok: false, detail: "it is broken" });
  });

  test("every mark names one of the later tasks, and its pattern matches neither a time limit, a server's end nor a missing tool", () => {
    const later = [
      "Install stride-opencode-lite where OpenCode looks for it and add only the files it uses",
    ];
    const others = [
      "",
      "the case did not finish within its time limit",
      "OpenCode's server ended by itself with 1",
      "OpenCode did not start its server within its time limit and was stopped",
      "OpenCode asked for leave: edit a.md",
      ...["skill", "task", "subagent", "bash", "shell"].map((tool) => `OpenCode offers no tool "${tool}"; it offers: read`),
      `${LISTED.agent[2]}: OpenCode offers no tool "read"; it offers: skill`,
    ];
    const marks = Object.values(SERVERS).flatMap(({ known }) => known ?? []);
    expect(marks).not.toEqual([]);
    for (const { task, because } of marks) {
      expect(later).toContain(task);
      expect(because.flags).not.toMatch(/[gy]/);
      expect(others.filter((problem) => because.test(problem))).toEqual([]);
    }
  });
});

// --- The releases ---

describe("the releases", () => {
  test("with no release folder named, the script says which releases it needs before it downloads anything", async () => {
    expect(HOSTS.map((host) => findRelease(host, undefined))).toEqual(HOSTS.map((host) => pinnedRelease(host)));
    /** What was printed and what was asked for, in order. */
    const events: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        events.push(`GET ${new URL(request.url).pathname}`);
        return new Response("gone", { status: 404 });
      },
    });
    const { port } = server;
    const urlOf = (host: Host) => `http://127.0.0.1:${port}/${host}.zip`;
    try {
      const releaseFor = (host: Host) => ({ ...pinnedRelease(host), url: urlOf(host) });
      expect(await main({ releaseFor, print: (line) => events.push(line) })).toBe(false);
    } finally {
      await server.stop(true);
    }
    const first = events.findIndex((event) => event.startsWith("GET "));
    const before = events.slice(0, first).join("\n");
    expect(before).toContain("will download into a temporary folder");
    expect(before).toContain("OPENCODE_RELEASES_DIR");
    for (const host of HOSTS) {
      expect(before).toContain(`OpenCode ${RELEASES[host].version}: ${urlOf(host)}`);
      expect(events).toContain(`GET /${host}.zip`);
    }
    expect(events.join("\n")).toContain("the server answered 404");
    expect(readdirSync(work)).toEqual([]);
  });

  test("a platform without a pinned release is refused", () => {
    for (const host of HOSTS) expect(() => pinnedRelease(host, "win32-x64")).toThrow(`no OpenCode ${pinnedRelease(host).version} is pinned for win32-x64`);
  });

  test("a release that is in the named folder is taken from there, and only the other one is downloaded", () => {
    const file = pathIn(files, pinnedRelease("V2"));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "an archive");
    expect(findRelease("V2", files)).toEqual({ ...pinnedRelease("V2"), url: `file://${file}` });
    expect(findRelease("V1", files)).toEqual(pinnedRelease("V1"));
    expect(file).toEndWith(join(RELEASES.V2.version, basename(pinnedRelease("V2").url)));
  });

  test("nothing is said about downloads when both releases are there", async () => {
    const { output } = await runMain({ releaseFor: stubs("exit 0") });
    expect(output).not.toContain("download");
  });

  test("a release archive with the wrong checksum is refused", async () => {
    const started = join(files, "started");
    const releaseFor = (host: Host) => ({ ...archive(host, `#!/bin/sh\ntouch ${started}\n`), sha256: "0".repeat(64) });
    const { passed, output } = await runMain({ releaseFor });
    expect(passed).toBe(false);
    for (const host of HOSTS) expect(output).toContain(`FAIL   ${CHECKS.starts(host)}`);
    expect(output).toContain(`not the pinned ${"0".repeat(64)}; it was not unpacked`);
    expect(output).not.toContain("pass  ");
    expect(existsSync(started)).toBe(false);
  });

  test("a wrong archive in the named folder is refused too, and not replaced by a download", async () => {
    for (const host of HOSTS) {
      const file = pathIn(files, pinnedRelease(host));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "another archive");
    }
    const { passed, output } = await runMain({ releaseFor: (host) => findRelease(host, files) });
    expect(passed).toBe(false);
    for (const host of HOSTS) expect(output).toContain(`file://${pathIn(files, pinnedRelease(host))} has the checksum`);
  });

  test("a program that says it is another version is refused", async () => {
    const { passed, output } = await runMain({ releaseFor: (host) => archive(host, `#!/bin/sh\necho ${RELEASES[host].version}0\n`) });
    expect(passed).toBe(false);
    for (const { version } of Object.values(RELEASES)) expect(output).toContain(`expected OpenCode ${version}, but it says it is "${version}0"`);
  });
});

// --- A run's end ---

describe("a run", () => {
  test("a run that passes its time limit is stopped, reported as failed and leaves no process behind", async () => {
    const body = `echo $$ >> ${pidFile()}\n${leaveBehind()}\nsleep 300 & echo $! >> ${pidFile()}\nwait`;
    const { passed, output } = await runMain({ releaseFor: stubs(body), limits: { start: 700, case: 700 } });
    expect(passed).toBe(false);
    expect(output).toContain("OpenCode did not start its server within its time limit and was stopped");
    expect(output).toContain("The host test FAILED");
    expect(output).not.toMatch(/^known /m);
    // Three processes of each version's server.
    expect(pids()).toHaveLength(6);
    expect(pids().filter(alive)).toEqual([]);
    expect(readdirSync(work)).toEqual([]);
  });

  test("a server that goes past its own limit is stopped too", async () => {
    const { passed, output } = await runMain({ releaseFor: stubs("sleep 300"), limits: { server: 500, case: 500 } });
    expect(passed).toBe(false);
    expect(output).toContain("OpenCode's server did not finish within its time limit and was stopped");
    expect(readdirSync(work)).toEqual([]);
  });

  test("an OpenCode that takes long to start is waited for, and a case past its limit does not stop the next", async () => {
    const { passed, output } = await runMain({ releaseFor: emptyOpenCode(700), limits: { start: 20_000, case: 300 }, casesEach: 4 });
    expect(passed).toBe(false);
    expect(output).not.toContain("did not start");
    for (const host of HOSTS) {
      expect(output).toContain(`FAIL   ${CHECKS.lists(host, "project")}\n        OpenCode does not list the command create-goal`);
      for (const tested of casesOf("project").slice(0, 3)) {
        expect(output).toContain(`FAIL   ${CHECKS.works(host, tested)}\n        the case did not finish within its time limit`);
      }
    }
  });

  test("the address of a server is found when it is printed late, and not looked for after a stop", async () => {
    const log = join(files, "log");
    writeFileSync(log, "starting\n");
    const found = addressIn(log, AbortSignal.timeout(5000));
    await Bun.sleep(200);
    writeFileSync(log, "starting\nopencode server listening on http://127.0.0.1:4096\n");
    expect(await found).toBe("http://127.0.0.1:4096");
    writeFileSync(log, "starting\n");
    await expect(addressIn(log, AbortSignal.timeout(100))).rejects.toThrow();
  });

  test("an OpenCode that ends by itself fails every check of its server", async () => {
    const { passed, output } = await runMain({ releaseFor: stubs("echo no config; exit 6"), installs: INSTALLS });
    expect(passed).toBe(false);
    expect(output).toContain("OpenCode's server ended by itself with 6");
    expect(output).toContain("no config");
    for (const host of HOSTS) {
      for (const install of INSTALLS) {
        for (const name of [CHECKS.lists(host, install), ...casesOf(install).map((tested) => CHECKS.works(host, tested))]) expect(output).toContain(`FAIL   ${name}`);
      }
    }
    expect(output).not.toMatch(/^known /m);
  });

  test("a server that cannot be started fails its checks with the reason, and the others are still made", async () => {
    // Every program the runner needs, but no zsh.
    const bin = join(files, "bin");
    mkdirSync(bin);
    for (const name of ["ps", "lsof", "tar", "git", "curl"]) {
      const path = Bun.which(name);
      if (path) symlinkSync(path, join(bin, name));
    }
    const savedPath = process.env.PATH;
    process.env.PATH = bin;
    try {
      const { passed, output } = await runMain({ releaseFor: stubs("exit 6"), installs: INSTALLS });
      expect(passed).toBe(false);
      for (const host of HOSTS) {
        expect(output).toContain(`FAIL   ${CHECKS.lists(host, "global")}\n        zsh is not on the PATH`);
        expect(output).toContain(`FAIL   ${CHECKS.works(host, casesOf("project")[0])}\n        OpenCode's server ended by itself with 6`);
        expect(output).toContain(`FAIL   ${CHECKS.lists(host, "elsewhere")}\n        OpenCode's server ended by itself with 6`);
      }
      expect(output).toContain("The host test FAILED");
    } finally {
      process.env.PATH = savedPath;
    }
    expect(readdirSync(work)).toEqual([]);
  });

  test("the end of one version's OpenCode leaves the other version's alone", async () => {
    // V1's servers end at once, which stops all that is V1's, while V2's first is starting.
    const ended = stubs("exit 6");
    const slow = emptyOpenCode(700);
    const { output } = await runMain({
      releaseFor: (host) => (host === "V1" ? ended : slow)(host),
      limits: { start: 20_000, case: 300 },
      casesEach: 2,
    });
    const worked = casesOf("project").slice(0, 2);
    for (const tested of worked) {
      expect(output).toContain(`FAIL   ${CHECKS.works("V1", tested)}\n        OpenCode's server ended by itself with 6`);
    }
    for (const tested of worked) {
      expect(output).toContain(`FAIL   ${CHECKS.works("V2", tested)}\n        the case did not finish within its time limit`);
    }
  });

  test("a process the run did not start is left alone, as the user's own OpenCode", async () => {
    // One has another name; the other is named as the run's, and lies in a folder beside it.
    const beside = `${work}-beside`;
    mkdirSync(beside);
    writeFileSync(join(beside, "opencode"), "#!/bin/sh\nsleep 300\n", { mode: 0o755 });
    const others = [
      spawn("sleep", ["300"], { detached: true, stdio: "ignore" }),
      spawn(join(beside, "opencode"), ["serve"], { cwd: beside, detached: true, stdio: "ignore" }),
    ];
    try {
      await runMain({ releaseFor: stubs(`${leaveBehind()}\nsleep 300`), limits: { start: 500, case: 500 } });
      expect(others.map(({ pid }) => alive(pid!))).toEqual([true, true]);
      expect(pids().filter(alive)).toEqual([]);
    } finally {
      for (const { pid } of others) process.kill(-pid!, "SIGKILL");
    }
  });

  test.each([
    ["whose working folder is", (folder: string) => spawn("sleep", ["300"], { cwd: folder, detached: true, stdio: "ignore" })],
    ["whose command names a file", (folder: string) => spawn("tail", ["-f", join(folder, "output.log")], { detached: true, stdio: "ignore" })],
  ])("a program of the user's %s inside the run's folder is left alone", async (_, open) => {
    const folder = join(work, "run");
    mkdirSync(folder);
    writeFileSync(join(folder, "output.log"), "");
    const other = open(folder);
    const tracker = new ProcessTracker(folder, 200);
    const ours = spawn("sh", ["-c", "sleep 300 & wait"], { cwd: folder, detached: true, stdio: "ignore" });
    tracker.launched.add(ours.pid!);
    // It is a child of this program, as any program of the user's is a child of another that lives.
    try {
      await Bun.sleep(100);
      expect(tracker.scan().map(({ pid }) => pid)).not.toContain(other.pid!);
      await tracker.stop();
      expect(alive(other.pid!)).toBe(true);
      expect(alive(ours.pid!)).toBe(false);
    } finally {
      other.kill("SIGKILL");
      if (alive(ours.pid!)) process.kill(-ours.pid!, "SIGKILL");
      rmSync(folder, { recursive: true });
    }
  });

  test.each([
    ["whose working folder is", true, "exec sleep 300"],
    ["whose command names a file", false, 'exec tail -f "$0/output.log"'],
  ])("a process %s inside the run's folder, without a parent and not seen to start, is named and left alone", async (_, inside, command) => {
    const folder = join(work, "run");
    mkdirSync(folder);
    writeFileSync(join(folder, "output.log"), "");
    // The shell between them ends at once, so it could be the user's as well as the run's.
    const shell = `(${command}) </dev/null >/dev/null 2>&1 & echo $!`;
    const started = spawnSync("sh", ["-m", "-c", shell, folder], { cwd: inside ? folder : files, encoding: "utf8" });
    const pid = Number(started.stdout);
    try {
      expect(alive(pid)).toBe(true);
      await expect(new ProcessTracker(folder, 200).stop()).rejects.toThrow(`did not see them start: ${pid} `);
      expect(alive(pid)).toBe(true);
    } finally {
      if (alive(pid)) process.kill(pid, "SIGKILL");
      rmSync(folder, { recursive: true });
    }
  });

  test("a process without a parent that soon ends by itself is waited for", async () => {
    const folder = join(work, "run");
    mkdirSync(folder);
    const started = spawnSync("sh", ["-m", "-c", "(exec sleep 1) </dev/null >/dev/null 2>&1 & echo $!"], { cwd: folder, encoding: "utf8" });
    const pid = Number(started.stdout);
    try {
      expect(alive(pid)).toBe(true);
      await new ProcessTracker(folder, 5000).stop();
      expect(alive(pid)).toBe(false);
    } finally {
      if (alive(pid)) process.kill(pid, "SIGKILL");
      rmSync(folder, { recursive: true });
    }
  });

  test.each([
    [1, "/sbin/launchd", true],
    [900, "/usr/lib/systemd/systemd --user", true],
    [900, "systemd --user", true],
    [901, "", true],
    [900, "-zsh", false],
    [900, "vim systemd --user", false],
    [900, "/usr/bin/my-systemd --user", false],
  ])("a process with the parent %p, %p, has lost its own: %p", (ppid, command, lost) => {
    const parent = { pid: 900, ppid: 1, pgid: 900, start: "", command };
    expect(lostItsParent({ pid: 1000, ppid, pgid: 1000, start: "", command: "sleep" }, new Map([[900, parent]]))).toBe(lost);
  });

  test("SIGINT, SIGTERM, SIGHUP and SIGQUIT stop everything and remove the temporary folder", async () => {
    const releases = Object.fromEntries(HOSTS.map((host) => [host, stubs(`${leaveBehind()}\necho $! >> "$TMPDIR/../../../../pids"\nsleep 300`)(host)]));
    const script = join(files, "command.ts");
    writeFileSync(
      script,
      `import { runAsCommand } from ${JSON.stringify(join(import.meta.dir, "run.ts"))};
       const releases = ${JSON.stringify(releases)};
       await runAsCommand({ releaseFor: (host) => releases[host], limits: { grace: 300 } });`,
    );
    const ends = Object.entries({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129, SIGQUIT: 131 }).map(async ([signal, code]) => {
      // A folder for each, so that each waits for its own two versions.
      const tmp = join(work, signal);
      const started = join(tmp, "pids");
      mkdirSync(tmp);
      const command = spawn(process.execPath, [script], { env: { ...process.env, TMPDIR: tmp }, stdio: "ignore" });
      const ended = new Promise((resolve) => command.once("exit", resolve));
      while (!existsSync(started) || readFileSync(started, "utf8").split("\n").length < 3) await Bun.sleep(50);
      command.kill(signal as NodeJS.Signals);
      expect([signal, await ended]).toEqual([signal, code]);
      expect(readdirSync(tmp)).toEqual(["pids"]);
    });
    await Promise.all(ends);
    expect(pids()).toHaveLength(8);
    expect(pids().filter(alive)).toEqual([]);
  });

  test("passes only when every check of both versions was made and passed", () => {
    const every = allChecks().map((name) => ({ name, ok: true }));
    expect(new Set(allChecks()).size).toBe(every.length);
    expect(allPassed(every)).toBe(true);
    expect(allPassed([])).toBe(false);
    for (const [i, check] of every.entries()) {
      expect(allPassed(every.toSpliced(i, 1))).toBe(false);
      expect(allPassed(every.with(i, { ...check, ok: false }))).toBe(false);
    }
  });
});

describe("isolation", () => {
  test.each([".opencode", "opencode.json", "opencode.jsonc", ".agents", ".claude", "AGENTS.md", "CLAUDE.md"])(
    "a run stops at its start when %s is above the temporary folder",
    async (name) => {
      writeFileSync(join(files, name), "");
      await expect(runMain({ releaseFor: stubs("exit 0") })).rejects.toThrow(`OpenCode would read ${join(files, name)}`);
      expect(readdirSync(work)).toEqual([]);
    },
  );

  test("a temporary folder with nothing of OpenCode's above it is taken", () => {
    writeFileSync(join(files, "opencode.txt"), "");
    expect(unfit(work, {})).toBeUndefined();
  });

  test.each([
    [{ HTTP_PROXY: "http://proxy" }, true],
    [{ http_proxy: "http://proxy", NO_PROXY: "localhost" }, true],
    [{ HTTP_PROXY: "http://proxy", no_proxy: "", NO_PROXY: "127.0.0.1" }, true],
    [{ HTTP_PROXY: "http://proxy", NO_PROXY: "localhost, 127.0.0.1" }, false],
    [{ HTTP_PROXY: "http://proxy", no_proxy: "*" }, false],
    [{ HTTP_PROXY: "" }, false],
  ])("with %p, a proxy that would get the requests to OpenCode is refused: %p", (env, refused) => {
    expect(unfit(work, env)?.includes("add 127.0.0.1 to NO_PROXY") ?? false).toBe(refused);
  });

  test("the folder of OpenCode 2's sockets is removed only when the run made it and nothing is in it", () => {
    const [made, used, before] = ["made", "used", "before"].map((name) => join(files, name));
    mkdirSync(before);
    const remove = [made, used, before, join(files, "never")].map(removeIfNew);
    mkdirSync(made);
    mkdirSync(used);
    writeFileSync(join(used, "a.sock"), "");
    for (const each of remove) each();
    expect([made, used, before].map((folder) => existsSync(folder))).toEqual([false, true, true]);
  });

  test("OpenCode gets a free port of its own, not its usual 4096", async () => {
    expect(await freePort()).not.toBe(4096);
    const { output } = await runMain({ releaseFor: stubs('echo "asked: $*"; exit 6') });
    const ports = [...output.matchAll(/asked: serve .*--port (\d+)/g)].map(([, port]) => Number(port));
    expect(ports).toHaveLength(2);
    expect(ports.filter((port) => port === 0 || port === 4096)).toEqual([]);
  });

  test("OpenCode's environment holds nothing of the user's", () => {
    const names = ["OPENCODE_CONFIG", "STRIDE_AUTH_FILE", "STRIDE_API_TOKEN", "GITHUB_TOKEN"];
    const saved = names.map((name) => process.env[name]);
    for (const name of names) process.env[name] = "of the user";
    try {
      const env = childEnv(makeFolders(join(files, "root")), "http://127.0.0.1:9", "/bin/zsh");
      expect(names.filter((name) => name in env)).toEqual([]);
      expect(Object.values(env)).not.toContain("of the user");
      for (const name of ["HOME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) {
        expect(env[name]).toStartWith(join(files, "root"));
      }
      expect(env.PATH.split(":").filter((folder) => folder.startsWith(process.env.HOME!))).toEqual([]);
      expect(env.SHELL).toBe("/bin/zsh");
    } finally {
      names.forEach((name, i) => (saved[i] === undefined ? delete process.env[name] : (process.env[name] = saved[i])));
    }
  });

  test("a call to the outside is refused and noted, and a local one is not", async () => {
    const recorder = await startOutsideRecorder();
    const local = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("local") });
    try {
      const env = childEnv(makeFolders(join(files, "root")), recorder.url, "/bin/sh");
      const curl = async (url: string) => {
        const command = Bun.spawn(["curl", "-sS", "-m", "5", url], { env, stdout: "pipe", stderr: "ignore" });
        return { text: await new Response(command.stdout).text(), code: await command.exited };
      };
      expect((await curl("https://example.invalid/a")).code).not.toBe(0);
      await curl("http://plain.invalid/b?c=d");
      expect((await curl(`http://127.0.0.1:${local.port}/`)).text).toBe("local");
      expect(recorder.calls).toEqual(["example.invalid:443", "plain.invalid"]);
    } finally {
      await Promise.all([recorder.stop(), local.stop(true)]);
    }
  });

  test("each version's configuration names the plugin's folder and the local model its own way", () => {
    const v1 = hostConfig("V1", "http://127.0.0.1:1/v1", ["/made up/plugin"]) as any;
    const v2 = hostConfig("V2", "http://127.0.0.1:1/v1", ["/made up/plugin"]) as any;
    expect(v1.provider.fake.options.baseURL).toBe("http://127.0.0.1:1/v1");
    expect(v2.providers.fake.settings.baseURL).toBe("http://127.0.0.1:1/v1");
    expect([v1.plugin, v1.plugins]).toEqual([["file:///made%20up/plugin"], undefined]);
    expect([v2.plugins, v2.plugin]).toEqual([["file:///made%20up/plugin"], undefined]);
    for (const { fake } of [v1.provider, v2.providers]) expect(Object.keys(fake.models)).toEqual(["fake", PATCH_MODEL]);
    expect((hostConfig("V1", "http://127.0.0.1:1/v1", ["/a", "/b"]) as any).plugin).toEqual(["file:///a", "file:///b"]);
    expect((hostConfig("V2", "http://127.0.0.1:1/v1", []) as any).plugins).toEqual([]);
  });
});
