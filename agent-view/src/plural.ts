/** The plural of the CLI: `branch` gives `branches`. */
export const plural = (count: number, word: string): string => {
  if (count === 1) return `${count} ${word}`;
  return `${count} ${word}${word.endsWith("ch") ? "es" : "s"}`;
};
