import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { selectionControl, sendTaken } from "../src/app/selection-control.ts";
import { setIds } from "../src/app/selection.ts";

/** A view with a composer that, like Codex, adds its attachments to each message. */
const view = (selected: string[], attached = selected) => {
  let selection: ReadonlySet<string> = new Set(selected);
  let composer = [...attached];
  const select = (id: string): void => {
    selection = setIds(selection, [id], true);
  };
  const control = selectionControl({
    current: () => selection,
    change: (update) => {
      selection = update(selection);
    },
    attach: async (ids) => {
      composer = [...ids];
    },
  });
  return { control, select, selection: () => [...selection], composer: () => composer };
};

describe("sendTaken", () => {
  it("delivers an attached finding one time and keeps the rest of the selection", async () => {
    const { control, selection, composer } = view(["a", "b", "c"]);
    let delivered: string[] = [];
    await sendTaken(control, ["a", "b"], async () => {
      delivered = [...composer(), "a", "b"];
      return true;
    });
    assert.deepEqual(delivered.sort(), ["a", "b", "c"]);
    assert.deepEqual(selection(), ["c"]);
  });

  it("restores the full selection after a refusal, also when it was not attached yet", async () => {
    const { control, selection } = view(["a", "b"], ["a"]);
    assert.equal(await sendTaken(control, ["a", "b"], async () => false), false);
    assert.deepEqual(selection().sort(), ["a", "b"]);
    await assert.rejects(sendTaken(control, ["a"], () => Promise.reject(new Error("gone"))));
    assert.deepEqual(selection().sort(), ["a", "b"]);
  });

  it("keeps a finding that the user selects while the message is pending", async () => {
    for (const accepted of [true, false]) {
      const { control, select, selection } = view(["a"]);
      await sendTaken(control, ["a"], async () => {
        select("b");
        return accepted;
      });
      assert.deepEqual(selection().sort(), accepted ? ["b"] : ["a", "b"]);
    }
  });
});
