// Runs this plugin inside a real OpenCode 1 and a real OpenCode 2 (W3402):
//
//   bun run test:host
//
// The other tests call the plugin's code and read its files, which cannot show
// that OpenCode loads it, finds its files or lets its agents do their work. This
// installs the plugin with its own installer, names a copy of it in the settings
// with a file:// address (in one run a packed copy, in one none), and works it in
// both pinned releases, against a model on 127.0.0.1. It uses no account and none of the user's settings, and it stops
// and removes everything it made. It is not part of `bun test`, because the
// downloads are about 180 MB. Follows
// stride-opencode-exploratory-testing/test/host/run.ts.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { casesOf, hookFile, installFullPlugin, LISTED, makeProject, PLACE, problemsOf, REPO, run, typedIn, type Case, type Install, type Known } from "./cases";
import { addressIn, connect, PASSWORD_ENV, type Kind, type OpenCode } from "./drive";
import { startModelServer, type ModelServer, type Playing } from "./model-server";
import { launch, ProcessTracker } from "./processes";
import {
  childEnv,
  fetchRelease,
  find,
  findRelease,
  freePort,
  hostConfig,
  makeFolders,
  pinnedRelease,
  pretendInstalled,
  RELEASES_ENV,
  readLogs,
  removeIfNew,
  SOCKETS,
  startOutsideRecorder,
  unfit,
  writeConfig,
  type Folders,
  type Host,
  type Release,
} from "./setup";

const HOSTS: Host[] = ["V1", "V2"];

export interface Check {
  name: string;
  ok: boolean;
  /** What was wrong. */
  detail?: string;
  /** The task that fixes the fault this check met, when it had to fail. */
  known?: string;
}

/**
 * What a check's problems mean. One that is marked must fail, and only in the
 * way its mark describes: when it passes, or fails in another way, the run
 * fails, so that no mark outlives its fault or hides another.
 */
export function judge(name: string, problems: string[], known?: Known): Check {
  const detail = problems.join("\n");
  if (!known) return problems.length === 0 ? { name, ok: true } : { name, ok: false, detail };
  if (problems.length === 0) return { name, ok: false, detail: `it passes, but is marked as failing until "${known.task}"; remove the mark in test/host` };
  const other = problems.filter((problem) => !known.because.test(problem));
  if (other.length > 0) return { name, ok: false, detail: `it fails in another way than its mark says:\n${other.join("\n")}` };
  return { name, ok: true, detail, known: known.task };
}

/** Where each run of OpenCode's server has the plugin, which shell it runs commands in, and the settings folder in its home. */
interface Server {
  shell: string;
  settings: string;
  /** Set while OpenCode finds nothing after this install. */
  known?: Known;
}
export const SERVERS: Record<Install, Server> = {
  project: { shell: "/bin/bash", settings: ".config" },
  global: { shell: "zsh", settings: ".config" },
  elsewhere: { shell: "/bin/bash", settings: "my settings", known: { task: PLACE, because: /^OpenCode does not list the / } },
};
const INSTALLS = Object.keys(SERVERS) as Install[];
const AFTER: Record<Install, string> = {
  project: "a project install",
  global: "a global install",
  elsewhere: "a global install with another XDG_CONFIG_HOME",
};

export const CHECKS = {
  starts: (host: Host) => `${host}: OpenCode starts`,
  lists: (host: Host, install: Install) => `${host}: OpenCode lists the three commands, three agents and four skills after ${AFTER[install]}`,
  works: (host: Host, { name }: Pick<Case, "name">) => `${host}: ${name}`,
  outside: (host: Host) => `${host}: nothing calls an address outside this machine`,
};

const checksOn = (host: Host, install: Install) => [CHECKS.lists(host, install), ...casesOf(install).map((tested) => CHECKS.works(host, tested))];

