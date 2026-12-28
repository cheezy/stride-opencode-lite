import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

/**
 * Every shipped name leads to this plugin and to nothing else. OpenCode has one
 * list of agents, one of commands and one of skills, whoever installed them.
 */

const REPO = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(REPO, path), "utf8");
const stems = (dir: string) => readdirSync(join(REPO, dir)).filter((file) => file.endsWith(".md")).map((file) => basename(file, ".md")).sort();
const skills = () => readdirSync(join(REPO, "skills"), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => name).sort();
/** Every text that an installer copies. */
const shipped = () => [
  ...["agents", "commands", "lib"].flatMap((dir) => stems(dir).map((name) => `${dir}/${name}.md`)),
  ...skills().map((name) => `skills/${name}/SKILL.md`),
];

/** The names of OpenCode's own, in 1.19.6 and 2.6.7. */
const OPENCODE = {
  agents: ["build", "compaction", "explore", "general", "plan", "summary", "title"],
  commands: ["init", "review"],
};
/** The names of the full plugin, stride-opencode. */
const FULL_PLUGIN = {
  agents: ["hook-diagnostician", "task-decomposer", "task-enricher", "task-explorer", "task-reviewer"],
  commands: ["create-goals", "create-tasks", "work-continuously"],
  skills: ["claiming-tasks", "completing-tasks", "creating-goals", "creating-tasks", "enriching-tasks", "subagent-workflow", "workflow"].map((name) => `stride-${name}`),
};

const OLD_NAME = /(?<!-)\b(task-explorer|task-reviewer|create-decomposer)\b/;
/** The paragraphs that speak of another plugin's agents, by how each starts. */
const OF_OTHERS = ["stride-lite fires its two blocking sections", "**Every agent's name starts with", "**A reading worth being able to overturn.**"];

describe("names", () => {
  it("the agent files are exactly the three new names", () => {
    expect(stems("agents")).toEqual(["create-decomposer", "task-explorer", "task-reviewer"].map((name) => `stride-opencode-lite-${name}`));
  });

  it("are, for the init command, one that leaves OpenCode's own alone", () => {
    expect(stems("commands")).toEqual(["create-goal", "create-task", "stride-lite-init"]);
  });

  it("no Lite command, agent or skill has the name of an OpenCode built-in or of a stride-opencode file", () => {
    const [agents, commands] = [stems("agents"), stems("commands")];
    expect(agents.filter((name) => [...OPENCODE.agents, ...FULL_PLUGIN.agents].includes(name))).toEqual([]);
    expect(commands.filter((name) => [...OPENCODE.commands, ...FULL_PLUGIN.commands].includes(name))).toEqual([]);
    expect(skills().filter((name) => FULL_PLUGIN.skills.includes(name))).toEqual([]);
    for (const name of [...agents, ...skills()]) expect(name).toStartWith("stride-opencode-lite-");
  });

  it("no skill, command, agent or lib text names task-explorer, task-reviewer or create-decomposer without the prefix", () => {
    expect(shipped().length).toBeGreaterThan(10);
    for (const path of shipped()) {
      const old = read(path).split("\n").filter((line) => OLD_NAME.test(line));
      expect({ path, old }).toEqual({ path, old: [] });
    }
  });

  it("of agents that only another plugin has are in a shipped text only where it says that Lite lacks them", () => {
    const others = /`?(hook-diagnostician|task-enricher|task-decomposer)\b|\bthe diagnostician\b/;
    for (const path of shipped()) {
      expect(read(path)).not.toMatch(/\b(the stride|stride-lite'?s?|full plugin'?s?) `?@?stride-opencode-lite-(task-|create-decomposer)/);
      const wrong = read(path).split("\n").filter((line) => others.test(line) && !/not (\*\*)?ported|\*\*No `/.test(line));
      expect({ path, wrong }).toEqual({ path, wrong: [] });
    }
  });

  it("are the new ones in the README, but for what it says of an older install", () => {
    const [before, ...rest] = read("README.md").split("4. **Delete the old agents and the old init command.**");
    expect(rest).toHaveLength(1);
    const [step, ...after] = rest[0].split(/^5\. /m);
    expect(after).toHaveLength(1);
    expect(step).toMatch(OLD_NAME);
    expect(`${before}${after[0]}`.split("\n").filter((line) => OLD_NAME.test(line))).toEqual([]);
    expect(after[0]).not.toMatch(/`init`|^init\b/m);
  });

  it("are the new ones in AGENTS.md, but for what it says of another plugin", () => {
    const old = read("AGENTS.md").split("\n\n").filter((paragraph) => OLD_NAME.test(paragraph));
    expect(old.map((paragraph) => OF_OTHERS.find((start) => paragraph.startsWith(start)) ?? paragraph)).toEqual(OF_OTHERS);
  });

  it("no longer make the README advise one place for the install", () => {
    const note = read("README.md").split("\n\n").find((paragraph) => paragraph.startsWith("**A note on names.**"))!;
    expect(note).toContain("each of\nthem in the project or for all projects");
    expect(read("README.md")).not.toMatch(/prefer a project-local/i);
  });
});
