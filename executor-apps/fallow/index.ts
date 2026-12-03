import { defineApp, dynamicSkills, toolAnnotations, withApprovals } from "apps";
import { mcpRouter, type OperationKinds } from "apps/mcp";
import { always } from "apps/operations/approval";
import { githubSkills } from "apps/skills";
import { icons } from "./icon.js";

const DOCS_MCP_URL = "https://fallow.tools/docs/mcp";

const docsToolKinds: OperationKinds = {
  search_docs: "query",
  read_page: "query",
  list_pages: "query",
  grep_docs: "query",
  get_cli_flag: "query",
  read_skill: "query",
  submit_feedback: "query",
};

export default defineApp({ icons }, async (ctx) => ({
  tools: withApprovals(
    await mcpRouter(
      {
        url: DOCS_MCP_URL,
        cache: ctx.cache,
        signal: ctx.signal,
      },
      docsToolKinds,
    ),
    (tool) => (toolAnnotations(tool)?.destructiveHint === true ? always() : undefined),
  ),
  dynamicSkills: dynamicSkills({
    list: () =>
      githubSkills({
        repo: "fallow-rs/fallow-skills",
        path: "fallow/skills",
        fetch: ctx.fetch,
        signal: ctx.signal,
        cache: ctx.cache,
      }),
  }),
}));
