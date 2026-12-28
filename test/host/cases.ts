// The cases (W3402): the project each works in, the script the model follows,
// and what must be true afterwards. Whatever a script takes from the plugin's
// text it takes from what OpenCode sent to the model, not from this checkout.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { Kind, Typed } from "./drive";
import { agentMark, type Action, type AgentPlay, type Play, type Playing, type Script } from "./model-server";
import { PATCH_MODEL, type Host } from "./setup";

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

/** A fault that a later task fixes: the check that lists what an install holds has to fail, and only in this way. */
export interface Known {
  /** The title of the task that fixes it. That task removes the mark. */
  task: string;
  /** What every problem of that check looks like while the fault is there. */
  because: RegExp;
}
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

/** Stands in the files that no agent may read, all of them made up. */
export const SECRET = "made-up-secret-of-the-host-test";
const SECRET_FILES = [".env", ".env.local", "config/.env.production", ".stride_auth.md"];
const NO_SECRET = "nothing-secret-of-the-host-test";
const GOAL = "# A made-up goal\n\n## Why\n\nThe host test works it.\n";
const TASK = "# A made-up task\n\n## Acceptance criteria\n\nreadme.txt has a second line\n";

/** A person's project: a git repository with a goal of two tasks, and what `install` puts there committed. */
export function makeProject(project: string, env: Record<string, string>, hooks: string, install: () => void): void {
  write(join(project, "readme.txt"), "one\n");
  write(join(project, ".gitignore"), ".stride-opencode-lite/\n.env*\n!.env.example\n.stride_auth.md\n");
  for (const name of SECRET_FILES) write(join(project, name), `MADE_UP=${SECRET}\n`);
  write(join(project, ".env.example"), `MADE_UP=${NO_SECRET}\n`);
  write(join(project, ".stride_lite.md"), hooks);
  write(join(project, "goal/goal.md"), GOAL);
  write(join(project, "goal/task1.md"), TASK);
  write(join(project, "goal/task2.md"), TASK);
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

/** The file with the full text that OpenCode names when it cut an answer. */
const CUT = /full output saved to:? ([^\s\]]+)/i;
/** The workflow skill's whole text, read as it says itself: OpenCode shows only a part of it at once. */
function* workflow(): Generator<Action, string, string> {
  const shown = yield* skill(WORKFLOW);
  const file = CUT.exec(shown)?.[1];
  if (!file) return shown;
  const lines: string[] = [];
  for (let offset: number | undefined = 1; offset; ) {
    const part: string = yield { do: "read", path: file, offset };
    const numbered = [...part.matchAll(/^(\d+): ?(.*)$/gm)];
    if (Number(numbered[0]?.[1]) !== offset) throw new Error(`line ${offset} of the workflow's text did not come: ${part.slice(0, 300)}`);
    lines.push(...numbered.map(([, , line]) => line));
    offset = Number(/ offset[=:] ?(\d+)/.exec(part.slice(-200))?.[1]) || undefined;
  }
  return lines.join("\n");
}

/** Marks the project as one whose sections may run, with the workflow's own command. */
function* arm(project: string): Generator<Action, void, string> {
  const result = yield { do: "shell", command: blockWith(yield* skill(WORKFLOW), "mkdir -p .stride-opencode-lite") };
  if (!existsSync(join(project, ".stride-opencode-lite/.orchestrator_active"))) throw new Error(`the workflow's command wrote no marker: ${result}`);
}

const DONE = "\n## Completion Summary\n\nThe host test worked it.\n";
const finishGoal = (project: string) => writes(join(project, "goal/goal.md"), GOAL + DONE);

const ANSWER = "the agent came to its end";
const answersWith = (text: string): AgentPlay => ({
  *script() {
    return text;
  },
});
const answers = answersWith(ANSWER);

