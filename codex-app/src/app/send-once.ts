import type { OpenAIModelContext } from "@openai/mcp-extensions/app";

type Update = Parameters<OpenAIModelContext["update"]>[0];
type Block = NonNullable<Update["content"]>[number];

const textOf = (block: Block): string | null => (block.type === "text" ? block.text : null);

const isCopyOf = (sent: readonly Block[]) => {
  const texts = new Set(sent.map(textOf));
  return (block: Block): boolean => block.type === "text" && texts.has(block.text);
};

/**
 * Sends blocks to the active thread without their copies in the composer. The host adds the
 * composer attachments of the app to each message, so an attached finding would arrive two times.
 * A message that the host refuses puts the attachments back.
 */
export const sendOnce = async (
  modelContext: Pick<OpenAIModelContext, "getCurrent" | "update"> | undefined,
  sent: readonly Block[],
  send: () => Promise<boolean>,
): Promise<boolean> => {
  const previous = modelContext?.getCurrent();
  if (modelContext === undefined || !previous?.content?.some(isCopyOf(sent))) return send();
  const { content, structuredContent } = previous;
  const isCopy = isCopyOf(sent);
  const putBack = () => modelContext.update({ content, structuredContent });
  await modelContext.update({ content: content.filter((block) => !isCopy(block)) });
  const accepted = await send().catch(async (error: unknown) => {
    await putBack();
    throw error;
  });
  if (!accepted) await putBack();
  return accepted;
};
