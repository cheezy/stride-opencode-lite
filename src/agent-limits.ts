// The limits of Lite's agents that OpenCode's own permissions cannot hold (D579).
//
// The reviewer's shell: neither version checks what stands before an allowed
// command, such as an `export` that has git start a program, and OpenCode 1
// lets a redirect write a file (seen in 1.19.6 and 2.6.7). So the agent file
// grants no shell. This plugin adds two commands when it is loaded, and
// compares each call with them letter by letter.
//
// Other tools: OpenCode 2 offers its tool that removes a worktree to each agent
// that may edit some file, and a rule of the agent's own does not take it away.
// So each agent here also has a list of its tools. The plugin takes every other
// tool out of what OpenCode 2 offers it, and refuses a call to one in both.
//
// Moves: OpenCode 1 asks its edit permission only about a patch's old name.
//
// Links: both versions ask it about the name of a link, and then write the file
// that the link leads to.

import { lstatSync } from "node:fs";
import { dirname, isAbsolute, resolve, sep } from "node:path";

export const DECOMPOSER = "stride-opencode-lite-create-decomposer";
export const EXPLORER = "stride-opencode-lite-task-explorer";
export const REVIEWER = "stride-opencode-lite-task-reviewer";

const FILE_TOOLS = ["read", "grep", "glob", "edit", "write", "patch", "apply_patch"];
/** The tools of each agent, by the names of both versions, but for the reviewer's shell. */
const TOOLS = new Map<string, readonly string[]>([
  [DECOMPOSER, []],
  [EXPLORER, FILE_TOOLS],
  [REVIEWER, FILE_TOOLS],
]);
/** OpenCode 1 puts this in place of a call it could not read. It only tells the model so. */
const INVALID = "invalid";

/** Whether an agent is one of Lite's, which `checkAgentCall` holds to its tools. */
export const isLite = (agent: string | undefined): agent is string => TOOLS.has(agent ?? "");

/**
 * All that the reviewer may run. They show the uncommitted changes and their file names, and write no index.
 * Without its options git starts programs that a repository's settings name: a file monitor, and a hook
 * each time it brings its index up to date, which `status` and `diff` otherwise do. The same holds for a
 * submodule, whose own changes `--submodule=short` leaves out. The README names what git can still start.
 */
export const REVIEWER_COMMANDS: readonly string[] = [
  "git --no-optional-locks -c core.fsmonitor=false -c diff.autoRefreshIndex=false diff --no-ext-diff --no-textconv --submodule=short HEAD",
  "git --no-optional-locks -c core.fsmonitor=false status --short",
];
/** What else a shell call may hold. Not a folder: a git repository in it could name programs to start. */
const HARMLESS = ["command", "description", "timeout"];

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Adds the commands to the reviewer in OpenCode 1's settings.
 *
 * Only to an agent whose rules deny every tool, as Lite's do, so not to someone
 * else's agent of that name. Settings that name the shell stay as they are.
 */
export function allowInSettings(settings: unknown): void {
  const agents = isRecord(settings) ? settings.agent : undefined;
  const agent = isRecord(agents) ? agents[REVIEWER] : undefined;
  const permission = isRecord(agent) ? agent.permission : undefined;
  if (!isRecord(permission) || permission["*"] !== "deny" || "bash" in permission) return;
  permission.bash = { "*": "deny", ...Object.fromEntries(REVIEWER_COMMANDS.map((command) => [command, "allow"])) };
}

/** One rule of an agent in OpenCode 2. The last one that matches wins. */
export interface Rule {
  action: string;
  resource: string;
  effect: string;
}
/** What OpenCode 2 gives a plugin to change its agents with. */
export interface AgentDraft {
  list(): readonly { id: string; permissions: readonly Rule[] }[];
  update(id: string, change: (agent: { permissions: Rule[] }) => void): void;
}

/** The same for OpenCode 2, whose name for the shell is `shell`. */
export function allowInAgents(draft: AgentDraft): void {
  const rules = draft.list().find(({ id }) => id === REVIEWER)?.permissions;
  if (!rules?.some(({ action, resource, effect }) => action === "*" && resource === "*" && effect === "deny")) return;
  if (rules.some(({ action }) => action === "shell" || action === "bash")) return;
  draft.update(REVIEWER, ({ permissions }) => {
    permissions.push({ action: "shell", resource: "*", effect: "deny" }, ...REVIEWER_COMMANDS.map((resource) => ({ action: "shell", resource, effect: "allow" })));
  });
}