/** The names of all checks of a whole run. */
export const allChecks = () => HOSTS.flatMap((host) => [CHECKS.starts(host), ...INSTALLS.flatMap((install) => checksOn(host, install)), CHECKS.outside(host)]);

/** True only when every check was made and passed: a check that is missing did not pass. */
export const allPassed = (checks: Check[]) =>
  checks.every((check) => check.ok) && allChecks().every((name) => checks.some((check) => check.name === name));

export interface Options {
  /** Stops the run, which then cleans up and throws the signal's reason. `runAsCommand` sets it. */
  signal?: AbortSignal;
  // The rest is for the tests of this runner.
  releaseFor?: (host: Host) => Release;
  limits?: Partial<typeof LIMITS>;
  /** How many cases each server works; all when left out. A run that leaves some out never passes. */
  casesEach?: number;
  /** After which installs OpenCode is started; all when left out, and never passes otherwise. */
  installs?: Install[];
  print?: (line: string) => void;
}

/** In milliseconds. `version` is long because macOS checks a new program at its first start. */
const LIMITS = { download: 300_000, version: 60_000, start: 60_000, case: 60_000, missing: 3000, server: 300_000, grace: 3000 };

interface Context {
  host: Host;
  limits: typeof LIMITS;
  casesEach?: number;
  installs: Install[];
  signal: AbortSignal;
  tracker: ProcessTracker;
  report(name: string, problems: string[], more?: string, known?: Known): void;
}

/** Says which releases must be downloaded and how to have them ready, before anything is. */
function announce(releases: Release[], print: (line: string) => void): void {
  const missing = releases.filter(({ url }) => !url.startsWith("file:"));
  if (missing.length === 0) return;
  print(`This run needs, and will download into a temporary folder:`);
  for (const { version, url } of missing) print(`  OpenCode ${version}: ${url}`);
  print(`To keep them, save each as <folder>/<version>/<file name> and name the folder in ${RELEASES_ENV}:`);
  for (const { version, url } of missing) print(`  <folder>/${version}/${basename(url)}`);
}

/** Unpacks one OpenCode and proves that it starts and is the pinned version. Gives its program. */
async function prepare(release: Release, dir: string, { limits, signal, tracker }: Context): Promise<string> {
  const folders = makeFolders(dir);
  // Nothing listens on port 9 here, so a call to the outside fails at once.
  const env = childEnv(folders, "http://127.0.0.1:9", "/bin/sh");
  const program = await fetchRelease(release, folders.tmp, limits.download, { env, signal, tracker });
  const logFile = join(dir, "version.log");
  const { code, timedOut } = await launch([program, "--version"], { cwd: folders.start, env, logFile, limitMs: limits.version, signal, tracker });
  const said = readFileSync(logFile, "utf8").trim();
  if (timedOut) throw new Error(`OpenCode ${release.version} did not answer --version in time`);
  if (code !== 0) throw new Error(`OpenCode ${release.version} does not start: --version exited with ${code}: ${said}`);
  if (!said.split(/\s+/).some((word) => word.replace(/^v/, "") === release.version)) {
    throw new Error(`expected OpenCode ${release.version}, but it says it is ${JSON.stringify(said)}`);
  }
  return program;
}

/** Installs the plugin with its own installer: into the project in `cwd`, or into the settings folder. */
const installPlugin = (install: Install, cwd: string, env: Record<string, string>) =>
  void run("/bin/bash", [join(REPO, "install.sh"), ...(install === "project" ? [] : ["--global"])], cwd, env);

/**
 * Copies what this checkout ships of the plugin, by package.json's own list.
 * In the checkout itself its node_modules could hide a package that a person
 * does not have, and OpenCode could write into it.
 */
