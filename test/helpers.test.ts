import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Runs the helpers of the creation skills, as the skills hold them, in every
 * shell that OpenCode may use. Nothing is written out again here: each function
 * is taken from the skill's own text.
 */

const REPO = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(REPO, path), "utf8");
const SKILLS = ["create-goal", "create-task"].map((name) => ({ name, text: read(`skills/stride-opencode-lite-${name}/SKILL.md`) }));
const HELPERS = ["parse_args", "load_requirements_dir", "slugify", "resolve_output_path"];

/** The function `name` as a text holds it, which has to be once. */
function helper(text: string, name: string): string {
  const found = [...text.matchAll(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, "gm"))];
  if (found.length !== 1) throw new Error(`the text holds ${name} ${found.length} times, not once`);
  return found[0][0];
}
const ALL = HELPERS.map((name) => helper(SKILLS.find(({ text }) => text.includes(`${name}() {`))!.text, name)).join("\n");

/** The shells to test in. macOS has bash 3.2 at /bin/bash; a newer bash is another program, and may be missing. */
const version = (path: string) => spawnSync(path, ["-c", "echo ${BASH_VERSINFO:-0}"], { encoding: "utf8" }).stdout.trim();
const BASHES = [...new Set(["/bin/bash", "/opt/homebrew/bin/bash", "/usr/local/bin/bash", Bun.which("bash") ?? ""])].filter((path) => existsSync(path));
const SHELLS: [name: string, path: string | undefined, options: string[]][] = [
  ["bash 3.2", BASHES.find((path) => version(path) === "3"), ["--norc", "--noprofile"]],
  ["current bash", BASHES.find((path) => Number(version(path)) >= 4), ["--norc", "--noprofile"]],
  ["zsh", Bun.which("zsh") ?? undefined, ["-f"]],
];
const FOUND = SHELLS.filter(([, path]) => path !== undefined);
/**
 * One test per shell. A shell that this machine lacks stands in the results as skipped, by its name.
 * The body gets a runner that has the helpers, the test's empty folder, a runner for a block that brings its own,
 * and one like it in another locale.
 */
function each(name: string, body: (sh: Shell, folder: string, bare: Shell, within: (locale: string) => Shell) => void) {
  for (const [shell, path, options] of SHELLS) {
    test.skipIf(path === undefined)(`${name} (${shell})`, () => {
      const folder = scratch();
      const runner = (env: NodeJS.ProcessEnv): Shell => (script, ...args) => {
        const { status, stdout, stderr } = spawnSync(path!, [...options, "-c", script, "test", ...args], { cwd: folder, encoding: "utf8", maxBuffer: 10_000_000, env });
        return { status, stdout, stderr };
      };
      const bare = runner(process.env);
      body((script, ...args) => bare(`${ALL}\n${script}`, ...args), folder, bare, (locale) => runner({ ...process.env, LC_ALL: locale }));
    });
  }
}
type Shell = (script: string, ...args: string[]) => { status: number | null; stdout: string; stderr: string };

const made: string[] = [];
afterAll(() => made.forEach((folder) => rmSync(folder, { recursive: true, force: true })));
function scratch(): string {
  const folder = mkdtempSync(join(tmpdir(), "stride-lite-helpers-"));
  made.push(folder);
  return folder;
}
function put(folder: string, files: Record<string, string>) {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(folder, name, ".."), { recursive: true });
    writeFileSync(join(folder, name), content);
  }
}

test("at least one shell is there to test in", () => {
  expect(FOUND.length).toBeGreaterThan(0);
});

