import { setIds } from "./selection.ts";

/** Lets the host bridge move findings from the selection of a view into a message. */
export interface SelectionControl {
  /** Deselects and detaches the ids. The result selects them again. */
  take: (ids: readonly string[]) => Promise<() => void>;
}

interface SelectionStore {
  current: () => ReadonlySet<string>;
  change: (update: (current: ReadonlySet<string>) => Set<string>) => void;
  /** Replaces the composer attachments of the view. */
  attach: (ids: ReadonlySet<string>) => Promise<unknown>;
}

/**
 * The selection of the view decides what is attached, not the state that the host reports: that
 * report can be older than the last update.
 */
export const selectionControl = ({ current, change, attach }: SelectionStore): SelectionControl => ({
  take: async (ids) => {
    const taken = ids.filter((id) => current().has(id));
    if (taken.length === 0) return () => undefined;
    const rest = setIds(current(), taken, false);
    change((latest) => setIds(latest, taken, false));
    await attach(rest);
    return () => change((latest) => setIds(latest, taken, true));
  },
});

/**
 * Sends a message about `ids` without their copies in the composer. The host adds the composer
 * attachments of the app to each message, so an attached finding would arrive two times. A message
 * that the host refuses selects the ids again.
 */
export const sendTaken = async (
  control: SelectionControl | null,
  ids: readonly string[],
  send: () => Promise<boolean>,
): Promise<boolean> => {
  const putBack = await control?.take(ids);
  const sent = await send().catch((error: unknown) => {
    putBack?.();
    throw error;
  });
  if (!sent) putBack?.();
  return sent;
};