export function copyPlugin(to: string): string {
  const { files } = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { files: string[] };
  const unshipped = files.filter((pattern) => pattern.startsWith("!")).map((pattern) => new Bun.Glob(pattern.slice(1)));
  for (const pattern of ["package.json", ...files.filter((pattern) => !pattern.startsWith("!"))]) {
    const paths = existsSync(join(REPO, pattern)) ? [pattern] : [...new Bun.Glob(pattern).scanSync(REPO)];
    if (paths.length === 0) throw new Error(`package.json ships ${pattern}, which matches nothing`);
    const filter = (file: string) => !unshipped.some((glob) => glob.match(relative(REPO, file)));
    for (const path of paths) cpSync(join(REPO, path), join(to, path), { recursive: true, filter });
  }
  return to;
}

/** Unpacks the archive that `bun pm pack` makes of this checkout. Gives the plugin's folder. */
export function packPlugin(to: string, env: Record<string, string>): string {
  mkdirSync(to, { recursive: true });
  run(process.execPath, ["pm", "pack", "--ignore-scripts", "--filename", join(to, "plugin.tgz")], REPO, env);
  run("tar", ["-xzf", join(to, "plugin.tgz"), "-C", to], to, env);
  return join(to, "package");
}

/** What `list` lacks after `limitMs`: V2 lists a project's files only a moment after it is first asked about it. */
export async function unlisted(opencode: Pick<OpenCode, "list">, project: string, limitMs: number, signal: AbortSignal): Promise<string[]> {
  const until = Date.now() + limitMs;
  for (;;) {
    const missing: string[] = [];
    for (const kind of Object.keys(LISTED) as Kind[]) {
      const listed = await opencode.list(kind, project, signal);
      missing.push(...LISTED[kind].filter((name) => !listed.includes(name)).map((name) => `OpenCode does not list the ${kind} ${name}`));
    }
    if (missing.length === 0 || Date.now() > until) return missing;
    await Bun.sleep(100);
  }
}

/** The steps a case took, for one that failed. */
const trace = ({ steps, pending, agents }: Playing) =>
  [
    ...agents.flatMap(({ name, steps }) => steps.map(({ action, result }) => `${name}: ${told(action)}\n    ${result.trim().split("\n").slice(-6).join("\n    ")}`)),
    ...steps.map(({ action, result }) => `${told(action)}\n    ${result.trim().split("\n").slice(-6).join("\n    ")}`),
    ...(pending ? [`${told(pending)}\n    (no result)`] : []),
  ].join("\n");

function told(action: NonNullable<Playing["pending"]>): string {
  if (action.do === "shell") return `shell ${action.command.trim()}`;
  return `${action.do} ${"name" in action ? action.name : action.path}`;
}

/** Works one case in a project of its own, and says what was wrong. */
async function work(tested: Case, opencode: OpenCode, model: ModelServer, prepareProject: (project: string, key: string) => void, folders: Folders, logFile: string, context: Context) {
  const project = join(folders.root, tested.key);
  let playing: Playing | undefined;
  try {
    prepareProject(project, tested.key);
    playing = model.play({ key: tested.key, ...tested.play({ host: context.host, project, settings: join(folders.config, "opencode") }) });
    const limit = AbortSignal.timeout(context.limits.case);
    let permissions: string[];
    try {
      // V2 has a project's files only a moment later. What is still missing then fails the case itself.
      await unlisted(opencode, project, context.limits.case / 6, AbortSignal.any([context.signal, limit]));
      permissions = await opencode.work(project, typedIn(tested, project), playing, AbortSignal.any([context.signal, limit]));
    } catch (error) {
      context.signal.throwIfAborted();
      const reason = limit.aborted ? "the case did not finish within its time limit" : (error as Error).message;
      return { problems: [reason, ...playing.problems], playing };
    }
    return { problems: problemsOf(tested, { host: context.host, playing, permissions, project, log: readLogs(folders, logFile) }), playing };
  } catch (error) {
    context.signal.throwIfAborted();
    return { problems: [(error as Error).message], playing };
  }
}

