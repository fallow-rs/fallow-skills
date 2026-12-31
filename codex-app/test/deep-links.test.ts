import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { App } from "@modelcontextprotocol/ext-apps";
import { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import { OPENAI_NAVIGATE_METHOD, OpenAIExtensions } from "@openai/mcp-extensions/app";
import { DeepLinks } from "../src/app/deep-links.ts";
import { parseRoute } from "../src/app/route.ts";

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

/** The app and a host, connected through the real MCP Apps bridge. */
const connect = async (opening: string | null) => {
  const [hostSide, appSide] = InMemoryTransport.createLinkedPair();
  const context = (url: string) => ({ "openai/deepLink": { url } });
  const hostContext = opening === null ? {} : context(opening);
  const host = new AppBridge(null, { name: "test-host", version: "1.0.0" }, {}, { hostContext });
  const app = new App({ name: "test-app", version: "1.0.0" }, {}, { autoResize: false });
  let changes = 0;
  const links = new DeepLinks(new OpenAIExtensions(app), () => {
    changes += 1;
  });
  app.onhostcontextchanged = () => links.readContext();
  await host.connect(hostSide);
  await app.connect(appSide);
  links.readContext();
  return {
    links,
    changes: () => changes,
    navigate: async (url: string): Promise<void> => {
      await host.notification({ method: OPENAI_NAVIGATE_METHOD, params: { url } } as never);
      await settle();
    },
    updateContext: async (value: Record<string, unknown>): Promise<void> => {
      await host.sendHostContextChange(value as never);
      await settle();
    },
    context,
  };
};

describe("deep links", () => {
  it("starts with the opening link of the host context", async () => {
    assert.equal((await connect("/insights")).links.current?.url, "/insights");
    assert.equal((await connect(null)).links.current, null);
  });

  it("follows navigate notifications", async () => {
    const { links, navigate, changes } = await connect("/insights");
    await navigate("/findings?category=dead-code");
    assert.equal(links.current?.url, "/findings?category=dead-code");
    assert.equal(changes(), 1);
  });

  it("opens the same link again", async () => {
    const { links, navigate } = await connect(null);
    await navigate("/insights");
    const first = links.current;
    await navigate("/insights");
    assert.notEqual(links.current, first);
    assert.deepEqual(links.current, first);
  });

  it("ignores the context update that desktop sends beside a notification", async () => {
    const { links, navigate, updateContext, context } = await connect("/insights");
    await navigate("/finding/a");
    await navigate("/finding/b");
    const latest = links.current;
    await updateContext(context("/finding/a"));
    await updateContext(context("/finding/b"));
    assert.equal(links.current, latest);
  });

  it("follows host context updates on a host without notifications", async () => {
    const { links, updateContext, context } = await connect("/insights");
    await updateContext(context("/finding/a"));
    assert.equal(links.current?.url, "/finding/a");
  });

  it("does not navigate when another part of the host context changes", async () => {
    const { links, updateContext } = await connect("/insights");
    const opening = links.current;
    await updateContext({ theme: "dark" });
    assert.equal(links.current, opening);
  });

  it("reads a finding link with a malformed escape", () => {
    assert.equal(parseRoute("/finding/%").findingId, "%");
    assert.equal(parseRoute("/finding/a%20b").findingId, "a b");
  });
});
