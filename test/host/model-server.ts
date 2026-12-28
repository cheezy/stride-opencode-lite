// A model on 127.0.0.1 that speaks OpenAI's chat completions and follows a
// script, so a real OpenCode works a request with no account (W3402). A script
// is a generator: it yields what the model does next and gets back what
// OpenCode answered, so it can use real output and choose by it. The hook
// sections of a test project report here too, so one list says what ran when.
// Follows stride-opencode-exploratory-testing/test/host/model-server.ts.
import type { Host } from "./setup";

/** What the model does next: one call of a tool. */
export type Action =
  | { do: "shell"; command: string }
  | { do: "write"; path: string; content: string }
  | { do: "patch"; path: string; text: string }
  | { do: "read"; path: string; offset?: number }
  | { do: "skill"; name: string }
  | { do: "agent"; name: string; prompt: string };

/** What it gives at its end is what the model prints. */
export type Script = Generator<Action, string, string>;

/** One conversation. `key` is a text that only this one's requests hold; no key may be part of another. */
export interface Play {
  key: string;
  /** `received` is the person's request as OpenCode sent it to the model, `told` what it told the model about its tools, agents and skills. */
  main(received: string, told: string): Script;
  /** What each agent does, by its name. */
  agents?: Record<string, AgentPlay>;
}

export interface AgentPlay {
  /** `system` is the agent's own text as OpenCode sent it to the model. */
  script(prompt: string, system: string): Script;
  /** Holds the agent's first request back while it is true. */
  holds?(playing: Playing): boolean;
  /** Why the model's provider refuses the agent's request, for an agent that ends with an error. */
  fails?: string;
}

export interface Done {
  action: Action;
  result: string;
  /** What OpenCode 2 said when an agent started; its result then came in a later message. */
  first?: string;
}

/** One agent that worked. An agent started twice is here twice. */
export interface AgentRun {
  name: string;
  system: string;
  prompt: string;
  /** The names of the tools it may call. */
  offered: string[];
  steps: Done[];
  finished: boolean;
  /** How many agents had ended when this one started. */
  after: number;
}

/** What has happened in a conversation so far. */
export interface Playing {
  received: string;
  steps: Done[];
  agents: AgentRun[];
  /** The hook sections that ran and the agents that started, in this order. */
  flow: string[];
  /** The step whose result has not come yet. */
  pending?: Action;
  /** For how many agents the model was asked again while they still worked. */
  waits: number;
  /** What went wrong; the conversation ends at the first one. */
  problems: string[];
  finished: boolean;
}

export interface ModelServer {
  /** What OpenCode's provider settings take as `baseURL`. */
  url: string;
  play(play: Play): Playing;
  /** What a hook section calls to report that it ran in the conversation with this key. */
  hookUrl(key: string, section: string): string;
  /** Requests that belong to no conversation. */
  unknown: string[];
  stop(): Promise<void>;
}

/** A step as a call of the tool that this version of OpenCode has for it. */
export function toolCall(host: Host, action: Action): { tool: string; args: object } {
  const v1 = host === "V1";
  switch (action.do) {
    case "shell":
      return { tool: v1 ? "bash" : "shell", args: { command: action.command, ...(v1 && { description: "host test" }) } };
    case "write":
      return { tool: "write", args: { [v1 ? "filePath" : "path"]: action.path, content: action.content } };
    case "patch":
      return { tool: v1 ? "apply_patch" : "patch", args: { patchText: action.text } };
    case "read":
      return { tool: "read", args: { [v1 ? "filePath" : "path"]: action.path, ...(action.offset && { offset: action.offset }) } };
    case "skill":
      return { tool: "skill", args: { [v1 ? "name" : "id"]: action.name } };
    case "agent": {
      const common = { description: "host test", prompt: action.prompt };
      return v1
        ? { tool: "task", args: { ...common, subagent_type: action.name } }
        : { tool: "subagent", args: { ...common, agent: action.name } };
    }
  }
}

/** Marks an agent's prompt, so that its requests are told from the main conversation's. */
export const agentMark = (name: string, key: string) => `[agent ${name} of ${key}]`;

interface Message {
  role?: string;
  content?: unknown;
}

