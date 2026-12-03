import {
  accountRouter,
  defineApp,
  dynamicSkills,
  router,
  toolAnnotations,
  withApprovals,
} from "apps";
import { mcpRouter } from "apps/mcp";
import { always } from "apps/operations/approval";
import { githubSkills } from "apps/skills";
import { icons } from "./icon.js";
import { FALLOW_CLOUD_MCP_URL, fallowCloud } from "./provider.js";

const FALLOW_CLOUD_SETUP_SKILL = "fallow-cloud-setup";

export default defineApp(
  { user: { accounts: { fallowCloud: fallowCloud.many() } }, icons },
  async (ctx) => ({
    tools: router(
      await accountRouter(
        ctx.user?.accounts.fallowCloud ?? [],
        async (account) =>
          withApprovals(
            await mcpRouter({
              url: FALLOW_CLOUD_MCP_URL,
              account,
              headers: account.headers(),
              cache: ctx.cache,
              signal: ctx.signal,
            }),
            (tool) => (toolAnnotations(tool)?.readOnlyHint === true ? undefined : always()),
          ),
        { signal: ctx.signal },
      ),
      {
        title: "Fallow Cloud",
        description:
          "Production runtime coverage, error groups, CPU profiles, branch usage, runtime dependencies, and deployment verification for Fallow Cloud organizations.",
        instructions:
          "Call list_repos first to find the owner/repo identifier for the connected organization. All hosted Fallow Cloud MCP tools are read-only and serve production evidence as context. Read the fallow-cloud-setup skill when setting up a new repository.",
        icons,
      },
    ),
    dynamicSkills: dynamicSkills({
      list: async () => {
        const skills = await githubSkills({
          repo: "fallow-rs/fallow-skills",
          path: "fallow/skills",
          fetch: ctx.fetch,
          signal: ctx.signal,
          cache: ctx.cache,
        });
        return skills.filter((skill) => skill.name === FALLOW_CLOUD_SETUP_SKILL);
      },
    }),
  }),
);
