export const boundAccessibilityTree = (tree: string, maxChars: number): string => {
  if (tree.length <= maxChars) return tree.toWellFormed();
  // Playwright renders YAML: cutting through a line can leave an unfinished escape or ref.
  const lastLineEnd = tree.lastIndexOf("\n", maxChars);
  return lastLineEnd === -1 ? "" : tree.slice(0, lastLineEnd).toWellFormed();
};