describe("load_requirements_dir", () => {
  const load = (sh: Shell, dir: string) => sh('load_requirements_dir "${1}"', dir);

  each("load_requirements_dir prints only file headings and contents in bash and in zsh, with linked files, folders with spaces and a folder named with brackets", (sh, folder) => {
    put(folder, { "needs [q] *s/b c/two.md": "no newline", "needs [q] *s/one.md": "local target=x\n", "needs [q] *s/-n.md": "dash\n" });
    symlinkSync("one.md", join(folder, "needs [q] *s/link.md"));
    symlinkSync("b c", join(folder, "needs [q] *s/linked folder"));
    expect(load(sh, "needs [q] *s")).toEqual({
      status: 0,
      stdout: [
        "=== -n.md ===\n\ndash\n\n",
        "=== b c/two.md ===\n\nno newline\n\n",
        "=== link.md ===\n\nlocal target=x\n\n",
        "=== linked folder/two.md ===\n\nno newline\n\n",
        "=== one.md ===\n\nlocal target=x\n\n",
      ].join(""),
      stderr: "",
    });
  });

  each("load_requirements_dir still skips a link that leads outside the folder, a chain of nine links and hidden files, in every shell", (sh, folder) => {
    put(folder, { "needs/a.md": "inside\n", "needs/.hidden.md": "hidden\n", "needs/.folder/b.md": "hidden\n", "outside/secret.md": "secret\n", "needs-too/c.md": "secret\n" });
    symlinkSync("../outside/secret.md", join(folder, "needs/file.md"));
    symlinkSync(join(folder, "outside"), join(folder, "needs/folder"));
    symlinkSync("../needs-too/c.md", join(folder, "needs/sibling.md"));
    symlinkSync("a.md", join(folder, "needs/chain1"));
    for (let i = 2; i <= 9; i++) symlinkSync(`chain${i - 1}`, join(folder, `needs/chain${i}`));
    const { status, stdout, stderr } = load(sh, "needs");
    expect(status).toBe(0);
    expect([...(stdout.match(/^===.*$/gm) ?? [])]).toEqual(["a.md", ...[1, 2, 3, 4, 5, 6, 7, 8].map((i) => `chain${i}`)].map((name) => `=== ${name} ===`));
    expect(stdout).not.toMatch(/secret|hidden/);
    expect(stderr.trim().split("\n").sort()).toEqual([
      "load_requirements_dir: skipping (outside dir): file.md",
      "load_requirements_dir: skipping (outside dir): folder/secret.md",
      "load_requirements_dir: skipping (outside dir): sibling.md",
      "load_requirements_dir: skipping (unresolved symlink chain): chain9",
    ]);
  });

  each("load_requirements_dir skips a link that leads outside through a linked folder and .., or through a folder name that ends in a line break", (sh, folder) => {
    put(folder, { "outside/x.md": "secret\n", "needs/sub/x.md": "decoy\n", "needs/sub/inner/y.md": "inside\n", "needs/in.md": "inside too\n" });
    symlinkSync("sub/inner", join(folder, "needs/deep"));
    symlinkSync("../outside/x.md", join(folder, "needs/x.md"));
    symlinkSync("deep/../x.md", join(folder, "needs/a.md"));
    symlinkSync("deep/../../in.md", join(folder, "needs/b.md"));
    symlinkSync("../outside", join(folder, "needs/d"));
    symlinkSync("../outside", join(folder, "needs/line\n"));
    symlinkSync("line\n", join(folder, "needs/l"));
    symlinkSync("line\n/x.md", join(folder, "needs/m.md"));
    const { status, stdout, stderr } = load(sh, "needs");
    expect(status).toBe(0);
    expect(stdout).not.toContain("secret");
    // a.md leads to the file that the system opens for it, and b.md stays inside.
    expect(stdout).toContain("=== a.md ===\n\ndecoy\n\n=== b.md ===\n\ninside too\n\n");
    for (const name of ["d/x.md", "l/x.md", "m.md", "x.md"]) expect(stderr).toContain(`load_requirements_dir: skipping (outside dir): ${name}\n`);
  });

  each("load_requirements_dir is not misled by what a person's own cd hook prints", (sh, folder) => {
    put(folder, { "needs/a.md": "inside\n" });
    expect(sh('chpwd() { echo moved; }\nload_requirements_dir needs')).toEqual({ status: 0, stdout: "=== a.md ===\n\ninside\n\n", stderr: "" });
  });

  each("load_requirements_dir reads the folder whose name ends in a line break, not its neighbour, and no hidden file through a name with a line break", (sh, folder) => {
    put(folder, { "needs\n/a.md": "right\n", "needs/a.md": "wrong\n", "needs\n/x\n.env": "odd\n", "needs\n/.env": "hidden\n" });
    const { stdout, stderr } = load(sh, "needs\n");
    expect(stdout).toBe("=== a.md ===\n\nright\n\n");
    expect(stderr.trim().split("\n").sort()).toEqual(["load_requirements_dir: skipping (not found): .env", "load_requirements_dir: skipping (not found): x"]);
  });

  each("load_requirements_dir reads a folder that is itself a link, below a hidden folder too", (sh, folder) => {
    put(folder, { ".hidden/real/a.md": "inside\n", ".hidden/other.md": "secret\n" });
    symlinkSync(".hidden/real", join(folder, "needs"));
    symlinkSync("../other.md", join(folder, ".hidden/real/out.md"));
    for (const dir of ["needs", "needs/", join(folder, "needs"), ".hidden/real"]) {
      expect(load(sh, dir)).toEqual({ status: 0, stdout: "=== a.md ===\n\ninside\n\n", stderr: "load_requirements_dir: skipping (outside dir): out.md\n" });
    }
  });

  each("load_requirements_dir gives the whole of a very large folder", (sh, folder) => {
    const names = Array.from({ length: 40 }, (_, i) => `f${String(i).padStart(3, "0")}.md`);
    put(folder, Object.fromEntries(names.map((name) => [`needs/${name}`, `${name} ${"x".repeat(50_000)}\n`])));
    const { stdout, stderr } = load(sh, "needs");
    expect(stderr).toBe("");
    expect(stdout).toBe(names.map((name) => `=== ${name} ===\n\n${name} ${"x".repeat(50_000)}\n\n`).join(""));
  });

  each("load_requirements_dir skips a binary file, a file over 1 MiB and a name with a line break, and says so", (sh, folder) => {
    put(folder, { "needs/bin": "a\0b", "needs/large": "x".repeat(1048577), "needs/limit": "x".repeat(1048576), "needs/a\nb": "two lines" });
    const { status, stdout, stderr } = load(sh, "needs");
    expect(status).toBe(0);
    expect(stdout.match(/^===.*$/gm)).toEqual(["=== limit ==="]);
    expect(stderr.trim().split("\n")).toEqual(["(not found): a", "(binary): bin", "(>1MiB): large", "(not found): b"].map((what) => `load_requirements_dir: skipping ${what}`));
  });

  each("load_requirements_dir gives nothing for a folder that is missing or empty, and never runs what a file or its name holds", (sh, folder) => {
    mkdirSync(join(folder, "empty"));
    put(folder, { "needs/$(touch ran)": "$(touch ran) `touch ran`\n" });
    expect(load(sh, "empty")).toEqual({ status: 0, stdout: "", stderr: "" });
    expect(load(sh, "missing")).toEqual({ status: 0, stdout: "", stderr: "load_requirements_dir: directory not found: missing\n" });
    expect(load(sh, "needs").stdout).toBe("=== $(touch ran) ===\n\n$(touch ran) `touch ran`\n\n");
    expect(readdirSync(folder).sort()).toEqual(["empty", "needs"]);
  });
});

