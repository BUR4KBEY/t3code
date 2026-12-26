import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";

import { countLineBreaks } from "./fullFileText";
import { findRenderedLine, type MarkdownPiece, markdownPieceStarts } from "./markdownPieces";

/**
 * Source lines a selection covers in rendered `ChunkedMarkdown`. Paragraphs and headings have no
 * source positions, so each end of the selection is found by reading its piece's source along
 * with the text shown before it.
 */
export function markdownSelectionLines(
  range: Range,
  text: string,
  pieces: readonly MarkdownPiece[],
): { startLine: number; endLine: number } | null {
  const first = selectedText(range, false);
  const last = selectedText(range, true);
  if (!first || !last) return null;
  // Front matter is not shown, and masking it keeps every offset.
  const source = maskMarkdownFrontmatter(text);
  const lineAt = (offset: number) => countLineBreaks(source.slice(0, offset)) + 1;
  const startLine = lineAt(sourceRange(first, source, pieces).start);
  return {
    startLine,
    endLine: Math.max(startLine, lineAt(sourceRange(last, source, pieces).end)),
  };
}

interface SelectedText {
  readonly node: Text;
  readonly from: number;
  readonly to: number;
}

const PIECE = "[data-markdown-find-row]";
// Code block headers, copy buttons and icons render text the source does not have, and footnotes
// show away from where they are written.
const CHROME =
  "[data-thread-find-ignore], [aria-hidden=true], button, [data-footnotes], [data-footnote-ref]";

/** The first or last rendered file text node with selected, non-blank text. */
function selectedText(range: Range, last: boolean): SelectedText | null {
  const root = range.commonAncestorContainer;
  const walker = root.ownerDocument!.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let found: SelectedText | null = null;
  for (
    let node =
      root.nodeType === Node.TEXT_NODE ? (root as Text) : (walker.nextNode() as Text | null);
    node;
    node = walker.nextNode() as Text | null
  ) {
    if (
      !range.intersectsNode(node) ||
      node.parentElement?.closest(CHROME) ||
      // A triple click selects up to the start of whatever follows the file.
      !node.parentElement?.closest(PIECE)
    ) {
      continue;
    }
    const from = node === range.startContainer ? range.startOffset : 0;
    const to = node === range.endContainer ? range.endOffset : node.length;
    if (!node.data.slice(from, to).trim()) continue;
    found = { node, from, to };
    if (!last) break;
  }
  return found;
}

function sourceRange(
  { node, from, to }: SelectedText,
  source: string,
  pieces: readonly MarkdownPiece[],
): { readonly start: number; readonly end: number } {
  const row = node.parentElement!.closest<HTMLElement>(PIECE)!;
  const index = Number(row.dataset.markdownFindRow);
  const starts = markdownPieceStarts(pieces, source);
  const region = source.slice(0, starts[index + 1]);
  let cursor = starts[index] ?? 0;
  const readPast = (text: string) => {
    for (const line of text.split("\n")) {
      cursor = findRenderedLine(region, line, cursor)?.end ?? cursor;
    }
  };
  const walker = node.ownerDocument.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  for (let current = walker.nextNode() as Text | null; current && current !== node;) {
    if (!current.parentElement?.closest(CHROME)) readPast(current.data);
    current = walker.nextNode() as Text | null;
  }
  const before = node.data.slice(0, from);
  const lineStart = before.lastIndexOf("\n") + 1;
  readPast(before.slice(0, lineStart));
  // The words before the selection can be too few to find on their own, so find their line first.
  const line = node.data.slice(lineStart).split("\n", 1)[0]!;
  cursor = findRenderedLine(region, line, cursor)?.start ?? cursor;
  readPast(before.slice(lineStart));
  let start = -1;
  for (const quoted of node.data.slice(from, to).split("\n")) {
    if (!quoted.trim()) continue;
    const found = findRenderedLine(region, quoted, cursor) ?? nextLine(region, cursor);
    if (start < 0) start = found.start;
    cursor = found.end;
  }
  return { start, end: cursor };
}

/** The rest of the line that holds the next text, for text shown differently than it is written. */
function nextLine(source: string, from: number) {
  const gap = source.slice(from).search(/\S/);
  const start = gap < 0 ? from : from + gap;
  const length = source.slice(start).search(/[\r\n]/);
  return { start, end: length < 0 ? source.length : start + length };
}
