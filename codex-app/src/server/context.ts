import { isAbsolute, resolve } from "node:path";
import {
  CLIENT_CAPABILITIES_META_KEY,
  inputRequired,
  inputResponse,
  type ClientCapabilities,
  type InputRequiredResult,
  type McpServer,
} from "@modelcontextprotocol/server";
import { firstLocalFolder, withoutSandboxMeta } from "./project.ts";
import type { CallToolResult, ServerContext as RequestContext } from "@modelcontextprotocol/server";
import type { FallowProblem, ProjectRef } from "../../../agent-view/src/contracts.ts";
import type { OpenTarget, ViewPayload } from "../shared/contracts.ts";
import { VIEW_META_KEY } from "../shared/view-meta.ts";
import type { Analyzer } from "./analysis.ts";
import { roundStates, type RoundState } from "./round-state.ts";
import type { StateStore } from "./state.ts";

export type Extra = RequestContext;

export interface ServerContext {
  server: McpServer;
  store: StateStore;
  analyzer: Analyzer;
  /** The `ui://` URI of the one app resource that renders every view. */
  uiUri: string;
}

/**
 * A tool result with three audiences: `structuredContent` for Codex (the model reads it),
 * `content` for MCP clients that only read text, and `_meta` with the full view for the app.
 */
export const viewResult = (
  view: ViewPayload,
  summary: Record<string, unknown>,
  text: string,
): CallToolResult => ({
  content: [{ type: "text", text }],
  structuredContent: summary,
  _meta: { [VIEW_META_KEY]: view },
});

export const problemResult = (
  problem: FallowProblem,
  project: ProjectRef | null,
  open: OpenTarget = "dashboard",
): CallToolResult =>
  viewResult(
    { view: "problem", problem, project, open },
    {
      error: problem.code,
      title: problem.title,
      detail: problem.detail,
      ...(problem.fix === null ? {} : { fix: problem.fix }),
    },
    `${problem.title}. ${problem.detail}${problem.fix === null ? "" : ` Fix: ${problem.fix}`}`,
  );

/** A plain result for app-only tools. The app reads `structuredContent`. */
export const dataResult = (data: Record<string, unknown>): CallToolResult => ({
  content: [],
  structuredContent: data,
});

export const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
} as const;

type AnyCallback = (args: unknown, extra: Extra) => unknown;

/**
 * Registers tools that the app iframe can call. Their callbacks never see Codex sandbox state from
 * the call itself, because the iframe could forge it. Only model-only tools read that state.
 */
export const appFacing = (server: McpServer): Pick<McpServer, "registerTool" | "server"> => ({
  server: server.server,
  registerTool: ((name: string, config: unknown, callback: AnyCallback) =>
    (server.registerTool as unknown as (name: string, config: unknown, callback: AnyCallback) => unknown)(
      name,
      config,
      (args, extra) => callback(args, withoutSandboxMeta(extra)),
    )) as unknown as McpServer["registerTool"],
});

/**
 * A root that the app may name: one that a server-side call resolved before (from the thread, the
 * picker or the recent list). The app cannot point the server at an arbitrary folder.
 */
export const isKnownRoot = async (
  context: ServerContext,
  root: string | undefined): Promise<boolean> => {
  if (root === undefined || !isAbsolute(root)) return false;
  const normalized = resolve(root);
  if (context.analyzer.hasSeen(normalized)) return true;
  return (await context.store.recents()).some((recent) => recent.root === normalized);
};

const ROOTS_TIMEOUT_MS = 2000;

/** The first protocol version without server requests: a tool returns `input_required` instead. */
const ROUNDS_SINCE = "2026-07-28";

/** True when the client answers forms and roots in a new request, not during the call. */
export const usesRounds = (context: ServerContext): boolean =>
  (context.server.server.getNegotiatedProtocolVersion() ?? "") >= ROUNDS_SINCE;

/** The capabilities of the client. Since 2026-07-28 each request carries them; before, `initialize` did. */
export const clientCapabilities = (
  context: ServerContext,
  extra: Extra,
): ClientCapabilities | undefined => {
  if (!usesRounds(context)) return context.server.server.getClientCapabilities();
  // The SDK checked the envelope before it called the tool, but its public type has no keys.
  const envelope = extra.mcpReq.envelope as Record<string, unknown> | undefined;
  return envelope?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined;
};

const ROOTS_KEY = "roots";

/** Leaves a tool call that needs the client roots first. `answerWithRoots` turns it into a request. */
class RootsRequired extends Error {}

/**
 * The first local folder root of the MCP client, for hosts other than Codex. The host sends its roots
 * itself, so the app iframe cannot forge them. Returns null when the client declares no roots.
 */
export const clientRoot = async (context: ServerContext, extra: Extra): Promise<string | null> => {
  if (clientCapabilities(context, extra)?.roots === undefined) return null;
  return firstLocalFolder(
    usesRounds(context) ? answeredRoots(extra) : await rootUris(context.server.server),
  );
};

const answeredRoots = (extra: Extra): string[] => {
  const state = extra.mcpReq.requestState<RoundState>();
  if (state === undefined) throw new RootsRequired();
  // This round answers a form. A question about the roots would lose that answer.
  if (state.key !== ROOTS_KEY) return [];
  const answer = inputResponse(extra.mcpReq.inputResponses, ROOTS_KEY);
  if (answer.kind !== "roots") return [];
  return answer.roots.flatMap((root) => (typeof root?.uri === "string" ? [root.uri] : []));
};

type ToolCall = (...args: unknown[]) => Promise<CallToolResult | InputRequiredResult>;

/** Makes every tool of the server ask the client for its roots when `clientRoot` needs them. */
export const answerWithRoots = (server: McpServer): void => {
  const register = server.registerTool.bind(server) as unknown as (
    name: string,
    config: unknown,
    callback: ToolCall,
  ) => unknown;
  server.registerTool = ((name: string, config: unknown, callback: ToolCall) =>
    register(name, config, async (...args) => {
      try {
        return await callback(...args);
      } catch (error) {
        if (!(error instanceof RootsRequired)) throw error;
        return inputRequired({
          inputRequests: { [ROOTS_KEY]: inputRequired.listRoots() },
          requestState: await roundStates.mint({
            tool: name,
            key: ROOTS_KEY,
            askedAt: Date.now(),
            cleanup: null,
          }),
        });
      }
    })) as unknown as McpServer["registerTool"];
};

const rootUris = async (client: McpServer["server"]): Promise<string[]> => {
  try {
    const { roots } = await client.listRoots(undefined, { timeout: ROOTS_TIMEOUT_MS });
    return roots.map((root) => root.uri);
  } catch {
    // A client that fails the request is treated as a client without roots.
    return [];
  }
};