/** Takes the tools that are not an agent's own out of those that OpenCode 2 is about to offer it. */
export function keepOwnTools(agent: string | undefined, tools: unknown): void {
  if (!isLite(agent) || !isRecord(tools)) return;
  const own = [...TOOLS.get(agent)!, ...(agent === REVIEWER ? ["shell"] : [])];
  for (const name of Object.keys(tools)) if (!own.includes(name)) delete tools[name];
}

const WRITES = ["edit", "write", "patch", "apply_patch"];
/** What the tools of both versions call the file, and the other spellings that ./index knows. */
const PATHS = ["filePath", "file_path", "path", "file"];

/** The files that a call writes, as it names them. */
function targets(input: Record<string, unknown>): string[] {
  const named = PATHS.map((key) => input[key]).filter((path) => typeof path === "string");
  const patched = String(input.patchText ?? "").matchAll(/^\s*\*\*\* (?:Add|Update|Delete) File:([^\n]*)/gm);
  return [...named, ...[...patched].map(([, path]) => path.trim())];
}

/**
 * Whether OpenCode may write another file than the one that a path seems to name.
 * With `..` after a link, the disk goes up from where the link leads (OpenCode 1
 * hands it an absolute path as it is), and OpenCode 2 puts the home folder in
 * place of a `~`, and can read a name before a colon as the name of a machine.
 */
const isRoundabout = (path: string) =>
  path.startsWith("~") || path.split(/[\\/]/).includes("..") || (!isAbsolute(path) && /^[^\\/]*:/.test(path));

/**
 * Whether a file, or a folder on the way to it, is a link. The folders that the
 * project itself stands in do not count: `/tmp` is a link on a Mac.
 */
function throughLink(directory: string, path: string): boolean {
  const project = resolve(directory);
  for (let at = resolve(project, path); at !== project && at !== dirname(at); at = dirname(at)) {
    if (project.startsWith(`${at}${sep}`)) return false;
    if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) return true;
  }
  return false;
}

/**
 * Throws for a call that goes beyond the limits of one of Lite's agents. Any other agent has only its own.
 * `directory` is the project's folder, which a path in the call starts from, unless
 * the session moved (`experimental.machines` in OpenCode 2), which no plugin is told.
 */
export function checkAgentCall(agent: string | undefined, tool: string | undefined, args: unknown, directory: string): void {
  if (!isLite(agent)) return;
  const input = isRecord(args) ? args : {};

  if (tool === "bash" || tool === "shell") {
    const exact = agent === REVIEWER && REVIEWER_COMMANDS.includes(input.command as string);
    const plain = Object.keys(input).every((key) => HARMLESS.includes(key) || input[key] === undefined);
    if (exact && plain) return;
    throw new Error(
      agent === REVIEWER
        ? `stride-opencode-lite: the reviewer may run only \`${REVIEWER_COMMANDS.join("` and `")}\`, exactly as written here and with no folder named.`
        : "stride-opencode-lite: this agent may run no command.",
    );
  }

  if (tool !== INVALID && !TOOLS.get(agent)?.includes(tool ?? "")) {
    throw new Error(`stride-opencode-lite: this agent may not use the tool ${tool}.`);
  }

  if ((tool === "apply_patch" || tool === "patch") && /^\s*\*\*\* Move to:/m.test(String(input.patchText ?? ""))) {
    throw new Error("stride-opencode-lite: this agent may not move a file. Edit the task file where it is.");
  }

  if (!WRITES.includes(tool ?? "")) return;
  const paths = targets(input);
  if (paths.some(isRoundabout)) {
    throw new Error("stride-opencode-lite: this agent may not write to a path with `..` in it, or with `~` or a name and a colon at its start. Name the file from the project's folder.");
  }
  if (paths.some((path) => throughLink(directory, path))) {
    throw new Error("stride-opencode-lite: this agent may not write through a link. Name the file itself.");
  }
}
