import type { ConfigPreview } from "../shared/contracts.ts";

/** A preview with the two texts that it compares. */
export interface PreviewRun {
  draft: string;
  savedText: string;
  preview: ConfigPreview;
}

/**
 * The preview to show, or null when the draft or the saved file is no longer the one it compared.
 * A preview can finish after a save or an edit.
 */
export const currentPreview = (
  run: PreviewRun | null,
  draft: string,
  savedText: string,
): ConfigPreview | null =>
  run !== null && run.draft === draft && run.savedText === savedText ? run.preview : null;
