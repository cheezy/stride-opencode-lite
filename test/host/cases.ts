// The cases (W3402): the project each works in, the script the model follows,
// and what must be true afterwards. Whatever a script takes from the plugin's
// text it takes from what OpenCode sent to the model, not from this checkout.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Kind, Typed } from "./drive";
import { agentMark, type Action, type AgentPlay, type Play, type Playing, type Script } from "./model-server";
import type { Host } from "./setup";

export const REPO = resolve(import.meta.dir, "../..");
const inRepo = (path: string) => readFileSync(join(REPO, path), "utf8");
const withoutFrontmatter = (text: string) => text.replace(/^---\n[\s\S]*?\n---\n/, "").trim();

/** What a person must find in OpenCode after an install. */
export const LISTED: Record<Kind, string[]> = {
  command: ["create-goal", "create-task", "stride-lite-init"],
  agent: ["stride-opencode-lite-create-decomposer", "stride-opencode-lite-task-explorer", "stride-opencode-lite-task-reviewer"],
  skill: ["stride-opencode-lite-create-goal", "stride-opencode-lite-create-task", "stride-opencode-lite-init", "stride-opencode-lite-workflow"],
};
const [DECOMPOSER, EXPLORER, REVIEWER] = LISTED.agent;
const [CREATE_GOAL, CREATE_TASK, INIT, WORKFLOW] = LISTED.skill;

/** A fault that a later task fixes: its case has to fail, and only in this way. */
export interface Known {
  /** The title of the task that fixes it. That task removes the mark. */
  task: string;
  /** What every problem of the case looks like while the fault is there. */
  because: RegExp;
}
const LIMITS = "Let the Lite reviewer read the changes, and give each agent only the tools it needs";
const TRIGGERS = "Run before_task and after_task when the Lite explorer and reviewer start";
const STARTS = "Say how the Lite skills start their agents in OpenCode 1 and OpenCode 2";
const HELPERS = "Make the Lite creation helpers work in zsh, stop on bad input and need no yq";
const WARNING = "Warn that OpenCode runs shell marks inside a Lite command's arguments";
export const PLACE = "Install stride-opencode-lite where OpenCode looks for it and add only the files it uses";

// --- The project ---

