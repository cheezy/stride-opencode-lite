// Speaks to OpenCode's own server, as its screen does: lists what it found and
// works a command or a message to its end (W3402). Follows
// stride-opencode-exploratory-testing/test/host/drive.ts.
//
// The requests are those of the pinned releases: V1's routes in
// packages/opencode/src/server/routes/instance/httpapi, and V2's in
// packages/protocol/src/groups.
import { readFileSync } from "node:fs";
import type { Playing } from "./model-server";
import type { Host } from "./setup";

/** Made up for this run: whoever can reach OpenCode's server can have it run commands. */
const PASSWORD = crypto.randomUUID();
/** What makes OpenCode's server ask for it, in V1 and in V2. */
export const PASSWORD_ENV = { OPENCODE_SERVER_PASSWORD: PASSWORD, OPENCODE_PASSWORD: PASSWORD };

export type Kind = "command" | "agent" | "skill";

/** What a person types: a command with its arguments, or a message. */
export type Typed = { command: string; args: string } | { text: string };

export interface OpenCode {
  /** The names OpenCode has for `project`. */
  list(kind: Kind, project: string, signal: AbortSignal): Promise<string[]>;
  /** Works what the person typed in `project` until its script is at its end. Gives the permission prompts it met; each was allowed. */
  work(project: string, typed: Typed, playing: Playing, signal: AbortSignal): Promise<string[]>;
}

/** Looks again until there is something, or the signal stops it. */
export async function until<T>(signal: AbortSignal, look: () => T | Promise<T>): Promise<NonNullable<T>> {
  for (;;) {
    signal.throwIfAborted();
    const found = await look();
    if (found) return found;
    await Bun.sleep(50);
  }
}

/** The address of a server that writes to `logFile`, once it listens. */
export const addressIn = (logFile: string, signal: AbortSignal) =>
  until(signal, () => /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(readFileSync(logFile, "utf8"))?.[1]);

interface Prompt {
  id: string;
  sessionID: string;
}
interface Named {
  id?: string;
  name?: string;
}

export function connect(host: Host, url: string): OpenCode {
  /** One request about `project`. */
  const ask = async (signal: AbortSignal, project: string, method: string, path: string, body?: object) => {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      authorization: `Basic ${btoa(`opencode:${PASSWORD}`)}`,
    };
    // V1 takes the project from a header; V2 from the address, or from the session.
    if (host === "V1") headers["x-opencode-directory"] = encodeURIComponent(project);
    const place = host === "V2" && method === "GET" ? `?${new URLSearchParams({ "location[directory]": project })}` : "";
    const response = await fetch(url + path + place, { method, headers, body: body && JSON.stringify(body), signal });
    const text = await response.text();
    if (!response.ok) throw new Error(`OpenCode answered ${response.status} to ${method} ${path}: ${text.slice(0, 500)}`);
    const answer = text && JSON.parse(text);
    return host === "V2" ? answer?.data : answer;
  };

  return {
    async list(kind, project, signal) {
      const found = (await ask(signal, project, "GET", `${host === "V2" ? "/api" : ""}/${kind}`)) as Named[];
      return found.map(({ name, id }) => name ?? id ?? "");
    },

    async work(project, typed, playing, signal) {
      const permissions: string[] = [];
      const answered = new Set<string>();
      /** Answers what is open and not answered yet. */
      const reply = async (list: string, answer: (open: any) => [path: string, body: object]) => {
        for (const open of (await ask(signal, project, "GET", list)) as Prompt[]) {
          if (answered.has(open.id)) continue;
          answered.add(open.id);
          await ask(signal, project, "POST", ...answer(open));
        }
      };

      if (host === "V1") {
        const session = await ask(signal, project, "POST", "/session", {});
        // This request is answered when the command is over.
        let over = false;
        let failed: Error | undefined;
        const [route, body] = "text" in typed ? ["message", { parts: [{ type: "text", text: typed.text }] }] : ["command", { command: typed.command, arguments: typed.args }];
        ask(signal, project, "POST", `/session/${session.id}/${route}`, body as object)
          .catch((error) => (failed = error))
          .finally(() => (over = true));
        while (!over) {
          await reply("/permission", (open) => {
            permissions.push(`${open.permission} ${open.patterns}`);
            return [`/permission/${open.id}/reply`, { reply: "once" }];
          });
          await Bun.sleep(30);
        }
        if (failed) throw failed;
        if (!playing.finished) throw new Error("OpenCode ended the request before the script was at its end");
        return permissions;
      }

      // V2 lists the commands of a project only a moment after it is first asked about it.
      if ("command" in typed) await until(signal, async () => (await this.list("command", project, signal)).includes(typed.command));
      const session = await ask(signal, project, "POST", "/api/session", { location: { directory: project } });
      if ("text" in typed) await ask(signal, project, "POST", `/api/session/${session.id}/prompt`, { text: typed.text });
      else await ask(signal, project, "POST", `/api/session/${session.id}/command`, { name: typed.command, text: typed.args });
      while (!playing.finished) {
        await reply("/api/permission/request", (open) => {
          permissions.push(`${open.action} ${open.resources}`);
          return [`/api/session/${open.sessionID}/permission/${open.id}/reply`, { decision: "once" }];
        });
        await Bun.sleep(30);
      }
      await ask(signal, project, "POST", `/api/experimental/session/${session.id}/wait`, {});
      return permissions;
    },
  };
}