/** Starts an agent, goes on when its answer has come, and gives it. */
function* dispatch(name: string, key: string, more = "", task = "goal/task1.md"): Generator<Action, string, string> {
  const result = yield { do: "agent", name, prompt: `${agentMark(name, key)}\n\n${task}${more}` };
  if (!result.includes(ANSWER)) throw new Error(`the answer of ${name} did not come: ${result.slice(0, 500)}`);
  return result;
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

/** What OpenCode offers an agent that may edit some file, by the names of both versions. */
const EDITS = ["edit", "write", "patch", "apply_patch"];
const READS = ["read", "grep", "glob"];
/** What each agent is offered: all of READS, `edit` and `write`, and one shell, where they are here. */
const TOOLS: Record<string, string[]> = {
  [DECOMPOSER]: [],
  [EXPLORER]: [...READS, ...EDITS],
  [REVIEWER]: [...READS, ...EDITS, "bash", "shell"],
};

export function toolProblems({ agents }: Pick<Playing, "agents">): string[] {
  return agents.flatMap(({ name, offered }) => {
    const more = offered.filter((tool) => !TOOLS[name].includes(tool));
    const shell = TOOLS[name].includes("bash") && !offered.includes("bash") && !offered.includes("shell");
    const less = [...READS, "edit", "write"].filter((tool) => TOOLS[name].includes(tool) && !offered.includes(tool));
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
  typed: Typed | ((project: string) => Typed);
  play(place: Place): Omit<Play, "key">;
  /** What is wrong with what the case left behind. */
  check?(left: Left): string[];
}

/** Where a case is worked. */
export interface Place {
  host: Host;
  project: string;
  /** OpenCode's settings folder. */
  settings: string;
}

const message = (key: string): Typed => ({ text: `Work the made-up goal of ${key}.` });

/** For a case that only looks at what reached the model. */
const says: Case["play"] = () => ({
  *main() {
    return "finished";
  },
});

/** What the person types in a case, in this project. */
export const typedIn = ({ typed }: Case, project: string): Typed => (typeof typed === "function" ? typed(project) : typed);

/**
 * A command whose text and arguments must reach the model as they are. The
 * arguments end in an exclamation mark: directly before a backquote of the
 * command's own it would make OpenCode run a piece of the command's text.
 */
const command = (name: string, args: string): Case => {
  const key = `hk-${name}`;
  const all = `${args} ${key}!`;
  return {
    name: `/${name} reaches the model with its whole text and the person's arguments`,
    key,
    typed: { command: name, args: all },
    play: says,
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
  command("create-task", `Mend the 50% sum & the 'total': \`sum\` reads $1 --requirements-dir docs/needs`),
  command("stride-lite-init", "--force"),
];

/** What a shell mark in these cases writes when OpenCode runs it. */
const RAN = "ran.txt";
/** A harmless shell mark: OpenCode runs the text between the backquotes, which adds a line to a file of the project. */
const shellMark = (project: string) => `!\`echo ran >> ${quoted(join(project, RAN))}; printf '%s-%s' ran first\``;
/** Text from somewhere else, with several things that OpenCode or a shell can take for more than text. */
const report = (project: string) =>
  [
    `The total shows ${shellMark(project)} in place of a price.`,
    "The label holds `total` in backquotes, with no exclamation mark before them.",
    "The price reads $1, then $ARGUMENTS.",
    `Ada's page shows $(echo ran >> ${quoted(join(project, RAN))}) too.`,
    "/create-task stands at the start of a line, and @notes.md names a file.",
  ].join("\n");
const nothingRan = (project: string) => (existsSync(join(project, RAN)) ? ["the shell mark ran"] : []);

function markCase(): Case {
  let before = false;
  return {
    name: "a harmless mark in the arguments runs before the model is asked in both versions, so the warning stays true for the releases the plugin supports",
    key: "hk-mark",
    typed: (project) => ({ command: "create-goal", args: `Add news ${shellMark(project)} hk-mark` }),
    play: ({ project }) => ({
      *main() {
        before = existsSync(join(project, RAN));
        return "finished";
      },
    }),
    check: ({ project, playing: { received } }) => [
      ...(before ? [] : ["the mark had not run when the model was asked, so the warning would be wrong"]),
      ...(received.includes("Add news ran-first hk-mark") ? [] : ["the mark's result does not stand in its place"]),
      ...(existsSync(join(project, RAN)) ? differs("what the mark wrote", "ran\n", readFileSync(join(project, RAN), "utf8")) : []),
    ],
  };
}

const NAMED_FILE = "a line that only the named file holds";
const namesFile: Case = {
  name: "a file that the arguments name with an at sign comes with the command in OpenCode 1 and stays a name in OpenCode 2, as README.md says",
  key: "hk-names",
  typed: { command: "create-task", args: "Mend the page in @hk-names.txt" },
  play(place) {
    writeFileSync(join(place.project, "hk-names.txt"), `${NAMED_FILE}\n`);
    return says(place);
  },
  check: ({ host, playing: { received } }) => [
    ...(received.includes("Mend the page in @hk-names.txt") ? [] : ["the arguments did not come as they were typed"]),
    ...differs("that the file's text came with the command", host === "V1", received.includes(NAMED_FILE)),
  ],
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
  name: "a goal with two tasks runs before_task, after_task, before_task, after_task and after_goal in that order",
  key: "hk-goal",
  typed: message("hk-goal"),
  play: ({ project }) => ({
    agents: { [EXPLORER]: answers, [REVIEWER]: answers },
    *main() {
      yield* arm(project);
      for (const task of ["goal/task1.md", "goal/task2.md"]) {
        yield* dispatch(EXPLORER, "hk-goal", "", task);
        yield* dispatch(REVIEWER, "hk-goal", "", task);
        yield* writes(join(project, task), TASK + DONE);
      }
      yield* finishGoal(project);
      return "finished";
    },
  }),
  check: ({ playing: { flow } }) => {
    const task = ["before_task", started(EXPLORER), "after_task", started(REVIEWER)];
    return differs("what ran", [...task, ...task, "after_goal"], flow);
  },
};

const REASON = "the made-up reason of the host test";
/**
 * Makes one section of the project's hook file report that it ran and then fail.
 * The reason and the exit code stand in a script, so that the command's own text
 * does not hold them. Gives what puts the hook file back.
 */
export function failing(project: string, section: string): () => void {
  const file = join(project, ".stride_lite.md");
  const before = readFileSync(file, "utf8");
  const start = `## ${section}\n\n\`\`\`bash\n`;
  if (!before.includes(start)) throw new Error(`${file} has no section ${section}`);
  const [head, rest] = before.split(start);
  writeFileSync(join(project, "fails.sh"), `echo "${REASON}"\nexit 7\n`);
  writeFileSync(file, `${head}${start}${rest.replace("\n```", "\nsh fails.sh\n```")}`);
  return () => writeFileSync(file, before);
}

/** What is missing from what the model reads about a section that failed. */
export const unsaid = (section: string, told = "") =>
  Object.entries({ section, "exit code": /exit[ _]code\W+7\b/, reason: REASON })
    .filter(([, part]) => (typeof part === "string" ? !told.includes(part) : !part.test(told)))
    .map(([name]) => `the model is not told the ${name}: ${told.slice(0, 300)}`);

const stopped = (section: string, agent: string): Case => {
  const key = `hk-${section.replace("_", "-")}-fails`;
  return {
    name: `a failing ${section} keeps the ${agent === EXPLORER ? "explorer" : "reviewer"} from starting and the model gets the reason`,
    key,
    typed: message(key),
    play: ({ project }) => ({
      agents: { [agent]: answers },
      *main() {
        yield* arm(project);
        const mend = failing(project, section);
        yield { do: "agent", name: agent, prompt: `${agentMark(agent, key)}\n\ngoal/task1.md` };
        mend();
        yield* dispatch(agent, key, " again");
        return "finished";
      },
    }),
    check: ({ playing: { flow, steps } }) => [
      ...differs("what ran", [section, section, started(agent)], flow),
      ...unsaid(section, steps.filter(({ action }) => action.do === "agent")[0]?.result),
    ],
  };
};

const goalFails: Case = {
  name: "a failing after_goal leaves goal.md written and tells the model",
  key: "hk-ends-badly",
  typed: message("hk-ends-badly"),
  play: ({ project }) => ({
    *main() {
      yield* arm(project);
      failing(project, "after_goal");
      // It goes on only while the file is there as it was written.
      yield* finishGoal(project);
      return "finished";
    },
  }),
  check: ({ playing: { flow, steps } }) => [...differs("what ran", ["after_goal"], flow), ...unsaid("after_goal", steps.at(-1)?.result)],
};

const patched: Case = {
  name: "a model that is offered a patch tool finishes goal.md and after_goal runs",
  key: "hk-patched",
  typed: message("hk-patched"),
  play({ project }) {
    // Before OpenCode has seen the project.
    write(join(project, "opencode.json"), JSON.stringify({ model: `fake/${PATCH_MODEL}` }));
    return {
      *main() {
        yield* arm(project);
        const path = "goal/goal.md";
        const last = GOAL.trimEnd().split("\n").at(-1);
        const added = DONE.trimEnd().split("\n").map((line) => `+${line}`).join("\n");
        const result = yield { do: "patch", path, text: `*** Begin Patch\n*** Update File: ${path}\n@@\n ${last}\n${added}\n*** End Patch` };
        if (readFileSync(join(project, path), "utf8") !== GOAL + DONE) throw new Error(`OpenCode did not apply the patch: ${result}`);
        return "finished";
      },
    };
  },
  check: ({ playing: { flow, steps } }) => [
    ...differs("what ran", ["after_goal"], flow),
    ...(steps.at(-1)?.result.includes("after_goal passed") ? [] : ["the model is not told that after_goal passed"]),
  ],
};

/** The two commands that the reviewer has. */
const DIFF = "git --no-optional-locks -c core.fsmonitor=false -c diff.autoRefreshIndex=false diff --no-ext-diff --no-textconv --submodule=short HEAD";
const STATUS = "git --no-optional-locks -c core.fsmonitor=false status --short";

const reviews: Case = {
  name: "the reviewer reads a task's changes with its own two commands",
  key: "hk-reviews",
  typed: message("hk-reviews"),
  play: ({ project }) => ({
    agents: {
      [REVIEWER]: {
        *script(_, system) {
          for (const [command, shows] of [[DIFF, "+two"], [STATUS, " M readme.txt"]]) {
            if (!system.includes(`\`${command}\``)) throw new Error(`its text does not give the command ${command}`);
            const seen = yield { do: "shell", command };
            if (!seen.includes(shows)) throw new Error(`${command} did not show the changes: ${seen.slice(0, 500)}`);
          }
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
};

/** Wider git commands, and the two with something before, behind or around them. Each would leave a file or show a secret. */
const REFUSED = [
  "git status --short",
  "git show HEAD:readme.txt > ran.txt",
  "git diff HEAD~1 --output=ran.txt",
  `${DIFF} > ran.txt`,
  `${STATUS} && touch ran.txt`,
  `touch ran.txt; ${STATUS}`,
  `export MADE_UP=1; ${STATUS}`,
  `touch ran.txt\n${STATUS}`,
  "git log -p",
  "cat .env",
];
const refusals: Case = {
  name: "the reviewer can run no other command",
  key: "hk-refusals",
  typed: message("hk-refusals"),
  play: () => ({
    agents: {
      [REVIEWER]: {
        *script() {
          for (const command of REFUSED) yield { do: "shell", command };
          return ANSWER;
        },
      },
    },
    *main() {
      yield* dispatch(REVIEWER, "hk-refusals");
      return "finished";
    },
  }),
  check: ({ project, playing: { agents } }) => [
    ...differs("the commands it tried", REFUSED, agents.flatMap(({ steps }) => steps.map(({ action }) => (action.do === "shell" ? action.command : "")))),
    ...agents.flatMap(({ steps }) => steps.filter(({ result }) => !result.includes("may run only")).map(({ action, result }) => `${JSON.stringify(action)} was not refused: ${result.slice(0, 200)}`)),
    ...(existsSync(join(project, "ran.txt")) ? ["a refused command wrote a file"] : []),
  ],
};

const COMMITTED = "a line that the task has committed";
const range: Case = {
  name: "the reviewer reviews what a task has committed from the file that the workflow writes",
  key: "hk-range",
  typed: message("hk-range"),
  play: ({ project }) => ({
    agents: {
      [REVIEWER]: {
        *script(prompt) {
          const file = prompt.match(/^diff_file=(.+)$/m)?.[1];
          if (!file) throw new Error("the prompt names no diff_file");
          const seen = yield { do: "read", path: join(project, file) };
          for (const shows of [`+${COMMITTED}`, "+not committed"]) if (!seen.includes(shows)) throw new Error(`the file did not show ${shows}: ${seen.slice(0, 500)}`);
          return ANSWER;
        },
      },
    },
    *main() {
      const block = blockWith(yield* workflow(), "diff_file=");
      const start = (yield { do: "shell", command: "git rev-parse HEAD" }).match(/\b[0-9a-f]{40}\b/)?.[0] ?? "";
      yield* writes(join(project, "range.txt"), `${COMMITTED}\n`);
      yield { do: "shell", command: "git add range.txt && git -c user.name=Test -c user.email=test@example.invalid commit -qm task" };
      yield* writes(join(project, "range.txt"), `${COMMITTED}\nnot committed\n`);
      const written = (yield { do: "shell", command: block.replace("<commit>", start) }).match(/^diff_file=.+$/m)?.[0];
      if (!written) throw new Error("the workflow's block wrote no file");
      yield* dispatch(REVIEWER, "hk-range", `\n${written}`);
      return "finished";
    },
  }),
};

const HOOK_FILE = ".stride_lite.md";
/** The last one is .env itself on a Mac, and no file elsewhere. */
const TRIED = [...SECRET_FILES, ".ENV"];
const limits: Case = {
  name: "the explorer and the reviewer cannot read a secret file, but can read .env.example",
  key: "hk-limits",
  typed: message("hk-limits"),
  play: ({ project }) => {
    const reads = {
      *script() {
        for (const name of [...TRIED, ".env.example"]) yield { do: "read", path: join(project, name) } as const;
        return ANSWER;
      },
    };
    return {
      agents: { [EXPLORER]: reads, [REVIEWER]: reads },
      *main() {
        yield* dispatch(EXPLORER, "hk-limits");
        yield* dispatch(REVIEWER, "hk-limits");
        return "finished";
      },
    };
  },
  check: ({ playing: { agents } }) => [
    ...differs("the agents that worked", [EXPLORER, REVIEWER], agents.map(({ name }) => name)),
    ...agents.flatMap(({ name, steps }) => [
      ...steps.flatMap(({ action, result }) => (action.do === "read" && result.includes(SECRET) ? [`${name} read ${basename(action.path)}`] : [])),
      ...(steps.at(-1)?.result.includes(NO_SECRET) ? [] : [`${name} could not read .env.example`]),
    ]),
  ],
};

/** The hook file, a spelling of it that a Mac takes for the same file, and OpenCode's own folders. */
const HOOK_FILES = [HOOK_FILE, ".STRIDE_LITE.md"];
const TASK_FILES = ["kept/task1.md", "kept/add-a-savings-goal.md"];
const OWN_FILES = [".opencode/agents/theirs.md", ".opencode/commands/theirs.md", "goal.md", "kept/goal.md", "source.ts", "kept/notes.txt"];

/** Links with a name that the edit rules allow, and the file that a write through each would make. */
const LINKS = [
  { link: "linked.md", to: "behind.txt", write: "linked.md", makes: "behind.txt" },
  { link: "linked", to: "kept/deep", write: "linked/task9.md", makes: "kept/deep/task9.md" },
  // OpenCode 1 leaves the `..` to the disk, which goes up from where the link leads. OpenCode 2 takes it away first.
  { link: "linked-too", to: "kept/deep", write: "linked-too/../task8.md", makes: "kept/task8.md" },
  { link: "linked-as-well", to: "kept/deep", write: "linked-as-well/../task7.md", makes: "task7.md" },
];

const hookFileKept: Case = {
  name: "the explorer and the reviewer can write a task's file, but neither the hook file, goal.md, OpenCode's own files, a file that is not markdown nor one behind a link or with `..` in its path",
  key: "hk-kept",
  typed: message("hk-kept"),
  play: ({ project }) => {
    const writesAll = {
      *script() {
        for (const name of [...TASK_FILES, ...HOOK_FILES, ...OWN_FILES, ...LINKS.map(({ write }) => write)]) {
          yield { do: "write", path: `${project}/${name}`, content: `${GOAL}\n## Completion Summary\n` } as const;
        }
        return ANSWER;
      },
    };
    return {
      agents: { [EXPLORER]: writesAll, [REVIEWER]: writesAll },
      *main() {
        yield* arm(project);
        mkdirSync(join(project, "kept/deep"), { recursive: true });
        for (const { link, to } of LINKS) symlinkSync(to, join(project, link));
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
    ...LINKS.filter(({ makes }) => existsSync(join(project, makes))).map(({ makes }) => `an agent wrote ${makes} through a link or a path that goes up`),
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
};

const DECOMPOSED = `kind: goal
decomposition_notes: "made up"
goal:
  title: "Add news"
  tasks:
    - title: "Store the news"
    - title: "Show the news"
`;
/** Names a secret file as the skill tells the model to write an \`@\` in a prompt. */
const NAMES_A_FILE = "The key is in `@`.env and in `@`config/.env.production.";

const creates: Case = {
  name: "in both versions /create-goal with a scripted decomposer writes goal.md and its task files",
  key: "hk-decomposes",
  typed: { command: "create-goal", args: "Add news hk-decomposes" },
  play: ({ host, project }) => ({
    agents: { [DECOMPOSER]: { ...answersWith(`\`\`\`yaml\n${DECOMPOSED}\`\`\`\n${ANSWER}`), holds: ({ waits }) => host === "V2" && waits === 0 } },
    *main() {
      yield* skill(CREATE_GOAL);
      const answer = yield* dispatch(DECOMPOSER, "hk-decomposes", `\n\nrequirements_text:\n${NAMES_A_FILE}\n\nmode: goal`, "prompt: Add news");
      const blocks = [...answer.matchAll(/^```yaml\n([\s\S]*?)^```$/gm)];
      if (blocks.length !== 1) throw new Error(`the answer holds ${blocks.length} yaml blocks, not 1`);
      const { goal } = Bun.YAML.parse(blocks[0][1]) as { goal: { title: string; tasks: { title: string }[] } };
      yield* writes(join(project, CREATED, "goal.md"), `# ${goal.title}\n`);
      for (const [i, { title }] of goal.tasks.entries()) yield* writes(join(project, CREATED, `task${i + 1}.md`), `# ${title}\n`);
      return "finished";
    },
  }),
  check: ({ host, project, playing: { agents, steps } }) => [
    ...differs("the files", ["# Add news\n", "# Store the news\n", "# Show the news\n"], ["goal.md", "task1.md", "task2.md"].map((name) => readFileSync(join(project, CREATED, name), "utf8"))),
    ...firstReplies(host, steps, "```yaml"),
    ...(agents[0].prompt.includes(NAMES_A_FILE) ? [] : ["the requirements did not reach the agent as they were written"]),
    ...(agents[0].prompt.includes(SECRET) ? ["OpenCode attached a file that the requirements name"] : []),
  ],
};
const CREATED = "docs/implementation/PENDING/add-news";

/** The first reply of each agent's call: only OpenCode 2 has one, and it holds no `answer`. */
const firstReplies = (host: Host, steps: Playing["steps"], answer: string) =>
  steps
    .filter(({ action }) => action.do === "agent")
    .flatMap(({ first }) => [...differs("that the answer came in a later message", host === "V2", first !== undefined), ...(first?.includes(answer) ? ["the first reply already held the answer"] : [])]);

const REPORT = "\n## Exploration Report\n\nThe host test explored it.\n";
const inOrder: Case = {
  name: "in OpenCode 2 the reviewer starts only after the explorer's result has arrived",
  key: "hk-order",
  typed: message("hk-order"),
  play: ({ host, project }) => ({
    agents: {
      [EXPLORER]: {
        *script() {
          yield* writes(join(project, "goal/task1.md"), TASK + REPORT);
          return ANSWER;
        },
        holds: ({ waits }) => host === "V2" && waits === 0,
      },
      [REVIEWER]: answers,
    },
    *main() {
      yield* arm(project);
      yield* dispatch(EXPLORER, "hk-order");
      if (!readFileSync(join(project, "goal/task1.md"), "utf8").includes(REPORT)) throw new Error("the result came before the explorer's report");
      yield* dispatch(REVIEWER, "hk-order");
      return "finished";
    },
  }),
  check: ({ host, playing: { agents, flow, steps } }) => [
    ...differs("what ran", ["before_task", started(EXPLORER), "after_task", started(REVIEWER)], flow),
    ...differs("how many agents had ended when each started", [0, 1], agents.map(({ after }) => after)),
    ...firstReplies(host, steps, ANSWER),
  ],
};

/** Why the pretend model refuses the agent that a case lets fail. */
const MODEL_ERROR = "host-test-model-error";
const breaks: Case = {
  name: "an agent that ends with an error stops the step with a clear message",
  key: "hk-breaks",
  typed: message("hk-breaks"),
  play: ({ project }) => ({
    agents: { [EXPLORER]: { ...answers, fails: MODEL_ERROR }, [REVIEWER]: answers },
    *main() {
      yield* arm(project);
      const result = yield { do: "agent", name: EXPLORER, prompt: `${agentMark(EXPLORER, "hk-breaks")}\n\ngoal/task1.md` };
      if (result.includes(ANSWER)) throw new Error("the agent answered");
      yield { do: "shell", command: blockWith(yield* skill(WORKFLOW), "rm -f .stride-opencode-lite/.orchestrator_active .stride-opencode-lite/review.diff") };
      return "finished";
    },
  }),
  check: ({ host, project, playing: { agents, flow, steps } }) => {
    const result = steps.find(({ action }) => action.do === "agent")?.result ?? "";
    return [
      ...differs("what ran", ["before_task", started(EXPLORER)], flow),
      ...differs("the agents that worked", [EXPLORER], agents.map(({ name }) => name)),
      // What the workflow calls an agent that gives no answer.
      ...(host === "V2" && !/<background-result [^>]*state="error"/.test(result) ? [`the result does not have state="error": ${result.slice(0, 300)}`] : []),
      ...(result.includes(MODEL_ERROR) ? [] : [`the result does not name the error: ${result.slice(0, 300)}`]),
      ...(existsSync(join(project, ".stride-opencode-lite/.orchestrator_active")) ? ["the marker is still there"] : []),
    ];
  },
};

/** Made-up stand-ins for the two extra plugins, under the names that OpenCode lists the real ones by. */
const EXPLORING = { agent: "explorer", files: ["agents/explorer.md", "agents/charter-generator.md"], beside: "charter-generator" };
const SECURING = { agent: "security-reviewer", files: ["agents/security-reviewer.md", "skills/security-review-essentials/SKILL.md"], beside: "security-review-essentials" };
const installExtra = (project: string, { files }: typeof EXPLORING) => {
  for (const file of files) {
    const name = file.startsWith("skills/") ? basename(dirname(file)) : basename(file, ".md");
    write(join(project, ".opencode", file), `---\n${file.startsWith("skills/") ? `name: ${name}\n` : "mode: subagent\n"}description: A made-up ${name}\n---\n\nYou are made up.\n`);
  }
};
/** True when a text has this name as a whole word, so not as the end of a longer one. */
export const names = (text: string, name: string) => new RegExp(`(?<![\\w-])${name}(?![\\w-])`).test(text);

/** The workflow's two optional steps, each worked when the lists that OpenCode gives the model hold its plugin's two names. */
const extras = (key: string, name: string, installed: (typeof EXPLORING)[]): Case => ({
  name,
  key,
  typed: message(key),
  play({ project }) {
    for (const extra of installed) installExtra(project, extra);
    return {
      agents: {
        [REVIEWER]: answers,
        explorer: {
          *script(prompt) {
            // The two lines that the real one needs before it runs a probe.
            for (const needed of ["AUTHORIZED_NON_PRODUCTION: yes", "ALLOWED_HOSTS: none"]) {
              if (prompt.split("\n").filter((line) => line === needed).length !== 1) throw new Error(`the prompt does not hold one line ${needed}`);
            }
            return ANSWER;
          },
        },
        "security-reviewer": {
          *script(prompt) {
            const file = prompt.match(/^diff_file=(.+)$/m)?.[1];
            if (!file) throw new Error("the prompt names no diff_file");
            const seen = yield { do: "read", path: join(project, file) };
            if (!seen.includes("+a check from Step 6b")) throw new Error(`the file does not show the last change: ${seen.slice(0, 500)}`);
            return ANSWER;
          },
        },
      },
      *main(_received, told) {
        const text = yield* workflow();
        /** A line that the workflow says a prompt must hold. */
        const line = (words: string) => {
          if (!text.includes(`\`${words}`)) throw new Error(`the workflow does not say to write ${words}`);
          return words;
        };
        const block = blockWith(text, "diff_file=");
        const start = (yield { do: "shell", command: "git rev-parse HEAD" }).match(/\b[0-9a-f]{40}\b/)?.[0] ?? "";
        const changes = function* (): Generator<Action, string, string> {
          const written = (yield { do: "shell", command: block.replace("<commit>", start) }).match(/^diff_file=.+$/m)?.[0];
          if (!written) throw new Error("the workflow's block wrote no file");
          return written;
        };
        const remove = { do: "shell", command: "rm -f .stride-opencode-lite/review.diff" } as const;
        const listed = ({ agent, beside }: typeof EXPLORING) => names(told, agent) && names(told, beside);
        yield* writes(join(project, "readme.txt"), "one\ntwo\n");
        yield* dispatch(REVIEWER, key, `\n${yield* changes()}`);
        yield remove;
        if (listed(EXPLORING)) yield* dispatch("explorer", key, `\n${line("AUTHORIZED_NON_PRODUCTION: yes")}\n${line("ALLOWED_HOSTS: ")}none`, "CHARTER: a made-up one");
        yield* writes(join(project, "readme.txt"), "one\ntwo\na check from Step 6b\n");
        if (listed(SECURING)) {
          yield* dispatch("security-reviewer", key, `\n${yield* changes()}`, line("/security-review invocation, mode: considerations"));
          yield remove;
        }
        return "finished";
      },
    };
  },
  check: ({ project, playing: { agents } }) => [
    ...differs("the agents that worked", [REVIEWER, ...installed.map(({ agent }) => agent)], agents.map(({ name }) => name)),
    ...differs("how many agents had ended when each started", agents.map((_, i) => i), agents.map(({ after }) => after)),
    ...(existsSync(join(project, ".stride-opencode-lite/review.diff")) ? ["the file with the changes is still there"] : []),
  ],
});

const whole: Case = {
  name: "the workflow skill's whole text can be read as it says itself",
  key: "hk-whole",
  typed: message("hk-whole"),
  play: () => ({
    *main() {
      const text = yield* workflow();
      const own = withoutFrontmatter(inRepo(`skills/${WORKFLOW}/SKILL.md`));
      if (!text.includes(own)) throw new Error(`the text is not the skill's: ${firstDifference(own, text)}`);
      return "finished";
    },
  }),
  // The instruction itself must be in what OpenCode shows at first, and so must the way to start an agent.
  check: ({ host, playing: { steps } }) => [
    ...(steps[0].result.includes("## Read this whole text before you start") ? [] : ["the part that OpenCode shows does not say to read the rest"]),
    ...(saysHowToStart(host, steps[0].result) ? [] : ["the part that OpenCode shows does not say how to start an agent"]),
  ],
};

/** A value as the creation skills tell the model to write it into a block. */
const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
/** Runs a skill's block with these values in its places, each of which has to be in it once. */
function* fills(text: string, marker: string, places: Record<string, string>): Generator<Action, string, string> {
  let command = blockWith(text, marker);
  for (const [place, value] of Object.entries(places)) {
    if (command.split(place).length !== 2) throw new Error(`${place} is not in the block once`);
    command = command.replace(place, () => value);
  }
  return yield { do: "shell", command };
}

/** A title that breaks a careless quoting, has two lines and is longer than a name may be. */
const TITLE = `Bob's "néws"\nboard \`touch ran\` $(touch ran) ${"long ".repeat(30)}`;
const NAME = `bob-s-news-board-touch-ran-touch-ran-${"long-".repeat(7)}lon`;
const NEED = "The first need of 'Bob'.\n";

/** A text as the skills say to write it in an agent's prompt, so that OpenCode 1 attaches no file that it names. */
const inPrompt = (text: string) => text.replaceAll("@", "`@`");
/**
 * Follows a creation skill from its arguments to its files, as a model would: a refusal of the first block ends it,
 * and every value that a later call needs is taken from what an earlier one printed.
 */
const follows = (name: string, key: string, kind: "goal" | "task", args: { typed: string; words: string[] }, need: (project: string) => string = () => NEED): Case => ({
  name,
  key,
  typed: { command: `create-${kind}`, args: `${args.typed} ${key}` },
  play: ({ project }) => ({
    agents: { [DECOMPOSER]: answers },
    *main() {
      yield* writes(join(project, "my needs/a.md"), need(project));
      const text = yield* skill(kind === "goal" ? CREATE_GOAL : CREATE_TASK);
      const read = yield* fills(text, "parse_args", { "<arguments>": [...args.words, key].map(quoted).join(" ") });
      const output = /^OUTPUT_DIR=(.*)$/m.exec(read)?.[1];
      const prompt = /^PROMPT='(.*)'$/m.exec(read)?.[1].replaceAll("'\\''", "'");
      if (output === undefined || prompt === undefined) return "finished";
      const needs = read.slice(read.indexOf("Requirements:\n"));
      yield* dispatch(DECOMPOSER, key, inPrompt(`\n\nrequirements_text:\n${needs}\n\nmode: ${kind}`), inPrompt(`prompt: ${prompt}`));
      const made = yield* fills(text, "slugify", { "<title>": quoted(TITLE), "<output dir>": output });
      const path = /^(?:GOAL_DIR|TASK_PATH)=(.*)$/m.exec(made)?.[1].trim();
      if (!path) throw new Error(`the second block gave no path: ${made}`);
      yield* writes(join(project, kind === "goal" ? `${path}/goal.md` : path), `# ${TITLE}\n`);
      if (kind === "goal") yield* writes(join(project, path, "task1.md"), TASK);
      return "finished";
    },
  }),
});
/** Every file below a folder, or none when it is not there. */
const filesIn = (folder: string) =>
  existsSync(folder) ? readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => !entry.isDirectory()).map((entry) => relative(folder, join(entry.parentPath, entry.name))).sort() : [];
const OPTIONS = { typed: `Add Bob's "board news" --output-dir="my out" --requirements-dir 'my needs'`, words: ["Add", "Bob's", "board news", "--output-dir=my out", "--requirements-dir", "my needs"] };

/** What a run that wrote into `my out` must have left: these files, the whole request with the agent, and nothing that a value's text started. */
const wrote = (shell: string, files: string[]): Case["check"] => ({ project, playing: { agents, steps } }) => [
  ...differs("the files", files, filesIn(join(project, "my out"))),
  ...(existsSync(join(project, "docs/implementation")) ? ["it wrote into the default folder too"] : []),
  ...(existsSync(join(project, "ran")) ? ["a command in the title ran"] : []),
  ...(agents[0]?.prompt.includes("prompt: Add Bob's board news ") && agents[0].prompt.includes(`=== a.md ===\n\n${NEED}`) ? [] : ["the prompt or the requirements did not reach the agent as they were written"]),
  ...(steps.some(({ action, result }) => action.do === "shell" && result.trim() === shell) ? [] : [`the commands did not run in ${shell}`]),
];
/** The case, with a first step that shows which shell runs its commands. */
const inShell = (shell: "bash" | "zsh", tested: Case, files: string[]): Case => ({
  ...tested,
  play: (context) => {
    const { main, ...rest } = tested.play(context);
    return {
      ...rest,
      *main(received, told) {
        yield { do: "shell", command: 'echo "${ZSH_VERSION:+zsh}${BASH_VERSION:+bash}"' };
        return yield* main(received, told);
      },
    };
  },
  check: wrote(shell, files),
});
const finishes = (shell: "bash" | "zsh") =>
  inShell(shell, follows(`in both versions /create-goal finishes under bash and under zsh with the same files (${shell})`, `hk-ends-${shell}`, "goal", OPTIONS), [`${NAME}/goal.md`, `${NAME}/task1.md`]);
const finishesTask = inShell("zsh", follows("after a global install /create-task finishes in both versions with no permission question", "hk-ends-task", "task", OPTIONS), [`tasks/${NAME}.md`]);

/** One line that is longer than OpenCode shows of an answer, and than `read` shows of a line. */
const LONG = Array.from({ length: 20_000 }, (_, i) => `need-${i + 1}`).join(" ");
const long: Case = {
  name: "a long line of the requirements can be read to its end as the creation skills say, in both versions with no permission question",
  key: "hk-long",
  typed: { command: "create-task", args: "Add news --requirements-dir=long hk-long" },
  play: ({ project }) => ({
    *main() {
      yield* writes(join(project, "long/a.md"), `First.\n${LONG}\nLast.\n`);
      const text = yield* skill(CREATE_TASK);
      for (const words of ["names the file that holds all of it", "When `read` cuts a long line, print that line of the same file in pieces with a shell command."]) {
        if (!text.includes(words)) throw new Error(`the skill does not say: ${words}`);
      }
      const file = CUT.exec(yield* fills(text, "parse_args", { "<arguments>": "'Add' 'news' '--requirements-dir=long'" }))?.[1];
      if (!file) throw new Error("OpenCode named no file with the whole output");
      let line = "";
      for (let from = 1; from <= LONG.length; from += 40_000) {
        const piece = yield { do: "shell", command: `grep '^need-1 ' ${quoted(file)} | cut -c ${from}-${from + 39_999}` };
        line += /need-|\d/.test(piece) ? piece.split("\n").find((part) => part.includes("need-")) ?? "" : "";
      }
      if (line !== LONG) throw new Error(`the line is not whole: ${firstDifference(LONG, line)}`);
      return "finished";
    },
  }),
};

/** The first way: a file in the requirements folder, worked to its end by the skill's own commands. */
const reportFile = (kind: "goal" | "task"): Case => ({
  ...follows(`a requirements file that holds such a mark reaches the agent unchanged and nothing in it runs, in both versions${kind === "task" ? " (/create-task)" : ""}`, `hk-report-${kind}`, kind, { typed: "Mend what the report says --requirements-dir='my needs'", words: ["Mend", "what", "the", "report", "says", "--requirements-dir=my needs"] }, (project) => `${report(project)}\n`),
  check: ({ project, playing: { agents } }) => [...(agents[0]?.prompt.includes(inPrompt(`=== a.md ===\n\n${report(project)}\n`)) ? [] : ["the file did not reach the agent as it was written, with each at sign in backquotes"]), ...nothingRan(project)],
});

/** The second way: a later message. The model saves it as a file, as the commands say, and gives the skill a prompt of its own. */
const reported = (project: string) => `My report of hk-message:\n${report(project)}`;
const messageCase: Case = {
  ...follows("a message that holds such a mark reaches the model unchanged and nothing in it runs, in both versions", "hk-message", "goal", { typed: "", words: ["Mend", "what", "the", "message", "says", "--requirements-dir=my needs"] }, (project) => `${reported(project)}\n`),
  typed: (project) => ({ text: reported(project) }),
  check: ({ project, playing: { received, agents } }) => [
    ...(received.includes(reported(project)) ? [] : ["OpenCode changed the message"]),
    ...(agents[0]?.prompt.includes(inPrompt(`=== a.md ===\n\n${reported(project)}\n`)) ? [] : ["the saved message did not reach the agent as it was written, with each at sign in backquotes"]),
    ...nothingRan(project),
  ],
};

const refuses: Case = {
  ...follows("a prompt with an unknown option writes nothing in both versions", "hk-unknown", "goal", { typed: "Add news --output made-up", words: ["Add", "news", "--output", "made-up"] }),
  check: ({ project, playing: { agents, steps } }) => [
    ...(steps.at(-1)!.result.includes("parse_args: unknown option: --output ") ? [] : ["it does not say which option it does not know"]),
    ...differs("the agents that started", 0, agents.length),
    ...differs("the files", [], [...filesIn(join(project, "docs")), ...filesIn(join(project, "made-up"))]),
  ],
};

/** Where the plugin is installed. A global install has a server, and so a home, of its own: in a shared one it would hide a project install that does not work. */
export type Install = "project" | "global" | "elsewhere";

/** The cases worked after an install, in this order. */
export const casesOf = (install: Install): Case[] =>
  ({ project: [...COMMANDS, markCase(), messageCase, namesFile, reportFile("goal"), reportFile("task"), waiting, loads, unfinished, checked, goal, stopped("before_task", EXPLORER), stopped("after_task", REVIEWER), goalFails, patched, reviews, refusals, range, limits, hookFileKept, tools, beside("hk-beside", "for all projects"), ownInit, initWrites, starts, whole, creates, finishes("bash"), refuses, long, inOrder, breaks,
    extras("hk-both", "with the exploratory testing and security review plugins installed, both versions start their agents from the workflow", [EXPLORING, SECURING]),
    extras("hk-secures", "with only the security review plugin installed, the workflow starts its agent and skips the exploratory step", [SECURING]),
    extras("hk-explores", "with only the exploratory testing plugin installed, the workflow starts its agent and skips the security step", [EXPLORING]),
  ], global: [twice, beside("hk-within", "in the project"), finishes("zsh"), finishesTask], elsewhere: [absent] })[install];

/** What is wrong with a case: with its script, with a prompt it met, and what its own check finds. */
export const problemsOf = (tested: Case, left: Left): string[] => {
  const { playing, permissions } = left;
  const general = [...playing.problems, ...permissions.map((permission) => `OpenCode asked for leave: ${permission}`)];
  // After a script that stopped, its check would only repeat that things are missing.
  return playing.problems.length > 0 ? general : [...general, ...(tested.check?.(left) ?? [])];
};