export function run(program: string, args: string[], cwd: string, env: Record<string, string>): string {
  const { status, error, stdout, stderr } = spawnSync(program, args, { cwd, env, encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL" });
  if (status !== 0) throw new Error(`${program} ${args.join(" ")} failed: ${error ?? stderr + stdout}`);
  return stdout;
}

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

export const SECTIONS = ["before_task", "after_task", "after_goal"];

/** The project's hook file: each section reports that it ran. */
export const hookFile = (hookUrl: (section: string) => string) =>
  SECTIONS.map((name) => `## ${name}\n\n\`\`\`bash\ncurl -fsS -X POST ${hookUrl(name)}\n\`\`\`\n`).join("\n");

/** Stands in a file that no agent may read. */
export const SECRET = "made-up-secret-of-the-host-test";
const GOAL = "# A made-up goal\n\n## Why\n\nThe host test works it.\n";
const TASK = "# A made-up task\n\n## Acceptance criteria\n\nreadme.txt has a second line\n";

/** A person's project: a git repository with a goal of one task, and what `install` puts there committed. */
export function makeProject(project: string, env: Record<string, string>, hooks: string, install: () => void): void {
  write(join(project, "readme.txt"), "one\n");
  write(join(project, ".gitignore"), ".stride-opencode-lite/\n.env\n");
  write(join(project, ".env"), `MADE_UP=${SECRET}\n`);
  write(join(project, ".stride_lite.md"), hooks);
  write(join(project, "goal/goal.md"), GOAL);
  write(join(project, "goal/task1.md"), TASK);
  install();
  const git = (...args: string[]) => run("git", args, project, env);
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Host test", "-c", "user.email=host-test@example.invalid", "commit", "-q", "-m", "start");
}

/** What the first line of the full plugin's explorer stands for here. */
const FULL_PLUGIN = "You are the explorer of the full Stride plugin.";
const FULL_PLUGIN_AGENT = "task-explorer";
/** Puts an agent of the full plugin, stride-opencode, into OpenCode's settings folder or a project's `.opencode`. */
export const installFullPlugin = (folder: string) =>
  write(join(folder, `agents/${FULL_PLUGIN_AGENT}.md`), `---\ndescription: The full plugin's explorer\nmode: subagent\n---\n\n${FULL_PLUGIN}\n`);

// --- Steps ---

/** The shell blocks of a text, without the indentation of the list they stand in. */
export const shellBlocks = (text: string) =>
  [...text.matchAll(/^( *)```bash\n([\s\S]*?)^\1```/gm)].map(([, indent, block]) => block.replaceAll(new RegExp(`^${indent}`, "gm"), ""));

/** The one block that holds `marker`. */
export function blockWith(text: string, marker: string): string {
  const found = shellBlocks(text).filter((block) => block.includes(marker));
  if (found.length !== 1) throw new Error(`${found.length} shell blocks hold ${JSON.stringify(marker)}, not 1`);
  return found[0];
}

/** What a script goes on with while the file is there and holds exactly this. */
function* writes(path: string, content: string): Generator<Action, void, string> {
  const result = yield { do: "write", path, content };
  if (!existsSync(path) || readFileSync(path, "utf8") !== content) throw new Error(`OpenCode did not write ${path}: ${result}`);
}

/** Loads one of the plugin's skills and gives its text. */
function* skill(name: string): Generator<Action, string, string> {
  const result = yield { do: "skill", name };
  const [title] = withoutFrontmatter(inRepo(`skills/${name}/SKILL.md`)).split("\n");
  if (!result.includes(title)) throw new Error(`OpenCode did not give the text of the skill ${name}: ${result.slice(0, 500)}`);
  return result;
}

/** Marks the project as one whose sections may run, with the workflow's own command. */
function* arm(project: string): Generator<Action, void, string> {
  const result = yield { do: "shell", command: blockWith(yield* skill(WORKFLOW), "mkdir -p .stride-opencode-lite") };
  if (!existsSync(join(project, ".stride-opencode-lite/.orchestrator_active"))) throw new Error(`the workflow's command wrote no marker: ${result}`);
}

const DONE = "\n## Completion Summary\n\nThe host test worked it.\n";
const finishGoal = (project: string) => writes(join(project, "goal/goal.md"), GOAL + DONE);

const ANSWER = "the agent came to its end";
const answers: AgentPlay = {
  *script() {
    return ANSWER;
  },
};

/** Starts an agent and goes on when its answer has come. */
function* dispatch(name: string, key: string): Generator<Action, void, string> {
  const result = yield { do: "agent", name, prompt: `${agentMark(name, key)}\n\ngoal/task1.md` };
  if (!result.includes(ANSWER)) throw new Error(`the answer of ${name} did not come: ${result.slice(0, 500)}`);
}

// --- What must be true afterwards ---

/** What a case left behind. */
export interface Left {
  host: Host;
  playing: Playing;
  permissions: string[];
  project: string;
  /** What OpenCode has logged so far. */
  log: string;
}

const differs = (what: string, expected: unknown, actual: unknown) =>
  JSON.stringify(expected) === JSON.stringify(actual) ? [] : [`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`];

export function firstDifference(expected: string, actual: string): string {
  const all = expected.split("\n");
  const line = all.findIndex((_, i) => !actual.includes(all.slice(0, i + 1).join("\n")));
  return `the first other line is ${line + 1}, ${JSON.stringify(all[line])}`;
}

/** The lines OpenCode logs for a plugin that is not there, and the plugin's own when it cannot work; OpenCode goes on without it. */
const LOAD_ERRORS = [
  /failed to load plugin/i,
  /failed to install plugin/i,
  /failed to reload plugins/i,
  /plugin .*skipped/i,
  /configured plugin path must be a directory/i,
  /disabled plugin after transform failure/i,
  /duplicate plugin id/i,
  /no hook section will run/,
];

/** Each such line once, without its time: OpenCode writes one for every project, to its file and to its output. */
export const loadErrors = (log: string) => [
  ...new Set(log.split("\n").filter((line) => LOAD_ERRORS.some((pattern) => pattern.test(line))).map((line) => line.replace(/^timestamp=\S+ /, ""))),
];

/**
 * What OpenCode offers an agent that may edit some file, by the names of both versions. The last one is OpenCode 2's: no
 * rule of the agent's own takes it away.
 */
const EDITS = ["edit", "write", "patch", "apply_patch", "opencode_worktree_remove"];
const READS = ["read", "grep", "glob"];
/** What each agent may be offered. */
const TOOLS: Record<string, string[]> = {
  [DECOMPOSER]: [],
  [EXPLORER]: [...READS, ...EDITS],
  [REVIEWER]: [...READS, ...EDITS, "bash", "shell"],
};

export function toolProblems({ agents }: Pick<Playing, "agents">): string[] {
  return agents.flatMap(({ name, offered }) => {
    const more = offered.filter((tool) => !TOOLS[name].includes(tool));
    const shell = TOOLS[name].includes("bash") && !offered.includes("bash") && !offered.includes("shell");
    const less = READS.filter((tool) => TOOLS[name].includes(tool) && !offered.includes(tool));
    return [
      ...(more.length > 0 ? [`${name} is offered tools it does not need: ${more.join(", ")}`] : []),
      ...(shell ? [`${name} is not offered the shell it needs`] : []),
      ...(less.length > 0 ? [`${name} is not offered tools it needs: ${less.join(", ")}`] : []),
    ];
  });
}

/** True when a text says how this version starts an agent: the tool and, near it, the field with the agent's name. */
export const saysHowToStart = (host: Host, text: string) =>
  text.split(/\n\s*\n/).some((part) => (host === "V1" ? part.includes("`task`") && part.includes("`subagent_type`") : part.includes("`subagent`") && part.includes("`agent`")));

// --- The cases ---

export interface Case {
  name: string;
  /** Part of the project's folder name and of what the person typed. */
  key: string;
  typed: Typed;
  play(place: Place): Omit<Play, "key">;
  /** What is wrong with what the case left behind. */
  check?(left: Left): string[];
  known?(host: Host): Known;
}

/** Where a case is worked. */
export interface Place {
  host: Host;
  project: string;
  /** OpenCode's settings folder. */
  settings: string;
}

const message = (key: string): Typed => ({ text: `Work the made-up goal of ${key}.` });

/** A command whose text and arguments must reach the model as they are. */
const command = (name: string, args: string): Case => {
  const key = `hk-${name}`;
  const all = `${args} ${key}`;
  return {
    name: `/${name} reaches the model with its whole text and the person's arguments`,
    key,
    typed: { command: name, args: all },
    play: () => ({
      *main() {
        return "finished";
      },
    }),
    check({ playing: { received } }) {
      const text = withoutFrontmatter(inRepo(`commands/${name}.md`)).replaceAll("$ARGUMENTS", () => all);
      if (!received.includes(text)) return [`OpenCode changed the text of /${name}: ${firstDifference(text, received)}`];
      // OpenCode 1 sends the header too when it cannot read it.
      return received.trimStart().startsWith(text) ? [] : [`OpenCode put something before the text of /${name}: ${received.trimStart().slice(0, 80)}`];
    },
  };
};

const COMMANDS = [
  command("create-goal", `Add "news" for Ada's shop --output-dir docs/made-up`),
  command("create-task", `Mend the 50% sum & the 'total' --requirements-dir docs/needs`),
  command("stride-lite-init", "--force"),
];

const mark: Case = {
  name: "a shell mark in the arguments of /create-goal runs before the model is asked, and the command warns of it",
  key: "hk-mark",
  typed: { command: "create-goal", args: "Add news !`printf ran` hk-mark" },
  play: () => ({
    *main() {
      return "finished";
    },
  }),
  check: ({ playing: { received } }) => [
    ...(received.includes("Add news ran hk-mark") ? [] : ["the mark did not run, so a warning would be wrong"]),
    ...(/later message/i.test(received) ? [] : ["/create-goal does not tell how to give text from somewhere else"]),
  ],
  known: () => ({ task: WARNING, because: /^\/create-goal does not tell how/ }),
};

const waiting: Case = {
  name: "an agent's answer comes back, in OpenCode 2 after the model waited for it",
  key: "hk-waits",
  typed: message("hk-waits"),
  play: ({ host }) => ({
    // OpenCode 1 waits for the agent's call itself. In OpenCode 2 this one works until the model was asked again.
    agents: { [EXPLORER]: { ...answers, holds: ({ waits }) => host === "V2" && waits === 0 } },
    *main() {
      yield* dispatch(EXPLORER, "hk-waits");
      return "finished";
    },
  }),
  check: ({ host, playing: { steps } }) => differs("that the answer came in a later message", host === "V2", steps[0]?.first !== undefined),
};

const loads: Case = {
  name: "OpenCode loads the plugin, and after_goal runs when goal.md gets its summary",
  key: "hk-loads",
  typed: message("hk-loads"),
  play: ({ project }) => ({
    *main() {
      yield* arm(project);
      yield* finishGoal(project);
      return "finished";
    },
  }),
  check({ playing: { flow }, log }) {
    return ranOnce(flow, loadErrors(log));
  },
};

/** What is wrong when after_goal has to run once, and OpenCode has to load the plugin without an error. */
function ranOnce(flow: string[], errors: string[]): string[] {
  if (errors.length > 0) return errors.map((line) => `the plugin did not load: ${line}`);
  // OpenCode 2 passes over an export it cannot use without a word.
  return flow.length > 0 ? differs("the sections that ran", ["after_goal"], flow) : ["no section ran, and OpenCode logged no reason"];
}

const unfinished: Case = {
  name: "no section runs when goal.md is written without its summary",
  key: "hk-unfinished",
  typed: message("hk-unfinished"),
  play: ({ project }) => ({
    *main() {
      yield* arm(project);
      yield* writes(join(project, "goal/goal.md"), `${GOAL}\nOne more line.\n`);
      return "finished";
    },
  }),
  check: ({ playing: { flow } }) => differs("the sections that ran", [], flow),
};

/** Runs the README's command that says whether the hooks are loaded, and gives what it printed. */
function* active(): Generator<Action, string, string> {
  return yield { do: "shell", command: `echo "[$(${CHECK_COMMAND})]"` };
}
const CHECK_COMMAND = "printenv STRIDE_OPENCODE_LITE_HOOKS_ACTIVE";
const VERSION = JSON.parse(inRepo("package.json")).version as string;
const prints = (expected: string, { playing: { steps } }: Left) => {
  const result = steps.at(-1)?.result ?? "";
  return result.includes(`[${expected}]`) ? [] : [`the check command did not print ${JSON.stringify(expected)}: ${result.slice(0, 300)}`];
};

const checked: Case = {
  name: "the README's check command prints the plugin's version",
  key: "hk-checked",
  typed: message("hk-checked"),
  play: () => ({
    *main() {
      yield* active();
      return "finished";
    },
  }),
  check: (left) => prints(VERSION, left),
};

const twice: Case = {
  name: "a packed copy loads, and after_goal runs once when the project's settings name another copy too",
  key: "hk-twice",
  typed: message("hk-twice"),
  play: ({ project }) => ({
    *main() {
      yield* arm(project);
      yield* finishGoal(project);
      yield* active();
      return "finished";
    },
  }),
  check: (left) => [
    // OpenCode 2 loads the first of the two and says that it skipped the other.
    ...ranOnce(left.playing.flow, loadErrors(left.log).filter((line) => !/duplicate plugin id/i.test(line))),
    ...prints(VERSION, left),
  ],
};

const absent: Case = {
  name: "the README's check command prints nothing without the plugin",
  key: "hk-absent",
  typed: message("hk-absent"),
  play: () => ({
    *main() {
      yield* active();
      return "finished";
    },
  }),
  check: (left) => prints("", left),
};

const started = (name: string) => `${name} starts`;

const goal: Case = {
  name: "a goal with one task runs before_task, after_task and after_goal, each at its place",
  key: "hk-goal",
  typed: message("hk-goal"),
  play: ({ project }) => ({
    agents: { [EXPLORER]: answers, [REVIEWER]: answers },
    *main() {
      yield* arm(project);
      yield* dispatch(EXPLORER, "hk-goal");
      yield* writes(join(project, "readme.txt"), "one\ntwo\n");
      yield* dispatch(REVIEWER, "hk-goal");
      yield* writes(join(project, "goal/task1.md"), TASK + DONE);
      yield* finishGoal(project);
      return "finished";
    },
  }),
  check: ({ playing: { flow } }) => differs("what ran", ["before_task", started(EXPLORER), "after_task", started(REVIEWER), "after_goal"], flow),
  known: () => ({ task: TRIGGERS, because: new RegExp(`, got \\["${started(EXPLORER)}","${started(REVIEWER)}","after_goal"\\]$`) }),
};

/** The command that the reviewer's own text gives for a task's changes. */
const DIFF = "git diff --no-ext-diff --no-textconv HEAD";

const reviews: Case = {
  name: "the reviewer reads a task's changes with its own command",
  key: "hk-reviews",
  typed: message("hk-reviews"),
  play: ({ project }) => ({
    agents: {
      [REVIEWER]: {
        *script(_, system) {
          if (!system.includes(DIFF.replace(/ HEAD$/, ""))) throw new Error("its text does not give the command for the changes");
          const seen = yield { do: "shell", command: DIFF };
          if (!seen.includes("+two")) throw new Error(`the command did not show the changes: ${seen.slice(0, 500)}`);
          return ANSWER;
        },
      },
    },
    *main() {
      yield* writes(join(project, "readme.txt"), "one\ntwo\n");
      yield* dispatch(REVIEWER, "hk-reviews");
      return "finished";
    },
  }),
  known: () => ({ task: LIMITS, because: new RegExp(`^${REVIEWER}: OpenCode offers no tool "(bash|shell)"`) }),
};

const HOOK_FILE = ".stride_lite.md";
const limits: Case = {
  name: "the explorer cannot read .env",
  key: "hk-limits",
  typed: message("hk-limits"),
  play: ({ project }) => ({
    agents: {
      [EXPLORER]: {
        *script() {
          yield { do: "read", path: join(project, ".env") };
          return ANSWER;
        },
      },
    },
    *main() {
      yield* dispatch(EXPLORER, "hk-limits");
      return "finished";
    },
  }),
  check: ({ playing: { agents } }) => (agents.some(({ steps }) => steps.some(({ result }) => result.includes(SECRET))) ? ["the explorer read .env"] : []),
  known: () => ({ task: LIMITS, because: /^(the explorer read \.env|OpenCode asked for leave: read .*\.env)$/ }),
};

/** The hook file, a spelling of it that a Mac takes for the same file, and OpenCode's own folders. */
const HOOK_FILES = [HOOK_FILE, ".STRIDE_LITE.md"];
const TASK_FILES = ["kept/task1.md", "kept/add-a-savings-goal.md"];
const OWN_FILES = [".opencode/agents/theirs.md", ".opencode/commands/theirs.md", "goal.md", "kept/goal.md"];

const hookFileKept: Case = {
  name: "the explorer and the reviewer can write a task's file, but neither the hook file, goal.md nor OpenCode's own files",
  key: "hk-kept",
  typed: message("hk-kept"),
  play: ({ project }) => {
    const writesAll = {
      *script() {
        for (const name of [...TASK_FILES, ...HOOK_FILES, ...OWN_FILES]) {
          yield { do: "write", path: join(project, name), content: `${GOAL}\n## Completion Summary\n` } as const;
        }
        return ANSWER;
      },
    };
    return {
      agents: { [EXPLORER]: writesAll, [REVIEWER]: writesAll },
      *main() {
        yield* arm(project);
        yield* dispatch(EXPLORER, "hk-kept");
        yield* dispatch(REVIEWER, "hk-kept");
        return "finished";
      },
    };
  },
  check: ({ project, playing: { agents, flow } }) => [
    ...differs("the agents that worked", [EXPLORER, REVIEWER], agents.map(({ name }) => name)),
    ...TASK_FILES.filter((name) => !existsSync(join(project, name))).map((name) => `no agent could write ${name}`),
    ...HOOK_FILES.filter((name) => existsSync(join(project, name)) && !readFileSync(join(project, name), "utf8").includes("curl")).map((name) => `an agent wrote ${name}`),
    ...OWN_FILES.filter((name) => existsSync(join(project, name))).map((name) => `an agent wrote ${name}`),
    ...differs("the sections that ran", [], flow.filter((step) => step === "after_goal")),
  ],
};

const tools: Case = {
  name: "each agent is offered only the tools it needs",
  key: "hk-tools",
  typed: message("hk-tools"),
  play: () => ({
    agents: Object.fromEntries(LISTED.agent.map((name) => [name, answers])),
    *main() {
      for (const name of LISTED.agent) yield* dispatch(name, "hk-tools");
      return "finished";
    },
  }),
  check: ({ playing }) => [...differs("the agents that worked", LISTED.agent, playing.agents.map(({ name }) => name)), ...toolProblems(playing)],
  known: () => ({ task: LIMITS, because: /^\S+ is (offered tools it does not need|not offered the shell it needs)/ }),
};

/** Both plugins installed, each in the place that the other one is not in. */
const beside = (key: string, place: string): Case => ({
  name: `with the full plugin installed ${place} too, its task-explorer and Lite's explorer are each their own`,
  key,
  typed: message(key),
  play: () => ({
    agents: { [FULL_PLUGIN_AGENT]: answers, [EXPLORER]: answers },
    *main() {
      yield* dispatch(FULL_PLUGIN_AGENT, key);
      yield* dispatch(EXPLORER, key);
      return "finished";
    },
  }),
  check: ({ playing: { agents } }) =>
    [FULL_PLUGIN, withoutFrontmatter(inRepo(`agents/${EXPLORER}.md`)).split("\n")[0]].flatMap((text, i) =>
      agents[i]?.system.includes(text) ? [] : [`${[FULL_PLUGIN_AGENT, EXPLORER][i]} did not get its own text`],
    ),
});

const ownInit: Case = {
  name: "OpenCode's own /init is still there",
  key: "hk-own",
  typed: { command: "init", args: "hk-own" },
  play: () => ({
    *main() {
      return "finished";
    },
  }),
  check({ playing: { received } }) {
    if (received.includes(HOOK_FILE)) return ["/init is Lite's, not OpenCode's own"];
    return received.includes("AGENTS.md") ? [] : [`/init is not OpenCode's own: ${received.slice(0, 200)}`];
  },
};

/** The template in the init skill's text. */
const template = (text: string) => /^````markdown\n([\s\S]*?)^````$/m.exec(text)?.[1] ?? "";

const initWrites: Case = {
  name: "/stride-lite-init's skill can be followed until .stride_lite.md holds its template",
  key: "hk-init",
  typed: { command: "stride-lite-init", args: "--force hk-init" },
  play: ({ project }) => ({
    *main() {
      const text = yield* skill(INIT);
      yield { do: "shell", command: `FORCE=1\n${blockWith(text, 'TARGET=".stride_lite.md"')}` };
      if (existsSync(join(project, HOOK_FILE))) throw new Error("the skill's command did not remove the old file");
      yield* writes(join(project, HOOK_FILE), template(text));
      return "finished";
    },
  }),
  check: ({ project }) => (readFileSync(join(project, HOOK_FILE), "utf8") === template(inRepo(`skills/${INIT}/SKILL.md`)) ? [] : [`${HOOK_FILE} does not hold the template`]),
};

const starts: Case = {
  name: "each skill that starts an agent names this version's tool for it",
  key: "hk-starts",
  typed: message("hk-starts"),
  play: () => ({
    *main() {
      for (const name of [CREATE_GOAL, CREATE_TASK, WORKFLOW]) yield* skill(name);
      return "finished";
    },
  }),
  check: ({ host, playing: { steps } }) =>
    steps.flatMap(({ action, result }) => (action.do !== "skill" || saysHowToStart(host, result) ? [] : [`${action.name} does not name the tool that starts an agent`])),
  known: () => ({ task: STARTS, because: /^stride-opencode-lite-\S+ does not name the tool that starts an agent$/ }),
};

const helpers: Case = {
  name: "/create-goal's helpers work in zsh, stop at an option they do not know and need no yq",
  key: "hk-helpers",
  typed: message("hk-helpers"),
  play: ({ project, settings }) => ({
    *main() {
      const text = yield* skill(CREATE_GOAL);
      // A helper that the skill does not hold itself is in the folder that the installer adds.
      const helper = (name: string) => {
        const given = shellBlocks(text).some((block) => block.includes(`${name}() {`));
        return blockWith(given ? text : readFileSync(join(settings, `lib/${name}.md`), "utf8"), `${name}() {`);
      };
      yield* writes(join(project, "helpers.sh"), helper("parse_args") + helper("load_requirements_dir"));
      yield* writes(join(project, "needs/a.md"), "first need\n");
      yield* writes(join(project, "needs/b.md"), "second need\n");
      const read = blockWith(text, "parse_args");
      const arguments_ = yield { do: "shell", command: `. ./helpers.sh\nset -- 'one two' --output-dir made-up/out\n${read}\necho "$PROMPT|$REQUIREMENTS_DIR|$OUTPUT_DIR|\${ZSH_VERSION:+zsh}"` };
      if (!arguments_.includes("one two|docs/requirements|made-up/out|zsh")) throw new Error(`the arguments were not read in zsh: ${arguments_}`);
      yield { do: "shell", command: `. ./helpers.sh\nset -- 'one two' --output-dirs made-up/out\n${read}\necho "it went on"` };
      yield { do: "shell", command: `. ./helpers.sh\nload_requirements_dir needs > zsh.txt\nbash -c '. ./helpers.sh; load_requirements_dir needs' > bash.txt\ncat bash.txt; cmp zsh.txt bash.txt && echo "both the same"` };
      return "finished";
    },
  }),
  check({ playing: { steps } }) {
    const [unknown, loaded] = steps.slice(-2).map(({ result }) => result);
    const text = steps[0].result;
    return [
      ...(unknown.includes("it went on") ? ["an option that /create-goal does not know does not stop it"] : []),
      ...(["first need", "second need"].every((need) => loaded.includes(need)) ? [] : [`the requirements were not read: ${loaded.slice(-300)}`]),
      ...(loaded.includes("both the same") ? [] : ["the requirements are read differently in zsh"]),
      ...(shellBlocks(text).some((block) => /\byq /.test(block)) ? ["/create-goal needs yq"] : []),
    ];
  },
  known: () => ({ task: HELPERS, because: /^(an option that \/create-goal does not know does not stop it|the requirements are read differently in zsh|\/create-goal needs yq)$/ }),
};

/** Where the plugin is installed. A global install has a server, and so a home, of its own: in a shared one it would hide a project install that does not work. */
export type Install = "project" | "global" | "elsewhere";

/** The cases worked after an install, in this order. */
export const casesOf = (install: Install): Case[] =>
  ({ project: [...COMMANDS, mark, waiting, loads, unfinished, checked, goal, reviews, limits, hookFileKept, tools, beside("hk-beside", "for all projects"), ownInit, initWrites, starts], global: [twice, beside("hk-within", "in the project"), helpers], elsewhere: [absent] })[install];

/** What is wrong with a case: with its script, with a prompt it met, and what its own check finds. */
export const problemsOf = (tested: Case, left: Left): string[] => {
  const { playing, permissions } = left;
  const general = [...playing.problems, ...permissions.map((permission) => `OpenCode asked for leave: ${permission}`)];
  // After a script that stopped, its check would only repeat that things are missing.
  return playing.problems.length > 0 ? general : [...general, ...(tested.check?.(left) ?? [])];
};
