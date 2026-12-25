// Playwright can single-quote keys. Recognize its attributes without matching markers in names.
export const TREE_LINE =
  /^(\s*- '?[^\s"':]+)( "(?:[^"\\]|\\.)*"| \/(?:.*?\/)?)?((?: \[(?:active|checked(?:=mixed)?|disabled|expanded|invalid(?:=grammar|=spelling)?|level=\d+|pressed(?:=mixed)?|selected|aria-hidden|ref=[\w-]+|cursor=pointer|box=-?\d+,-?\d+,\d+,\d+)\])*'?)(:.*)?$/s;

const surrogateSafeEnd = (text: string, end: number) => {
  const last = text.charCodeAt(end - 1);
  const next = text.charCodeAt(end);
  return last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? end - 1 : end;
};

export const snapshotTextPrefix = (text: string, maxChars: number): string =>
  text.slice(0, surrogateSafeEnd(text, maxChars)).toWellFormed();

export const boundAccessibilityTree = (tree: string, maxChars: number) => {
  if (tree.length <= maxChars) return { text: tree.toWellFormed(), retainedChars: tree.length };
  const marker = (omitted: number, retained: number) =>
    `# … (truncated ${omitted} chars; retained ${retained} chars)`;
  const end = surrogateSafeEnd(tree, maxChars - marker(tree.length, tree.length).length - 3);
  if (end <= 0) {
    const text = marker(tree.length, 0);
    return { text: text.length <= maxChars ? text : "", retainedChars: 0 };
  }

  const lastLineEnd = tree.lastIndexOf("\n", end);
  const partial = tree.slice(lastLineEnd + 1, end);
  const value = TREE_LINE.exec(partial)?.[4];
  if (lastLineEnd !== end && value?.startsWith(": ")) {
    // Keep a partial scalar, but never a partial key, locator, or YAML escape.
    const prefix = partial.replace(/\\(?:x[\da-f]?|u[\da-f]{0,3})?$/i, "").replace(/\\+$/, "");
    const retainedChars = lastLineEnd + 1 + prefix.length;
    const closingQuote = value.startsWith(': "') ? '"' : "";
    return {
      text: `${tree.slice(0, retainedChars).toWellFormed()}…${closingQuote}\n${marker(tree.length - retainedChars, retainedChars)}`,
      retainedChars,
    };
  }

  const retainedChars = Math.max(0, lastLineEnd);
  const prefix = tree.slice(0, retainedChars).toWellFormed();
  const notice = marker(tree.length - retainedChars, retainedChars);
  return { text: prefix ? `${prefix}\n${notice}` : notice, retainedChars };
};
