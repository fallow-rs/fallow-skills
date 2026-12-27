import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { OpenAIModelContext } from "@openai/mcp-extensions/app";
import { sendOnce } from "../src/app/send-once.ts";

const block = (text: string) => ({ type: "text" as const, text });

/** A composer that, like Codex, adds its attachments to each message. */
const composer = (texts: string[]) => {
  let content = texts.map(block);
  return {
    texts: () => content.map((item) => item.text),
    modelContext: {
      getCurrent: () => ({ updateId: "u", content }),
      update: async (params: { content?: unknown }) => {
        content = params.content as typeof content;
        return undefined;
      },
    } as unknown as OpenAIModelContext,
  };
};

describe("sendOnce", () => {
  it("delivers an attached finding one time and keeps the other attachments", async () => {
    const { texts, modelContext } = composer(["a", "b", "c"]);
    const sent = [block("a"), block("b")];
    let delivered: string[] = [];
    const accepted = await sendOnce(modelContext, sent, async () => {
      delivered = [...texts(), ...sent.map((item) => item.text)];
      return true;
    });
    assert.equal(accepted, true);
    assert.deepEqual(delivered.sort(), ["a", "b", "c"]);
    assert.deepEqual(texts(), ["c"]);
  });

  it("puts the attachments back when the message is not sent", async () => {
    const { texts, modelContext } = composer(["a"]);
    assert.equal(await sendOnce(modelContext, [block("a")], async () => false), false);
    assert.deepEqual(texts(), ["a"]);
    await assert.rejects(sendOnce(modelContext, [block("a")], () => Promise.reject(new Error("gone"))));
    assert.deepEqual(texts(), ["a"]);
  });
});
