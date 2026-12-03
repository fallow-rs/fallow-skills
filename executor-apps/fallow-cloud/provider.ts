import { bearer, defineProvider, object, secrets, string } from "apps";
import { mcpHealth } from "apps/mcp";

export const FALLOW_CLOUD_MCP_URL = "https://api.fallow.cloud/mcp";

export const fallowCloud = defineProvider({
  name: "Fallow Cloud",
  hosts: ["api.fallow.cloud"],
  auth: {
    apiKey: secrets({
      label: "API key",
      guide:
        "Use a read-only API key (`fallow_read_k1_...`) with the Read-only (coding agents) scope. A live key (`fallow_live_k1_...`) also works, but can write through the REST API. Ingest-only keys (`fallow_pub_k1_...`) are refused.",
      fields: object({
        token: string({
          minLength: 1,
          title: "API key",
          description:
            "Create a read-only key under [Fallow Cloud API keys](https://fallow.cloud/settings#api-keys). Starts with `fallow_read_k1_`.",
        }),
      }),
      request: ({ token }) => bearer(token),
    }),
  },
  health: (check) =>
    mcpHealth(check, {
      url: FALLOW_CLOUD_MCP_URL,
      headers: check.account.headers(),
    }),
});
