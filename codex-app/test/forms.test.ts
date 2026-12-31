import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { ViewPayload } from "../src/shared/contracts.ts";

const plugin = new URL("../../fallow/", import.meta.url);
const server = new URL("codex-app/server.mjs", plugin);
const hasFallow = (() => {
  try {
    execFileSync("fallow", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const createProject = (name: string): string => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fallow-app-forms-")));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name, type: "module", main: "src/index.ts" }));
  writeFileSync(join(root, "src", "index.ts"), "console.log(1);\n");
  writeFileSync(join(root, "src", "legacy.ts"), "export const old = 1;\n");
  return root;
};

type Field = {
  default?: unknown;
  oneOf?: Array<{ const: string }>;
  "x-openai-input"?: { options: Array<{ uri: string }> };
};
type Schema = { properties: Record<string, Field> };
type Shown = { method: string; schema: Schema };
type Answer = { action: "accept"; content: Record<string, unknown> } | { action: "decline" };

const LEGACY = "2025-11-25";
const ROUNDS = "2026-07-28";

const FORMS = { elicitation: { form: {} }, extensions: { "openai/elicitation": { form: {} } } };

const decline = (): Answer => ({ action: "decline" });

const startServer = (): StdioClientTransport =>
  new StdioClientTransport({
    command: process.execPath,
    args: [server.pathname],
    cwd: plugin.pathname,
    env: {
      ...process.env,
      FALLOW_CODEX_APP_STATE: join(mkdtempSync(join(tmpdir(), "fallow-app-state-")), "state.json"),
    } as Record<string, string>,
    stderr: "inherit",
  });

/** Answers `roots/list` with `roots` and counts the requests. */
const serveRoots = (client: Client, roots: string[]): (() => number) => {
  let requests = 0;
  client.setRequestHandler("roots/list", async () => {
    requests += 1;
    return { roots: roots.map((root) => ({ uri: pathToFileURL(root).href, name: "root" })) };
  });
  return () => requests;
};

/** A host that answers each form with `answer` and records what it was asked. */
const connectHost = async (
  protocol: string,
  {
    answer = decline,
    roots,
    autoFulfill = true,
    capabilities = FORMS,
  }: {
    answer?: (schema: Schema) => Answer;
    roots?: string[];
    autoFulfill?: boolean;
    capabilities?: Record<string, unknown>;
  } = {},
): Promise<{ client: Client; shown: Shown[]; rootRequests: () => number }> => {
  const shown: Shown[] = [];
  const client = new Client(
    { name: "forms-host", version: "1.0.0" },
    {
      capabilities: roots === undefined ? capabilities : { ...capabilities, roots: {} },
      versionNegotiation: { mode: protocol === LEGACY ? "legacy" : { pin: protocol } },
      inputRequired: { autoFulfill },
    },
  );
  const respond = (method: string, schema: Schema): Answer => {
    shown.push({ method, schema });
    return answer(schema);
  };
  client.setRequestHandler("elicitation/create", async ({ method, params }) => {
    const { requestedSchema } = params as { requestedSchema?: unknown };
    assert.deepEqual(requestedSchema, { type: "object", properties: {} });
    const extended = params._meta?.["openai/elicitation"] as { requestedSchema: Schema };
    return respond(method, extended.requestedSchema) as never;
  });
  client.fallbackRequestHandler = async ({ method, params }) =>
    respond(method, (params as { requestedSchema: Schema }).requestedSchema) as never;
  const rootRequests = roots === undefined ? () => 0 : serveRoots(client, roots);
  await client.connect(startServer());
  assert.equal(client.getNegotiatedProtocolVersion(), protocol);
  return { client, shown, rootRequests };
};

const inThread = (root: string): Record<string, unknown> => ({
  "codex/sandbox-state-meta": { sandboxCwd: pathToFileURL(root).href },
});

const view = (result: CallToolResult): ViewPayload => result._meta?.["fallow/view"] as ViewPayload;

const cleanupAnswer = (schema: Schema): Answer =>
  "focus" in schema.properties
    ? { action: "accept", content: { focus: "dead-code" } }
    : {
        action: "accept",
        content: {
          findings: schema.properties["findings"]?.["x-openai-input"]?.options.map((option) => option.uri),
          approach: "plan",
          constraints: ["Skip test files"],
        },
      };

type Selection = {
  status?: string;
  category?: string;
  approach?: string;
  constraints?: string[];
  formsSupported?: boolean;
  findings?: Array<{ location: string }>;
};

type Rounds = {
  resultType: string;
  requestState: string;
  inputRequests: Record<string, unknown>;
};

describe(
  "forms",
  {
    skip: !existsSync(server)
      ? "run npm run build first"
      : hasFallow
        ? false
        : "fallow is not installed",
  },
  () => {
    for (const [protocol, method] of [
      [LEGACY, "openai/elicitation/create"],
      [ROUNDS, "elicitation/create"],
    ] as const) {
      describe(`MCP ${protocol}`, () => {
        it("plans a cleanup in two forms", async () => {
          const project = createProject("forms-shop");
          const { client, shown } = await connectHost(protocol, { answer: cleanupAnswer });
          try {
            const result = await client.callTool({
              name: "fallow_plan_cleanup",
              arguments: {},
              _meta: inThread(project),
            });
            const selection = result.structuredContent as Selection;
            assert.deepEqual(
              shown.map((form) => [form.method, Object.keys(form.schema.properties)]),
              [
                [method, ["focus"]],
                [method, ["findings", "approach", "constraints"]],
              ],
            );
            assert.equal(selection.category, "dead-code");
            assert.equal(selection.approach, "plan");
            assert.deepEqual(selection.constraints, ["Skip test files"]);
            assert.ok(selection.findings?.some((finding) => finding.location.startsWith("src/legacy.ts")));
          } finally {
            await client.close();
          }
        });

        it("reports a form that the host declined at once", async () => {
          const project = createProject("forms-shop");
          const { client, shown } = await connectHost(protocol);
          try {
            for (const args of [{}, { category: "dead-code" }]) {
              const result = await client.callTool({
                name: "fallow_plan_cleanup",
                arguments: args,
                _meta: inThread(project),
              });
              assert.equal((result.structuredContent as Selection).status, "form_not_shown");
            }
            assert.equal(shown.length, 2);
          } finally {
            await client.close();
          }
        });

        it("opens the folder that the user picks", async () => {
          const project = createProject("picked-shop");
          const { client, shown } = await connectHost(protocol, {
            answer: () => ({ action: "accept", content: { project: pathToFileURL(project).href } }),
            // The picker must keep its answer when the client also has roots.
            roots: [createProject("other-shop")],
          });
          try {
            const result = (await client.callTool({
              name: "fallow_app_choose_project",
              arguments: { open: "impact" },
            })) as CallToolResult;
            assert.equal(shown.length, 1);
            const payload = view(result);
            assert.equal(payload.view, "impact");
            if (payload.view === "impact") assert.equal(payload.impact.project.root, project);
          } finally {
            await client.close();
          }
        });

        it("uses the client root for a cleanup", async () => {
          const project = createProject("root-shop");
          const { client, shown, rootRequests } = await connectHost(protocol, {
            answer: cleanupAnswer,
            roots: [project],
          });
          try {
            const result = await client.callTool({ name: "fallow_app_plan_cleanup", arguments: {} });
            assert.equal(shown.length, 2);
            assert.equal(rootRequests(), 1);
            assert.ok(((result.structuredContent as Selection).findings?.length ?? 0) > 0);
          } finally {
            await client.close();
          }
        });

        it("shows no form to a client without OpenAI forms", async () => {
          const project = createProject("plain-shop");
          for (const extensions of [{}, { "openai/elicitation": {} }]) {
            const { client } = await connectHost(protocol, {
              capabilities: { elicitation: { form: {} }, extensions },
            });
            try {
              const result = await client.callTool({
                name: "fallow_plan_cleanup",
                arguments: {},
                _meta: inThread(project),
              });
              assert.equal((result.structuredContent as Selection).formsSupported, false);
            } finally {
              await client.close();
            }
          }
        });

        it("does not open another project when the picked folder is gone", async () => {
          const recent = createProject("recent-shop");
          const gone = pathToFileURL(join(recent, "gone")).href;
          const { client } = await connectHost(protocol, {
            answer: () => ({ action: "accept", content: { project: gone } }),
          });
          try {
            await client.callTool({ name: "fallow_analyze", arguments: {}, _meta: inThread(recent) });
            const result = (await client.callTool({
              name: "fallow_app_choose_project",
              arguments: {},
            })) as CallToolResult;
            assert.equal(view(result).view, "picker");
          } finally {
            await client.close();
          }
        });
      });
    }

    it("rejects a changed request state", async () => {
      const project = createProject("signed-shop");
      const { client } = await connectHost(ROUNDS, { autoFulfill: false });
      const call = { name: "fallow_plan_cleanup", arguments: {}, _meta: inThread(project) };
      const answers = { category: { action: "accept", content: { focus: "dead-code" } } };
      try {
        const first = (await client.callTool(call, { allowInputRequired: true })) as unknown as Rounds;
        assert.equal(first.resultType, "input_required");
        assert.deepEqual(Object.keys(first.inputRequests), ["category"]);
        const retry = (requestState: string): Promise<unknown> =>
          client.callTool(
            { ...call, inputResponses: answers, requestState } as never,
            { allowInputRequired: true },
          );
        const [version, body = "", mac] = first.requestState.split(".");
        const decoded = Buffer.from(body, "base64url").toString("utf8");
        assert.ok(decoded.includes(project));
        const forged = Buffer.from(decoded.replace(project, tmpdir())).toString("base64url");
        await assert.rejects(retry([version, forged, mac].join(".")), /Invalid or expired requestState/);
        const second = (await retry(first.requestState)) as Rounds;
        assert.deepEqual(Object.keys(second.inputRequests), ["findings"]);
      } finally {
        await client.close();
      }
    });

    it("ignores an answer to a question that the server did not ask", async () => {
      const project = createProject("forged-shop");
      const { client } = await connectHost(ROUNDS, { autoFulfill: false, roots: [] });
      const send = async (call: Record<string, unknown>): Promise<Rounds> =>
        (await client.callTool(call as never, { allowInputRequired: true })) as unknown as Rounds;
      const uri = pathToFileURL(project).href;
      const picker = { name: "fallow_app_choose_project", arguments: { open: "impact" } };
      const pickerAnswer = { project: { action: "accept", content: { project: uri } } };
      const roots = { roots: { roots: [{ uri }] } };
      try {
        const picked = await send({ ...picker, inputResponses: pickerAnswer });
        assert.deepEqual(Object.keys(picked.inputRequests), ["project"]);
        const health = { name: "fallow_code_health", arguments: {} };
        const asked = await send({ ...health, inputResponses: roots });
        assert.deepEqual(Object.keys(asked.inputRequests), ["roots"]);
        // The state of one question does not open another one.
        const crossed = await send({ ...picker, inputResponses: pickerAnswer, requestState: asked.requestState });
        assert.deepEqual(Object.keys(crossed.inputRequests), ["project"]);
        const swapped = await send({ ...health, inputResponses: roots, requestState: picked.requestState });
        assert.equal(view(swapped as unknown as CallToolResult).view, "picker");
      } finally {
        await client.close();
      }
    });

    it("keeps the selection when a refresh changes the report", async () => {
      const project = createProject("refreshed-shop");
      const { client } = await connectHost(ROUNDS, { autoFulfill: false });
      const call = { name: "fallow_plan_cleanup", arguments: { category: "dead-code" }, _meta: inThread(project) };
      try {
        const asked = (await client.callTool(call, { allowInputRequired: true })) as unknown as Rounds;
        const request = asked.inputRequests["findings"] as {
          params: { _meta: { "openai/elicitation": { requestedSchema: Schema } } };
        };
        const answer = cleanupAnswer(request.params._meta["openai/elicitation"].requestedSchema);
        writeFileSync(join(project, "src", "index.ts"), 'import { old } from "./legacy";\nconsole.log(old);\n');
        await client.callTool({ name: "fallow_analyze", arguments: { refresh: true }, _meta: inThread(project) });
        const result = (await client.callTool({
          ...call,
          inputResponses: { findings: answer },
          requestState: asked.requestState,
        } as never)) as CallToolResult;
        const { findings } = result.structuredContent as Selection;
        assert.ok(findings?.some((finding) => finding.location.startsWith("src/legacy.ts")));
      } finally {
        await client.close();
      }
    });

    it("tells a slow decline apart from a form that was not shown", async () => {
      const project = createProject("slow-shop");
      const { client } = await connectHost(ROUNDS, { autoFulfill: false });
      const call = { name: "fallow_plan_cleanup", arguments: {}, _meta: inThread(project) };
      try {
        const first = (await client.callTool(call, { allowInputRequired: true })) as unknown as Rounds;
        await new Promise((resolve) => setTimeout(resolve, 1100));
        const result = (await client.callTool({
          ...call,
          inputResponses: { category: { action: "decline" } },
          requestState: first.requestState,
        } as never)) as CallToolResult;
        assert.equal((result.structuredContent as Selection).status, "decline");
      } finally {
        await client.close();
      }
    });

    it("analyzes the client root on MCP 2026-07-28", async () => {
      const project = createProject("root-shop");
      const { client, rootRequests } = await connectHost(ROUNDS, { roots: [project] });
      try {
        const result = (await client.callTool({ name: "fallow_analyze", arguments: {} })) as CallToolResult;
        const payload = view(result);
        assert.equal(payload.view, "dashboard");
        if (payload.view === "dashboard") assert.equal(payload.report.project.root, project);
        assert.equal(rootRequests(), 1);
      } finally {
        await client.close();
      }
    });

    it("keeps the sandbox capability and the settings extension on MCP 2026-07-28", async () => {
      const { client } = await connectHost(ROUNDS);
      try {
        const capabilities = client.getServerCapabilities();
        assert.ok(capabilities?.experimental?.["codex/sandbox-state-meta"] !== undefined);
        assert.ok(capabilities?.extensions?.["openai/settings"] !== undefined);
      } finally {
        await client.close();
      }
    });
  },
);
