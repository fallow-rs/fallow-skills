import { randomBytes } from "node:crypto";
import { createRequestStateCodec } from "@modelcontextprotocol/server";
import type { CategoryId } from "../../../agent-view/src/contracts.ts";

/** What a tool needs to continue after the client answers a form in a new request (MCP 2026-07-28). */
export interface FormState {
  tool: string;
  askedAt: number;
  /** The planner's position. The project picker has none. */
  cleanup: { root: string; analyzedAt: string; focus: CategoryId | null } | null;
}

/** Longer than `TOOL_CALL_TIMEOUT_MS` of the app, so the state never expires before the call does. */
const STATE_TTL_SECONDS = 60 * 60;

/**
 * Signs the state, because it names a project root and the client carries it between requests. One
 * process serves every round of a stdio connection, so a key per process is enough.
 */
export const formStates = createRequestStateCodec<FormState>({
  key: randomBytes(32),
  ttlSeconds: STATE_TTL_SECONDS,
});
