import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

// OpenCode reads each header as YAML. OpenCode 1 lists a skill whose header it
// cannot read and then refuses to load it, and sends a command's header to the
// model as part of its text. The other suites look for lines in the header, and
// a line can be there in a header that is not YAML (W3402).
const root = resolve(import.meta.dir, "..");
const files = [
  ...["agents", "commands"].flatMap((folder) =>
    readdirSync(join(root, folder))
      .filter((name) => name.endsWith(".md"))
      .map((name) => `${folder}/${name}`),
  ),
  ...readdirSync(join(root, "skills"))
    .filter((name) => !name.startsWith("."))
    .map((name) => `skills/${name}/SKILL.md`),
];

const header = (text: string): any => {
  const [, yaml] = /^---\n([\s\S]*?)\n---\n/.exec(text) ?? [];
  if (yaml === undefined) throw new Error("there is no header");
  return Bun.YAML.parse(yaml);
};

describe("the header of", () => {
  it.each(files)("%s is YAML with a description", (file) => {
    const { description } = header(readFileSync(join(root, file), "utf8"));

    expect(typeof description).toBe("string");
    expect(description.trim()).not.toBe("");
    // The most that OpenCode's documentation allows a skill.
    if (file.startsWith("skills/")) expect(description.length).toBeLessThanOrEqual(1024);
  });

  it("every kind of file is among them", () => {
    expect(files.length).toBe(10);
  });

  it("a description with a bare colon and a space is refused", () => {
    expect(() => header("---\ndescription: Without a path: ask\n---\n")).toThrow();
    expect(header("---\ndescription: >-\n  Without a path: ask\n---\n")).toEqual({ description: "Without a path: ask" });
  });

  it("a file without one is refused", () => {
    expect(() => header("# A title\n")).toThrow("there is no header");
  });
});