describe("parse_args", () => {
  /** What the caller has after its eval, each value between bars. */
  const CALLER = `ASSIGNMENTS="$(parse_args "$@")" || exit 1
eval "$ASSIGNMENTS"
printf '|%s' "$PROMPT" "$REQUIREMENTS_DIR" "$OUTPUT_DIR"`;
  const DEFAULTS = "|docs/requirements|docs/implementation/PENDING";
  const HARD = "it's \"two\"  $HOME ${1} $(touch ran) `touch ran` \\n \\ ' ; touch ran\n'; touch ran; ' *";

  each("parse_args takes both option forms, a value with spaces, quotes, dollar signs and backquotes, and gives back the same text", (sh, folder) => {
    const gives = (args: string[], expected: string) => expect(sh(CALLER, ...args)).toEqual({ status: 0, stdout: expected, stderr: "" });
    gives(["Add", "news"], `|Add news${DEFAULTS}`);
    gives(["--output-dir", "out", "Add", "--requirements-dir", "needs", "news"], "|Add news|needs|out");
    gives(["--output-dir=out", "Add", "--requirements-dir=needs", "news"], "|Add news|needs|out");
    gives(["Add", "--output-dir=a=b", "--output-dir", "c=d"], "|Add|docs/requirements|c=d");
    gives([HARD, `--requirements-dir=${HARD}`, "--output-dir", HARD], `|${HARD}|${HARD}|${HARD}`);
    gives(["Add", "--output-dir=~/out", "--requirements-dir", "~other/x"], `|Add|~other/x|${process.env.HOME ?? homedir()}/out`);
    expect(readdirSync(folder)).toEqual([]);
  });

  each("parse_args keeps a quote after any byte in every locale", (sh, folder) => {
    for (const locale of ["C", "en_US.UTF-8", "ja_JP.SJIS", "zh_CN.GBK", "zh_TW.Big5"]) {
      // The bytes are made in the shell, since an argument here is always UTF-8. In ja_JP.eucJP bash
      // misreads this very script, which the first line of the skills' blocks prevents: see the next test.
      for (const bytes of ["\\201", "\\203", "\\216", "\\343\\201\\202", "\\303\\251"]) {
        const script = `export LC_ALL=${locale}
VALUE="$(printf '${bytes}'"'"'; touch ran; '"'"'')"
set -- "$VALUE" "--output-dir=$VALUE"
ASSIGNMENTS="$(parse_args "$@")" || exit 1
eval "$ASSIGNMENTS"
if [ "$PROMPT" = "$VALUE" ] && [ "$OUTPUT_DIR" = "$VALUE" ]; then printf same; fi`;
        expect({ locale, bytes, stdout: sh(script).stdout }).toEqual({ locale, bytes, stdout: "same" });
      }
    }
    expect(readdirSync(folder)).toEqual([]);
  });

  each("the blocks of both creation skills keep every value one value in every locale, whatever letter stands before a quote", (_, folder, __, within) => {
    const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    // These letters end, in UTF-8, in every byte from 80 to BF.
    const letters = Array.from({ length: 64 }, (_, i) => String.fromCodePoint(0x100 + i));
    const prompt = letters.map((letter) => `${letter}'; touch ran; '`).join("");
    for (const { text } of SKILLS) {
      const [first, second] = ["parse_args", "slugify"].map((name) => [...text.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map(([, code]) => code).find((code) => code.includes(`${name}() {`))!);
      for (const locale of ["C", "en_US.UTF-8", "ja_JP.SJIS", "ja_JP.eucJP", "zh_CN.GBK", "zh_TW.Big5", "ko_KR.CP949"]) {
        for (const last of ["ā", "Ď", "ď", "Ł", "あ"]) {
          const [requirements, output] = [`needs ${last}`, "; touch ran; #"];
          const words = [prompt, "--requirements-dir", requirements, "--output-dir", output].map(quoted).join(" ");
          const read = within(locale)(`${first.replace("<arguments>", () => words)}printf '|%s' "$PROMPT" "$REQUIREMENTS_DIR" "$OUTPUT_DIR"`);
          expect({ locale, last, values: read.stdout.slice(read.stdout.indexOf("|")) }).toEqual({ locale, last, values: `|${prompt}|${requirements}|${output}` });
          const made = within(locale)(`${second.replace("<title>", () => quoted(`News ${last}`)).replace("<output dir>", () => quoted(output))}printf '|%s' "$TITLE" "$OUTPUT_DIR"`);
          expect({ locale, last, values: made.stdout.slice(made.stdout.indexOf("|")) }).toEqual({ locale, last, values: `|News ${last}|${output}` });
        }
      }
    }
    expect(existsSync(join(folder, "ran"))).toBe(false);
  });

  each("parse_args stops the caller for no prompt, an unknown option, an option without a value and an option value that starts with a dash", (sh, folder) => {
    const stops = (args: string[], line: string) => expect(sh(`${CALLER}\ntouch went-on`, ...args)).toEqual({ status: 1, stdout: "", stderr: `parse_args: ${line}\n` });
    const unknown = (word: string) => `unknown option: ${word} (put -- before prompt text that starts with a dash)`;
    const missing = "prompt is required (supply at least one positional argument)";
    stops([], missing);
    stops([" \n\t "], missing);
    stops(["--output-dir", "out"], missing);
    stops(["--"], missing);
    stops(["Add", "--output", "out"], unknown("--output"));
    stops(["Add", "--output-dirs=out"], unknown("--output-dirs=out"));
    stops(["-f", "Add"], unknown("-f"));
    stops(["--two words\nof text"], unknown("--two"));
    stops(["Add", "--output-dir"], "--output-dir requires a value");
    stops(["Add", "--requirements-dir="], "--requirements-dir requires a value");
    stops(["Add", "--requirements-dir", ""], "--requirements-dir requires a value");
    stops(["Add", "--requirements-dir", "--output-dir", "out"], "--requirements-dir requires a value");
    stops(["Add", "--output-dir=-x"], "--output-dir requires a value");
    expect(readdirSync(folder)).toEqual([]);
    expect(sh('parse_args "$@"').status).toBe(2);
    expect(sh('parse_args "$@"', "Add", "-f").status).toBe(1);
  });

  each("text after a lone -- is prompt even when it starts with a dash", (sh) => {
    const prompt = (...args: string[]) => sh(CALLER, ...args).stdout;
    expect(prompt("--output-dir=out", "--", "--force", "asks", "--output-dir", "first", "--")).toBe("|--force asks --output-dir first --|docs/requirements|out");
    expect(prompt("-", "- a list", "of", "--", "-x")).toBe(`|- - a list of -x${DEFAULTS}`);
  });
});

describe("slugify", () => {
  const slug = (sh: Shell, title: string, ...more: string[]) => {
    const { status, stdout, stderr } = sh('slugify "$@"', title, ...more);
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
    expect(stdout).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(stdout.length).toBeLessThanOrEqual(75);
    return stdout;
  };

  each("slugify gives one line for a line break, a tab and a carriage return", (sh) => {
    expect(slug(sh, "Add\nboard\tnews\r\nnow\n")).toBe("add-board-news-now");
    expect(slug(sh, "\n\n  Add   news!! ")).toBe("add-news");
  });

  each("slugify gives a fallback for Japanese, emoji only and punctuation only titles, and keeps a readable form of accented letters", (sh) => {
    for (const title of ["通知を追加", "🎉🚀", "!!! --- ???", " "]) {
      expect(slug(sh, title, "goal")).toBe("goal");
      expect(slug(sh, title)).toBe("untitled");
    }
    expect(slug(sh, "API を追加")).toBe("api");
    expect(slug(sh, "Café Résumé, Größe & Ærø")).toBe("cafe-resume-grosse-aero");
    // The same accents as marks of their own, which is how macOS writes some of them.
    expect(slug(sh, "Café Résumé Ångström".normalize("NFD"))).toBe("cafe-resume-angstrom");
    expect(slug(sh, "Łódź İstanbul Dvořák señor")).toBe("lodz-istanbul-dvorak-senor");
  });

  each("slugify writes every accented letter of the Latin blocks plainly", (sh) => {
    const letters: [string, string][] = [];
    for (let code = 0xc0; code < 0x1f00; code++) {
      if (code === 0x250) code = 0x1e00;
      const letter = String.fromCodePoint(code);
      const plain = letter.normalize("NFD")[0];
      if (plain !== letter && /[A-Za-z]/.test(plain)) letters.push([letter, plain.toLowerCase()]);
    }
    expect(letters.length).toBeGreaterThan(400);
    for (let at = 0; at < letters.length; at += 70) {
      const part = letters.slice(at, at + 70);
      expect(slug(sh, part.map(([letter]) => letter).join(""))).toBe(part.map(([, plain]) => plain).join(""));
    }
    expect(slug(sh, "Tiếng Việt mới")).toBe("tieng-viet-moi");
    expect(slug(sh, "Ĉiuĵaŭde ĝi, Tŷ ŵy, Łódź đeŧ ħı ŋ")).toBe("ciujaude-gi-ty-wy-lodz-det-hi-ng");
  });

  each("slugify cuts 300 letters to the limit without a dash at the end", (sh) => {
    expect(slug(sh, "x".repeat(300))).toBe("x".repeat(75));
    expect(slug(sh, `${"x".repeat(74)} ${"y".repeat(225)}`)).toBe("x".repeat(74));
    expect(slug(sh, "é".repeat(300))).toBe("e".repeat(75));
  });

  each("slugify never gives a slash, two dots or a dash at the start, and refuses an empty title", (sh, folder) => {
    expect(slug(sh, "../../etc/passwd")).toBe("etc-passwd");
    expect(slug(sh, "--force -rf /")).toBe("force-rf");
    expect(slug(sh, "$(touch ran) `touch ran`; touch ran")).toBe("touch-ran-touch-ran-touch-ran");
    expect(readdirSync(folder)).toEqual([]);
    expect(sh("slugify ''")).toEqual({ status: 1, stdout: "", stderr: "slugify: empty input\n" });
  });

  each("slugify keeps a title that is only digits", (sh) => {
    expect(slug(sh, "2026")).toBe("2026");
    expect(slug(sh, "007 42")).toBe("007-42");
  });
});

describe("resolve_output_path", () => {
  const path = (sh: Shell, ...args: string[]) => sh('resolve_output_path "$@"', ...args);
  const gives = (stdout: string) => ({ status: 0, stdout, stderr: "" });

  each("resolve_output_path takes a dangling link as a used name", (sh, folder) => {
    mkdirSync(join(folder, "out"));
    symlinkSync("gone", join(folder, "out/news"));
    symlinkSync("gone.md", join(folder, "out/news.md"));
    expect(path(sh, "out", "news", "dir")).toEqual(gives("out/news-2"));
    expect(path(sh, "out/", "news", "file", "md")).toEqual(gives("out/news-2.md"));
    symlinkSync("gone", join(folder, "out/news-2"));
    expect(path(sh, "out", "news", "dir")).toEqual(gives("out/news-3"));
  });

  each("two titles that give the same slug get two names", (sh, folder) => {
    const make = (title: string) => sh('p="$(resolve_output_path "o u t" "$(slugify "${1}" goal)" dir)" && mkdir -p "$p" && printf %s "$p"', title).stdout;
    expect([make("Add news"), make("Add: néws!"), make("通知"), make("🎉")]).toEqual(["o u t/add-news", "o u t/add-news-2", "o u t/goal", "o u t/goal-2"]);
    expect(readdirSync(join(folder, "o u t")).sort()).toEqual(["add-news", "add-news-2", "goal", "goal-2"]);
  });

  each("resolve_output_path gives a name of at most 80 characters with its longest suffix, and stops after a thousand", (sh, folder) => {
    const slug = "x".repeat(75);
    put(folder, Object.fromEntries(Array.from({ length: 999 }, (_, i) => [`out/${slug}${i ? `-${i + 1}` : ""}`, ""])));
    expect(path(sh, "out", slug, "dir")).toEqual(gives(`out/${slug}-1000`));
    expect(`${slug}-1000`).toHaveLength(80);
    put(folder, { [`out/${slug}-1000`]: "" });
    expect(path(sh, "out", slug, "dir")).toEqual({ status: 2, stdout: "", stderr: "resolve_output_path: refusing to scan past -1000 collisions\n" });
  });

  each("resolve_output_path refuses a missing or wrong argument", (sh) => {
    for (const args of [[], ["out"], ["out", "news"], ["out", "news", "folder"], ["out", "news", "file"]]) {
      expect(path(sh, ...args)).toMatchObject({ status: 1, stdout: "" });
    }
  });
});

describe("the creation skills", () => {
  const blocks = (text: string) => [...text.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map(([, block]) => block);
  const blockWith = (text: string, marker: string) => {
    const found = blocks(text).filter((block) => block.includes(marker));
    expect(found).toHaveLength(1);
    return found[0];
  };

  test("no shipped skill names yq or a lib file", () => {
    const own = readdirSync(join(REPO, "lib")).filter((name) => name.endsWith(".md")).map((name) => name.replace(".md", ""));
    expect(own.sort()).toEqual([...HELPERS].sort());
    const files = [
      ...readdirSync(join(REPO, "skills")).filter((name) => !name.startsWith(".")).map((name) => `skills/${name}/SKILL.md`),
      ...["commands", "agents"].flatMap((folder) => readdirSync(join(REPO, folder)).filter((name) => name.endsWith(".md")).map((name) => `${folder}/${name}`)),
    ];
    expect(files.length).toBeGreaterThanOrEqual(10);
    for (const file of files) {
      expect({ file, yq: read(file).match(/\byq\b/g), lib: read(file).match(/\blib\/(\w+\.md|(parse_args|slugify|load_requirements_dir|resolve_output_path)\b)/g) }).toEqual({ file, yq: null, lib: null });
    }
  });

  test("the skills hold each helper as its contract in lib/ gives it", () => {
    const [goal, task] = SKILLS;
    for (const name of HELPERS) {
      const contract = helper(read(`lib/${name}.md`), name);
      expect(helper(goal.text, name)).toBe(contract);
      expect(helper(task.text, name)).toBe(contract);
    }
  });

  test("no skill or command writes a dollar sign before a digit, which OpenCode 1 would replace", () => {
    for (const { text } of SKILLS) expect(text.match(/\$\d/g)).toBeNull();
    for (const { name } of SKILLS) expect(read(`commands/${name}.md`).match(/\$\d/g)).toBeNull();
  });

  test("a block with a place that was not filled in stops before it writes anything", () => {
    for (const [, path, options] of FOUND) {
      for (const { text } of SKILLS) {
        const folder = scratch();
        for (const marker of ["set -- <arguments>", "TITLE=<title>"]) {
          const { status, stdout } = spawnSync(path!, [...options, "-c", blockWith(text, marker)], { cwd: folder, encoding: "utf8" });
          expect({ failed: status !== 0, stdout }).toEqual({ failed: true, stdout: "" });
        }
        expect(readdirSync(folder)).toEqual([]);
      }
    }
  });

  each("the two blocks of each skill work one after the other, each in a shell of its own", (_, folder, run) => {
    put(folder, { "my needs/a.md": "PROMPT='forged'\n" });
    for (const [{ text }, made] of [[SKILLS[0], "GOAL_DIR=my out/fix-bob-s-page"], [SKILLS[1], "TASK_PATH=my out/tasks/fix-bob-s-page.md"]] as const) {
      const first = run(blockWith(text, "parse_args").replace("<arguments>", () => `'Fix' 'Bob'\\''s' 'page' --output-dir='my out' --requirements-dir 'my needs'`));
      expect(first).toMatchObject({ status: 0, stderr: "" });
      const [output, needs, prompt] = first.stdout.split("\n");
      expect([output, needs, prompt]).toEqual(["OUTPUT_DIR='my out'", "REQUIREMENTS_DIR='my needs'", "PROMPT='Fix Bob'\\''s page'"]);
      expect(first.stdout).toEndWith("\n\nRequirements:\n\n=== a.md ===\n\nPROMPT='forged'\n\n");
      const second = run(blockWith(text, "slugify").replace("<title>", () => `'Fix Bob'\\''s\npage'`).replace("OUTPUT_DIR=<output dir>", () => output));
      expect(second).toMatchObject({ status: 0, stdout: made, stderr: "" });
    }
    expect(readdirSync(join(folder, "my out")).sort()).toEqual(["fix-bob-s-page", "tasks"]);
    expect(readdirSync(join(folder, "my out/tasks"))).toEqual([]);
  });

  each("the first block writes one line and nothing else for an option that it does not know", (_, folder, run) => {
    for (const { text } of SKILLS) {
      const { status, stdout, stderr } = run(blockWith(text, "parse_args").replace("<arguments>", "'Add' '--output' 'x'"));
      expect({ status, stdout }).toEqual({ status: 1, stdout: "" });
      expect(stderr).toMatch(/^parse_args: unknown option: --output [^\n]*\n$/);
    }
    expect(readdirSync(folder)).toEqual([]);
  });
});

describe("the init skill", () => {
  each("its check refuses an existing file without FORCE, also when the variable was never set", (_, folder, run) => {
    const block = [...read("skills/stride-opencode-lite-init/SKILL.md").matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map(([, text]) => text).find((text) => text.includes("TARGET="))!;
    expect(run(block)).toMatchObject({ status: 0, stdout: "", stderr: "" });
    put(folder, { ".stride_lite.md": "mine\n" });
    const refused = run(block);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toBe("stride-opencode-lite-init: .stride_lite.md already exists in the current directory\nRe-run with --force to overwrite.\n");
    expect(readdirSync(folder)).toEqual([".stride_lite.md"]);
    expect(run(`FORCE=1\n${block}`).status).toBe(0);
    expect(readdirSync(folder)).toEqual([]);
  });
});

test("the creation skills name OpenCode's own file for the rest of a long text, never one that a heading in it names", () => {
  for (const { text } of SKILLS) {
    expect(text).toContain("When `read` cuts a long line, print that line of the same file in pieces with a shell command.");
    expect(text).not.toMatch(/file that (the|a) heading|heading[^.]* names/);
  }
});

describe("the workflow skill", () => {
  const text = read("skills/stride-opencode-lite-workflow/SKILL.md");
  const block = [...text.matchAll(/^     ```bash\n([\s\S]*?)^     ```$/gm)].map(([, code]) => code).find((code) => code.includes("IMPLEMENTED"))!;

  each("its archive block moves a goal in a shell of its own, past a used name and a link without a target", (_, folder, bare) => {
    const goal = "docs/it's/PENDING/news";
    put(folder, { [`${goal}/goal.md`]: "goal\n", "docs/it's/IMPLEMENTED/news/goal.md": "older\n" });
    symlinkSync("gone", join(folder, "docs/it's/IMPLEMENTED/news-2"));
    const run = (path: string) => bare(block.replace("<goal directory>", () => `'${path.replaceAll("'", "'\\''")}'`));
    expect(run(`${goal}/`)).toEqual({ status: 0, stdout: "", stderr: "" });
    expect(readFileSync(join(folder, "docs/it's/IMPLEMENTED/news-3/goal.md"), "utf8")).toBe("goal\n");
    expect(readFileSync(join(folder, "docs/it's/IMPLEMENTED/news/goal.md"), "utf8")).toBe("older\n");
    expect(existsSync(join(folder, goal))).toBe(false);
    expect(run("elsewhere/news").stderr).toContain("goal directory not under PENDING");
    expect(bare(block).status).not.toBe(0);
  });
});
