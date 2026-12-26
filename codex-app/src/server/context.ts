import { isAbsolute, resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import { firstLocalFolder, withoutSandboxMeta } from "./project.ts";
import type { CallToolResult, ServerContext as RequestContext } from "@modelcontextprotocol/server";
import type { FallowProblem, ProjectRef } from "../../../agent-view/src/contracts.ts";
import type { OpenTarget, ViewPayload } from "../shared/contracts.ts";
import { VIEW_META_KEY } from "../shared/view-meta.ts";
import type { Analyzer } from "./analysis.ts";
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

/**
 * The first local folder root of the MCP client, for hosts other than Codex. The host sends its roots
 * itself, so the app iframe cannot forge them. Returns null when the client declares no roots.
 */
export const clientRoot = async (context: ServerContext): Promise<string | null> => {
  const client = context.server.server;
  if (client.getClientCapabilities()?.roots === undefined) return null;
  return firstLocalFolder(await rootUris(client));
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
