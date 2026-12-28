// OpenCode 2's side of the plugin (D577): it passes the tool calls of OpenCode 2
// to the handlers of ./index and holds no rule of its own.
//
// A throw in `execute.before` stops the call. A throw in `execute.after` is a
// defect in OpenCode 2 rather than a tool error (packages/plugin/src/promise/adapter.ts
// at v2.6.7), and the handler for it never throws.
import { allowInAgents, checkAgentCall, keepOwnTools, type AgentDraft } from "./agent-limits";
import { HOOKS_ACTIVE_ENV, hooksActiveValue } from "./hooks-active";
import { createHandlers, type Handlers } from "./index";

interface ToolEvent {
  tool: string;
  /** The agent that calls. */
  agent?: string;
  /** What the model wrote, so it can be anything. */
  input: unknown;
  /** Only after the call. */
  status?: string;
}

/** What this plugin uses of OpenCode 2's plugin context. The package with its types is not needed to run. */
export interface V2Context {
  location: { directory: string };
  tool: { hook(name: "execute.before" | "execute.after", run: (event: ToolEvent) => Promise<void>): Promise<unknown> };
  /** Runs before each request to the model, with the tools by their names. */
  session: { hook(name: "context", run: (event: { agent?: string; tools?: unknown }) => void): Promise<unknown> };
  agent: { transform(change: (draft: AgentDraft) => void): Promise<unknown> };
  shell: { hook(name: "create.before", run: (event: { env: Record<string, string> }) => void): Promise<unknown> };
}

/**
 * What OpenCode 2 calls once for each folder it opens. It calls the returned
 * function when the plugin unloads.
 *
 * `location.directory` is the session's folder, as OpenCode 1's `directory` is.
 *
 * OpenCode 1 calls it too (seen in 1.19.6), with a context that has no location,
 * no tools and no shell. Its own part works there, so this one stays silent.
 *
 * Never throws. When a hook is missing or cannot be registered, this copy runs
 * no section at all: a half-loaded plugin would run some and not others.
 */
export async function setup(ctx: V2Context): Promise<() => void> {
  if (ctx && !ctx.location && !ctx.tool && !ctx.shell) return () => {};

  let handlers: Handlers | undefined;
  let ready = false;
  // Read once: a copy updated on disk is not the one that is running.
  const active = hooksActiveValue();

  /**
   * Gives the reviewer its commands, at the first tool call. OpenCode reads its
   * agent files after it loads plugins, so an earlier change finds no reviewer.
   * An agent is started by a tool call, so its own start is soon enough.
   */
  let added: Promise<unknown> | undefined;
  const addCommands = async () => {
    try {
      await ctx.agent.transform(allowInAgents);
    } catch (error) {
      process.stderr.write(`stride-opencode-lite: the reviewer has no shell, because the plugin could not add its commands: ${String(error)}\n`);
    }
  };
  try {
    const { directory } = ctx.location;
    if (typeof directory !== "string") throw new Error("OpenCode named no project folder");
    const own = (handlers = createHandlers(directory));

    await ctx.tool.hook("execute.before", async ({ tool, agent, input }) => {
      checkAgentCall(agent, tool, input, directory);
      await (added ??= addCommands());
      await own.before({ tool, args: input });
    });
    await ctx.tool.hook("execute.after", async ({ tool, input, status }) => {
      // OpenCode 1 does not report a call that failed either.
      if (status === "completed") await own.after({ tool, args: input });
    });
    await ctx.session.hook("context", ({ agent, tools }) => keepOwnTools(agent, tools));
    await ctx.shell.hook("create.before", ({ env }) => {
      if (ready) env[HOOKS_ACTIVE_ENV] = active;
    });
    ready = true;
  } catch (error) {
    handlers?.unload();
    process.stderr.write(`stride-opencode-lite: no hook section will run, because the plugin could not register its hooks: ${String(error)}\n`);
  }
  return () => {
    ready = false;
    handlers?.unload();
  };
}
