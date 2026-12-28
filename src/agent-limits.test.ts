import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";
import { type AgentDraft, allowInAgents, allowInSettings, checkAgentCall, DECOMPOSER, EXPLORER, REVIEWER, REVIEWER_COMMANDS, type Rule } from "./agent-limits";

const [DIFF, STATUS] = REVIEWER_COMMANDS;
const DENY_ALL: Rule = { action: "*", resource: "*", effect: "deny" };

/** An OpenCode 2 that holds these agents. */
function draftOf(agents: Record<string, Rule[]>): AgentDraft {
  return {
    list: () => Object.entries(agents).map(([id, permissions]) => ({ id, permissions })),
    update: (id, change) => change({ permissions: agents[id] }),
  };
}

describe("the commands the reviewer gets", () => {
  test("the reviewer's shell rules are exact commands with no wildcard except the deny-all entry", () => {
    const settings = { agent: { [REVIEWER]: { permission: { "*": "deny", read: "allow" } as Record<string, unknown> } } };
    allowInSettings(settings);
    const expected: [string, string][] = [["*", "deny"], ["git --no-optional-locks -c core.fsmonitor=false -c diff.autoRefreshIndex=false diff --no-ext-diff --no-textconv --submodule=short HEAD", "allow"], ["git --no-optional-locks -c core.fsmonitor=false status --short", "allow"]];
    expect(Object.entries(settings.agent[REVIEWER].permission.bash as object)).toEqual(expected);

    const agents = { [REVIEWER]: [DENY_ALL] };
    allowInAgents(draftOf(agents));
    expect(agents[REVIEWER].slice(1)).toEqual(expected.map(([resource, effect]) => ({ action: "shell", resource, effect })));
    for (const command of REVIEWER_COMMANDS) expect(command).not.toMatch(/[*?]/);
  });

  test("no other agent gets them, nor one of the same name that does not deny every tool", () => {
    const others = { [EXPLORER]: { permission: { "*": "deny" } }, build: { permission: {} }, [REVIEWER]: { permission: { edit: "deny" } } };
    const before = structuredClone(others);
    allowInSettings({ agent: others });
    expect(others).toEqual(before);

    const agents: Record<string, Rule[]> = { [EXPLORER]: [DENY_ALL], build: [], [REVIEWER]: [{ action: "edit", resource: "*", effect: "deny" }] };
    const rules = structuredClone(agents);
    allowInAgents(draftOf(agents));
    expect(agents).toEqual(rules);
  });

  test("settings that name the shell for the reviewer stay as they are, and a second copy of the plugin adds nothing", () => {
    const settings = { agent: { [REVIEWER]: { permission: { "*": "deny", bash: "deny" } } } };
    allowInSettings(settings);
    expect(settings.agent[REVIEWER].permission.bash).toBe("deny");

    for (const action of ["shell", "bash"]) {
      const agents = { [REVIEWER]: [DENY_ALL, { action, resource: "*", effect: "deny" }] };
      allowInAgents(draftOf(agents));
      expect(agents[REVIEWER]).toHaveLength(2);
    }
    const agents = { [REVIEWER]: [DENY_ALL] };
    allowInAgents(draftOf(agents));
    allowInAgents(draftOf(agents));
    expect(agents[REVIEWER]).toHaveLength(4);
  });

  test("settings with no agents, no reviewer or no permissions change nothing and throw nothing", () => {
    for (const settings of [undefined, null, 7, {}, { agent: null }, { agent: [] }, { agent: {} }, { agent: { [REVIEWER]: null } }, { agent: { [REVIEWER]: {} } }, { agent: { [REVIEWER]: { permission: "deny" } } }]) {
      const before = structuredClone(settings);
      allowInSettings(settings);
      expect(settings).toEqual(before);
    }
    allowInAgents(draftOf({}));
  });
});

