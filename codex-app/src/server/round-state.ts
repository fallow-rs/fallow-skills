import { randomBytes } from "node:crypto";
import { createRequestStateCodec } from "@modelcontextprotocol/server";
import type { CategoryId } from "../../../agent-view/src/contracts.ts";

/** What a tool needs to continue after the client answers in a new request (MCP 2026-07-28). */
export interface RoundState {
  tool: string;
  /** The input request that this state belongs to. It accepts an answer to no other one. */
  key: string;
  askedAt: number;
  /** The planner's position. The project picker has none. */
  cleanup: { root: string; analyzedAt: string; focus: CategoryId | null } | null;
}

/** Longer than `TOOL_CALL_TIMEOUT_MS` of the app, so the state never expires before the call does. */
const STATE_TTL_SECONDS = 60 * 60;

/**
 * Signs the state, because it names a project root and the client carries it between requests. An
 * answer without a signed state does not count: the app iframe could send one in its own call. One
 * process serves every round of a stdio connection, so a key per process is enough.
 */
export const roundStates = createRequestStateCodec<RoundState>({
  key: randomBytes(32),
  ttlSeconds: STATE_TTL_SECONDS,
});