/** Starts OpenCode once, in a home of its own, and makes every check of this install. Gives the outside calls it saw. */
async function serve(program: string, install: Install, folders: Folders, context: Context): Promise<string[]> {
  const { host, limits, signal, tracker, report } = context;
  const server = SERVERS[install];
  const model = startModelServer(host);
  const outside = await startOutsideRecorder();
  const logFile = join(folders.root, "output.log");
  const left = new Set(checksOn(host, install));
  const done = (name: string, problems: string[], known?: Known, more?: string) => {
    left.delete(name);
    report(name, problems, more, known);
  };
  let failure: string | undefined;
  try {
    const env = childEnv(folders, outside.url, find(server.shell));
    const settings = join(folders.config, "opencode");
    const copy = copyPlugin(join(folders.root, "plugin"));
    // One run without the plugin shows that the check command then prints nothing.
    const named = { project: () => [copy], global: () => [packPlugin(join(folders.root, "packed"), env)], elsewhere: () => [] };
    writeConfig(host, folders, hostConfig(host, model.url, named[install]()));
    if (install === "project") installFullPlugin(settings);
    else installPlugin(install, folders.start, env);
    const prepareProject = (project: string, key: string) =>
      makeProject(project, env, hookFile((section) => model.hookUrl(key, section)), () => {
        if (install === "global") writeFileSync(join(project, "opencode.json"), JSON.stringify({ [host === "V1" ? "plugin" : "plugins"]: [pathToFileURL(copy).href] }));
        // Each of the two plugins is once in the project and once for all projects.
        if (install === "global") installFullPlugin(join(project, ".opencode"));
        if (install === "elsewhere") return;
        if (install === "project") installPlugin(install, project, env);
        if (host === "V1") pretendInstalled(join(project, ".opencode"));
      });
    const drive = async (over: AbortSignal) => {
      const start = AbortSignal.timeout(limits.start);
      const url = await addressIn(logFile, AbortSignal.any([over, start])).catch((error) => {
        throw start.aborted ? new Error("OpenCode did not start its server within its time limit and was stopped") : error;
      });
      const opencode = connect(host, url);
      const project = join(folders.root, "list");
      prepareProject(project, "list");
      // After an install that OpenCode does not find there is nothing to wait for.
      const missing = await unlisted(opencode, project, server.known ? limits.missing : limits.case / 6, over);
      done(CHECKS.lists(host, install), missing, server.known);
      for (const tested of casesOf(install).slice(0, context.casesEach)) {
        const { problems, playing } = await work(tested, opencode, model, prepareProject, folders, logFile, { ...context, signal: over });
        done(CHECKS.works(host, tested), problems, undefined, playing && trace(playing));
      }
      if (model.unknown.length > 0) throw new Error(`requests that belong to no case: ${model.unknown.join("; ")}`);
    };
    const args = ["serve", "--print-logs", "--hostname", "127.0.0.1", "--port", String(await freePort())];
    const options = { cwd: folders.start, env: { ...env, ...PASSWORD_ENV }, logFile, limitMs: limits.server, signal, tracker, drive };
    const { code, timedOut } = await launch([program, ...args], options);
    if (timedOut) failure = "OpenCode's server did not finish within its time limit and was stopped";
    else if (code !== 0) failure = `OpenCode's server ended by itself with ${code}`;
  } catch (error) {
    signal.throwIfAborted();
    failure = (error as Error).message;
  } finally {
    await Promise.all([model.stop(), outside.stop()]);
  }
  if (failure) {
    // The folder with the logs is about to be removed.
    const log = readLogs(folders, logFile).trimEnd().split("\n").slice(-30).join("\n");
    const names = left.size > 0 ? [...left] : checksOn(host, install).slice(-1);
    names.forEach((name, i) => report(name, [failure], i === 0 ? log : undefined));
  }
  return outside.calls;
}