describe("the check of each call", () => {
  const check = (agent: string | undefined, tool: string | undefined, args: unknown, directory = "/no-such-project") => checkAgentCall(agent, tool, args, directory);
  const refused = (agent: string, tool: string, args: unknown) => expect(() => check(agent, tool, args), JSON.stringify([tool, args]));

  test("the reviewer's two commands run, with a description and a time limit too", () => {
    for (const tool of ["bash", "shell"]) {
      for (const command of REVIEWER_COMMANDS) {
        check(REVIEWER, tool, { command });
        check(REVIEWER, tool, { command, description: "Reads the changes", timeout: 1000, workdir: undefined });
      }
    }
  });

  test("the reviewer runs nothing else: no other git command, no option more, no redirect, no second command and nothing before it", () => {
    const commands = [
      "git diff", "git diff HEAD", "git diff --no-ext-diff --no-textconv HEAD", "git status --short", "git -c core.fsmonitor=false diff --no-ext-diff --no-textconv HEAD", "git -c core.fsmonitor=false status --short", `${DIFF}~1`, `${DIFF} -- .env`, `${DIFF} --output=x`, "git diff --no-ext-diff --no-textconv main..HEAD", "git show HEAD:.env", "git log -p", "git -c core.pager=x status --short", "git config --list",
      `${STATUS} > x`, `${STATUS}; ls`, `${STATUS} && ls`, `${STATUS} | tee x`, `${STATUS}\nls`, `ls; ${STATUS}`, `export A=b; ${STATUS}`, `A=b ${STATUS}`, `(${STATUS})`, `$(ls); ${DIFF}`,
      ` ${STATUS}`, `${STATUS} `, `${STATUS}\n`, "git  --no-optional-locks -c core.fsmonitor=false status --short", STATUS.toUpperCase(), "", "cat .env",
    ];
    for (const tool of ["bash", "shell"]) {
      for (const command of commands) refused(REVIEWER, tool, { command }).toThrow("the reviewer may run only");
      for (const args of [undefined, null, {}, [], "x", { command: 7 }, { command: [STATUS] }]) refused(REVIEWER, tool, args).toThrow("the reviewer may run only");
    }
  });

  test("the reviewer names no folder and no other input, where a repository of its own could stand", () => {
    for (const more of [{ workdir: "sub" }, { workdir: "" }, { cwd: "sub" }, { env: {} }, { background: true }, { run_in_background: true }]) {
      refused(REVIEWER, "bash", { command: STATUS, ...more }).toThrow("with no folder named");
    }
  });

  test("the explorer and the decomposer run no command, not even the reviewer's", () => {
    for (const agent of [EXPLORER, DECOMPOSER]) {
      for (const tool of ["bash", "shell"]) refused(agent, tool, { command: STATUS }).toThrow("this agent may run no command");
    }
  });

  test("neither moves a file with a patch, and both may change one", () => {
    const patch = (line: string) => ({ patchText: `*** Begin Patch\n*** Update File: task1.md\n${line}@@\n-a\n+b\n*** End Patch` });
    for (const agent of [EXPLORER, REVIEWER]) {
      for (const tool of ["apply_patch", "patch"]) {
        for (const to of ["package.json", ".git/hooks/pre-commit", "goal.md", "other.md"]) refused(agent, tool, patch(`*** Move to: ${to}\n`)).toThrow("may not move a file");
        refused(agent, tool, patch("  *** Move to: a.md\r\n")).toThrow("may not move a file");
        check(agent, tool, patch(""));
        check(agent, tool, patch("+*** Move to: package.json\n"));
        for (const args of [undefined, null, {}, { patchText: 7 }]) check(agent, tool, args);
      }
    }
  });

  test("each agent uses its own tools and no other, also none that a later OpenCode adds", () => {
    const files = ["read", "grep", "glob", "edit", "write", "patch", "apply_patch"];
    for (const agent of [EXPLORER, REVIEWER]) for (const tool of files) check(agent, tool, {});
    for (const tool of files) refused(DECOMPOSER, tool, {}).toThrow(`may not use the tool ${tool}`);
    for (const agent of [DECOMPOSER, EXPLORER, REVIEWER]) {
      for (const tool of ["opencode_worktree_remove", "a_later_tool", "task", "subagent", "skill", "webfetch", "Read", "", undefined]) {
        refused(agent, tool as string, {}).toThrow("may not use the tool");
      }
      check(agent, "invalid", { tool: "read", error: "made up" });
    }
  });

  test("neither writes to a path that starts with the name of a machine", () => {
    for (const agent of [EXPLORER, REVIEWER]) {
      for (const path of ["local:/made-up/project/task1.md", "local:task1.md", "file:///made-up/project/task1.md", "a-1.b:docs/task1.md", ":task1.md"]) {
        expect(() => check(agent, "write", { filePath: path }, "/made-up/project"), path).toThrow("a name and a colon at its start");
        expect(() => check(agent, "patch", { patchText: `*** Update File: ${path}\n+b` }, "/made-up/project"), path).toThrow("a name and a colon at its start");
        check("build", "write", { filePath: path }, "/made-up/project");
      }
      for (const path of ["docs/a:b/task1.md", "docs/task:1.md", "/made-up/project/local:/task1.md"]) check(agent, "write", { filePath: path }, "/made-up/project");
    }
  });

  test("neither writes to a path that goes up or starts at the home folder", () => {
    // Neither path has to exist, and the project does not either.
    const project = "/made-up/project";
    const refused = ["linked/../task1.md", `${project}/linked/../task1.md`, "../project/docs/task1.md", "docs/..", "docs\\..\\task1.md", "~/project/docs/task1.md", "~", "~someone/task1.md"];
    for (const agent of [EXPLORER, REVIEWER]) {
      for (const path of refused) {
        for (const tool of ["edit", "write"]) expect(() => check(agent, tool, { filePath: path }, project), path).toThrow("may not write to a path with");
        for (const tool of ["patch", "apply_patch"]) {
          expect(() => check(agent, tool, { patchText: `*** Begin Patch\n*** Add File: ${path}\n+b\n*** End Patch` }, project), path).toThrow("may not write to a path with");
        }
        check("build", "write", { filePath: path }, project);
        check(agent, "read", { filePath: path }, project);
      }
      // A file outside the project has no link inside it. OpenCode itself asks about such a file.
      check(agent, "write", { filePath: "/made-up/other/task1.md" }, project);
      check(agent, "write", { filePath: "/made-up/project-2/task1.md" }, project);
    }
  });

  test("neither writes through a link, whether the file or a folder on the way is one", () => {
    const top = mkdtempSync(join(tmpdir(), "agent-limits-"));
    try {
      const project = join(top, "project");
      for (const folder of ["docs", "real", "sub"]) mkdirSync(join(project, folder), { recursive: true });
      writeFileSync(join(project, "docs/task1.md"), "a task\n");
      symlinkSync("../package.json", join(project, "docs/missing.md"));
      symlinkSync("task1.md", join(project, "docs/other.md"));
      symlinkSync("real", join(project, "linked"));
      symlinkSync("../docs/task1.md", join(project, "real/deep.md"));
      symlinkSync("project", join(top, "way-in"));
      const linked = ["docs/missing.md", "docs/other.md", "linked/task1.md", "linked/new/task1.md", "./linked/task1.md", join(project, "docs/other.md")];
      const plain = ["docs/task1.md", "docs/new.md", "real/task1.md", "new/folder/task1.md", "docs/..task1.md", "docs/~task1.md", join(project, "docs/task1.md")];

      for (const agent of [EXPLORER, REVIEWER]) {
        for (const tool of ["edit", "write"]) {
          for (const key of ["filePath", "file_path", "path", "file"]) {
            for (const path of linked) expect(() => check(agent, tool, { [key]: path }, project), `${tool} ${key} ${path}`).toThrow("may not write through a link");
            for (const path of plain) check(agent, tool, { [key]: path }, project);
          }
        }
        for (const tool of ["patch", "apply_patch"]) {
          for (const action of ["Add", "Update", "Delete"]) {
            const patch = (path: string) => ({ patchText: `*** Begin Patch\n*** Update File: docs/task1.md\n@@\n+a\n*** ${action} File: ${path}\r\n+b\n*** End Patch` });
            for (const path of linked) expect(() => check(agent, tool, patch(path), project), `${tool} ${action} ${path}`).toThrow("may not write through a link");
            for (const path of plain) check(agent, tool, patch(path), project);
          }
        }
        // Reading through a link stays possible, and so does a project that is itself reached through one.
        check(agent, "read", { filePath: "docs/other.md" }, project);
        check(agent, "write", { filePath: "docs/task1.md" }, join(top, "way-in"));
        check(agent, "write", { filePath: join(top, "way-in/docs/task1.md") }, join(top, "way-in/sub"));
        check(agent, "write", { filePath: "docs/task1.md" }, `${project}/`);
      }
      check("build", "write", { filePath: "docs/other.md" }, project);
    } finally {
      rmSync(top, { recursive: true });
    }
  });

  test("any other agent is left alone", () => {
    for (const agent of [undefined, "", "build", "task-reviewer", `${REVIEWER}-2`]) {
      check(agent, "bash", { command: "ls", workdir: "sub" });
      check(agent, "apply_patch", { patchText: "*** Move to: package.json" });
      for (const tool of ["opencode_worktree_remove", "a_later_tool", undefined]) check(agent, tool, {});
    }
  });
});