const chunk = (delta: unknown, finish: string | null) => ({
  id: "host-test",
  object: "chat.completion.chunk",
  created: 1,
  model: "fake",
  choices: [{ index: 0, delta, finish_reason: finish }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

function stream(delta: object, finish: string): Response {
  const events = [chunk({ role: "assistant", ...delta }, null), chunk({}, finish)];
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(`${body}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}

const call = ({ tool, args }: { tool: string; args: object }, id: number) => {
  const calls = [{ index: 0, id: `call_${id}`, type: "function", function: { name: tool, arguments: JSON.stringify(args) } }];
  return stream({ tool_calls: calls }, "tool_calls");
};

const say = (content: string) => stream({ content }, "stop");

/** A message's text: a string, or the text of its parts. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return JSON.stringify(content) ?? "";
  return content.map((part: { text?: unknown }) => (typeof part?.text === "string" ? part.text : "")).join("\n");
}

const textsOf = (messages: Message[], role: string) =>
  messages.filter((message) => message.role === role).map((message) => textOf(message.content)).join("\n");

/** What V2 answers at once when an agent starts; the agent's own answer comes later, in a turn of its own. */
const IN_BACKGROUND = /working in the background \(sessionID: (\w+)\)/i;
/** The later message that brings the result of the agent in this session. */
const resultOf = (session: string) => `<background-result kind="subagent" sessionID="${session}"`;

/** Follows one script: the main conversation's, or one agent's. */
class Follower {
  readonly steps: Done[] = [];
  pending?: Action;
  finished = false;
  /** The steps whose agent still worked when the model was asked again. */
  private readonly waitedAt = new Set<number>();
  /** What the model prints when the script is over. */
  private end = "finished";

  constructor(
    private readonly host: Host,
    private readonly script: Script,
  ) {
    this.take(script.next());
  }

  /** What the model answers. It throws when the script cannot go on. */
  answer(messages: Message[], offered: string[]): Response {
    if (!this.finished) {
      const result = this.resultIn(messages);
      if (result === "wait") {
        this.waitedAt.add(this.steps.length);
        return say("waiting");
      }
      if (result) {
        this.steps.push({ action: this.pending!, ...result });
        this.take(this.script.next(result.result));
      }
    }
    if (!this.pending) return say(this.end);
    const made = toolCall(this.host, this.pending);
    if (!offered.includes(made.tool)) throw new Error(`OpenCode offers no tool "${made.tool}"; it offers: ${offered.join(", ")}`);
    return call(made, this.steps.length);
  }

  get waits(): number {
    return this.waitedAt.size;
  }

  private take({ done, value }: IteratorResult<Action, string>): void {
    this.finished = done === true;
    this.pending = done ? undefined : (value as Action);
    if (done) this.end = value as string;
  }

  /** The pending step's result; "wait" when it comes later; nothing when OpenCode only asks again. */
  private resultIn(messages: Message[]): Omit<Done, "action"> | "wait" | undefined {
    const places = messages.flatMap(({ role }, place) => (role === "tool" ? [place] : []));
    const answered = this.steps.length;
    if (places.length === answered) return undefined;
    if (places.length !== answered + 1) throw new Error(`${places.length} results came for ${answered + 1} steps`);
    const place = places[answered];
    const text = textOf(messages[place].content);
    const session = this.pending?.do === "agent" && IN_BACKGROUND.exec(text)?.[1];
    if (!session) return { result: text };
    const later = messages.slice(place + 1).filter(({ role }) => role !== "assistant").map(({ content }) => textOf(content));
    const result = later.find((message) => message.includes(resultOf(session)));
    return result === undefined ? "wait" : { result, first: text };
  }
}

class Conversation {
  readonly state: Playing = { received: "", steps: [], agents: [], flow: [], waits: 0, problems: [], finished: false };
  private follower?: Follower;
  private readonly agents = new Map<AgentRun, Follower>();
  /** Set when the server stops, so that no agent is held back for ever. */
  stopped = false;

  constructor(
    private readonly host: Host,
    readonly play: Play,
  ) {}

  /** An agent's request. One with no results yet is a new start. */
  async agent(name: string, messages: Message[], offered: string[]): Promise<Response> {
    const { script, holds, fails } = this.play.agents![name];
    const { agents } = this.state;
    const prompt = textsOf(messages, "user");
    if (!messages.some(({ role }) => role === "tool")) {
      const started: AgentRun = { name, system: textsOf(messages, "system"), prompt, offered, steps: [], finished: false, after: agents.filter(({ finished }) => finished).length };
      agents.push(started);
      this.state.flow.push(`${name} starts`);
      while (holds?.(this.state) && !this.state.finished && !this.stopped) await Bun.sleep(30);
      if (fails) {
        started.finished = true;
        return Response.json({ error: { message: fails, type: "invalid_request_error" } }, { status: 400 });
      }
      try {
        this.agents.set(started, new Follower(this.host, script(prompt, started.system)));
      } catch (error) {
        return this.fail(`${name}: ${(error as Error).message}`);
      }
    }
    const run = agents.findLast((other) => other.name === name && other.prompt === prompt);
    const follower = run && this.agents.get(run);
    if (!follower) return this.fail(`${name} went on in a conversation that never started`);
    try {
      return follower.answer(messages, offered);
    } catch (error) {
      return this.fail(`${name}: ${(error as Error).message}`);
    } finally {
      run.steps = follower.steps;
      run.finished = follower.finished;
    }
  }

  main(messages: Message[], offered: string[], about: string): Response {
    const { state } = this;
    if (state.problems.length > 0) return say("finished");
    try {
      if (!this.follower) {
        state.received = textsOf(messages, "user");
        this.follower = new Follower(this.host, this.play.main(state.received, `${textsOf(messages, "system")}\n${about}`));
      }
      return this.follower.answer(messages, offered);
    } catch (error) {
      return this.fail((error as Error).message);
    } finally {
      state.steps = this.follower?.steps ?? [];
      state.pending = this.follower?.pending;
      state.waits = this.follower?.waits ?? 0;
      state.finished ||= this.follower?.finished ?? false;
    }
  }

  /** Ends the whole conversation. */
  private fail(problem: string): Response {
    this.state.problems.push(problem);
    this.state.finished = true;
    return say("finished");
  }
}

export function startModelServer(host: Host): ModelServer {
  const conversations: Conversation[] = [];
  const unknown: string[] = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const [, key, section] = /^\/hook\/([^/]+)\/([^/]+)$/.exec(pathname) ?? [];
      const reported = conversations.find(({ play }) => play.key === key);
      if (request.method === "POST" && reported) {
        reported.state.flow.push(section);
        return new Response("noted\n");
      }
      if (request.method !== "POST" || pathname !== "/v1/chat/completions") {
        unknown.push(`${request.method} ${pathname}`);
        return Response.json({ error: { message: "not found" } }, { status: 404 });
      }
      const asked = (await request.json()) as { messages?: Message[]; tools?: { function?: { name?: string; description?: string } }[] };
      const messages = asked.messages ?? [];
      const offered = (asked.tools ?? []).map((tool) => tool.function?.name ?? "");
      const first = textOf(messages.find((message) => message.role === "user")?.content);
      const conversation = conversations.find(({ play }) => first.includes(play.key));
      const names = Object.keys(conversation?.play.agents ?? {});
      // Only at the start, after the one line that V2 puts before it: a request for a title may quote the prompt.
      const start = first.split("\n", 2);
      const agent = names.find((name) => start.some((line) => line.startsWith(agentMark(name, conversation!.play.key))));
      // OpenCode also asks for a session title, with no tools: that is no turn. An agent may have no tools too.
      if (offered.length === 0 && !agent) return say("Host test");
      if (!conversation) {
        unknown.push(`a model request of no case: ${first.slice(0, 200)}`);
        return say("finished");
      }
      return agent ? conversation.agent(agent, messages, offered) : conversation.main(messages, offered, (asked.tools ?? []).map((tool) => tool.function?.description ?? "").join("\n"));
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    play(play) {
      const conversation = new Conversation(host, play);
      conversations.push(conversation);
      return conversation.state;
    },
    hookUrl: (key, section) => `http://127.0.0.1:${server.port}/hook/${key}/${section}`,
    unknown,
    stop() {
      // Without this an agent that is still held back would be looked at for ever.
      for (const conversation of conversations) conversation.stopped = true;
      return server.stop(true);
    },
  };
}