/** All checks of one version. */
async function testHost(release: Release, dir: string, context: Context): Promise<void> {
  const { host, installs, signal, report } = context;
  let program: string;
  try {
    program = await prepare(release, join(dir, "r"), context);
    report(CHECKS.starts(host), []);
  } catch (error) {
    signal.throwIfAborted();
    return report(CHECKS.starts(host), [(error as Error).message]);
  }
  const calls = new Set<string>();
  for (const [i, install] of installs.entries()) {
    for (const call of await serve(program, install, makeFolders(join(dir, String(i)), SERVERS[install].settings), context)) calls.add(call);
  }
  report(CHECKS.outside(host), [...calls].map((call) => `something tried to reach ${call}`));
}

/**
 * Runs every check, prints them, and says whether all passed. What goes wrong
 * with one version is a failed check; it throws when `signal` stopped it or
 * when the runner itself fails.
 */
export async function main(options: Options = {}): Promise<boolean> {
  const { releaseFor = (host) => findRelease(host, process.env[RELEASES_ENV]), print = console.log } = options;
  const signal = options.signal ?? new AbortController().signal;
  const limits = { ...LIMITS, ...options.limits };
  const started = Date.now();
  const checks: Check[] = [];
  const obstacle = unfit(realpathSync(tmpdir()));
  if (obstacle) throw new Error(obstacle);
  const releases = HOSTS.map(releaseFor);
  announce(releases, print);
  print(HOSTS.map((host) => `${host} is OpenCode ${pinnedRelease(host).version}`).join(", "));

  const removeSockets = removeIfNew(SOCKETS);
  // The real path: OpenCode compares it with the paths a command works on.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "set-")));
  try {
    // Both versions at the same time. Each has its folder and its tracker, so stopping one leaves the other alone.
    const stop = new AbortController();
    const runs = await Promise.allSettled(
      HOSTS.map(async (host, i) => {
        const dir = join(root, host);
        mkdirSync(dir);
        const report = (name: string, problems: string[], more?: string, known?: Known) => {
          const check = judge(name, problems, known);
          checks.push(check);
          const said = check.known ? [`to be fixed by: ${check.known}`, check.detail] : check.ok ? [] : [check.detail, ...(more ? ["", more] : [])];
          print([`${check.known ? "known" : check.ok ? "pass " : "FAIL "}  ${name}`, ...said.join("\n").split("\n").filter((line, i) => i > 0 || line).map((line) => `        ${line}`)].join("\n"));
        };
        const context = { host, limits, casesEach: options.casesEach, installs: options.installs ?? INSTALLS, signal: AbortSignal.any([signal, stop.signal]), tracker: new ProcessTracker(dir, limits.grace), report };
        try {
          await testHost(releases[i], dir, context);
        } catch (error) {
          stop.abort(error);
          throw error;
        }
      }),
    );
    for (const run of runs) if (run.status === "rejected") throw run.reason;
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    removeSockets();
  }
  const passed = allPassed(checks);
  const known = checks.filter((check) => check.known).length;
  const waiting = known > 0 ? `; ${known} of them wait for a later task` : "";
  print(`\n${passed ? `Both OpenCode versions behaved as expected in all ${checks.length} checks${waiting}` : "The host test FAILED"}, in ${Math.round((Date.now() - started) / 1000)} seconds.`);
  return passed;
}

/** `main` as a program: 0 when every check passed, 1 when not, and 128 plus the signal when one stopped it. */
export async function runAsCommand(options: Options = {}): Promise<never> {
  const stop = new AbortController();
  let code = 1;
  // `on`, not `once`: a second Ctrl-C must not end the program before it has cleaned up.
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const) {
    process.on(name, () => {
      if (stop.signal.aborted) return;
      code = 128 + constants.signals[name];
      stop.abort(new Error(`stopped by ${name}`));
    });
  }
  try {
    if (await main({ ...options, signal: stop.signal })) code = 0;
  } catch (error) {
    console.error((error as Error).message);
  }
  process.exit(code);
}

if (import.meta.main) await runAsCommand();
