import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { currentPreview } from "../src/app/config-preview.ts";

describe("currentPreview", () => {
  const preview = { ok: true, before: 3, after: 1, error: null, byCategory: [] };
  const run = { draft: "new", savedText: "old", preview };

  it("hides a preview that finishes after a save, an edit or a revert", () => {
    assert.equal(currentPreview(run, "new", "old"), preview);
    assert.equal(currentPreview(run, "new", "new"), null);
    assert.equal(currentPreview(run, "newer", "old"), null);
    assert.equal(currentPreview(run, "old", "old"), null);
  });
});
