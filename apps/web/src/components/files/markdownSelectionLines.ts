import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import type { Element as HastElement, Nodes, Root } from "hast";

import { type OffsetMark, readOffsetMarks, withoutSpace } from "~/markdown/offsetMarks";
import { countLineBreaks } from "./fullFileText";
import type { MarkdownPiece } from "./markdownPieces";

type Lines = readonly [first: number, last: number];

/**
 * Source lines a selection covers in rendered `ChunkedMarkdown`, or null when an end of it cannot
 * be told. Words gives paragraphs and headings no source positions, so each end is counted to its
 * character in the piece's tree, and read from the same text rendered with offsets in it.
 */
export function markdownSelectionLines(
  range: Range,
  text: string,
  pieces: readonly MarkdownPiece[],
): { startLine: number; endLine: number } | null {
  const first = selectedPoint(range, false);
  const last = selectedPoint(range, true);
  if (!first || !last) return null;
  // Front matter is not shown, and masking it keeps every offset.
  const source = maskMarkdownFrontmatter(text);
  const start = pointLines(first, source, pieces);
  const end = pointLines(last, source, pieces);
  if (!start || !end) return null;
  return { startLine: start[0], endLine: Math.max(start[0], end[1]) };
}

/** A shown character: `node.data[offset]`. */
interface Point {
  readonly node: Text;
  readonly offset: number;
}

const PIECE = "[data-markdown-find-row]";
const BLOCK = "[data-markdown-block]";
// Code block headers, copy buttons and icons render text the source does not have, and footnotes
// show away from where they are written.
const CHROME =
  "[data-thread-find-ignore], [aria-hidden=true], button:not([data-markdown-copy]), [data-footnotes], [data-footnote-ref]";
// File chips, images and diagrams, whose text is not that of the tree.
const DRAWN =
  "[data-markdown-copy]:not(a, [data-markdown-math]), a:has([data-slot=context-chip-label])";
const DRAWN_CHARACTER = "\uFFFC";

/** The first or last selected character of the file's text that is not white space. */
function selectedPoint(range: Range, last: boolean): Point | null {
  const root = range.commonAncestorContainer;
  const walker = root.ownerDocument!.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let found: Point | null = null;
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
    const selected = node.data.slice(from, to);
    if (!selected.trim()) continue;
    if (!last) return { node, offset: from + selected.search(/\S/) };
    found = { node, offset: from + selected.trimEnd().length - 1 };
  }
  return found;
}

const linesBetween = (source: string, first: number, last: number): Lines => {
  const line = countLineBreaks(source.slice(0, first)) + 1;
  return [line, line + countLineBreaks(source.slice(first, last))];
};

function pointLines(point: Point, source: string, pieces: readonly MarkdownPiece[]): Lines | null {
  const parent = point.node.parentElement!;
  const row = parent.closest<HTMLElement>(PIECE)!;
  const piece = pieces[Number(row.dataset.markdownFindRow)];
  if (!piece) return null;
  const math = parent.closest<HTMLElement>("[data-math-start]");
  if (math) {
    return linesBetween(source, Number(math.dataset.mathStart), Number(math.dataset.mathEnd) - 1);
  }
  const block = parent.closest<HTMLElement>(BLOCK);
  const shown = readShown(block ?? row, point);
  const leaves =
    piece.plainText === undefined
      ? shownLeaves(piece.tree).filter((leaf) => leaf.block === block?.dataset.markdownBlock)
      : shownLeaves(piece.tree).map((leaf) => ({ ...leaf, drawn: undefined }));

  // The DOM shows the leaves in order, with some of them drawn as something else.
  let cursor = 0;
  let drawn: HastElement | undefined;
  for (const leaf of leaves) {
    if (leaf.drawn && leaf.drawn === drawn) continue;
    let at = leaf.text && shown.text.startsWith(leaf.text, cursor) ? cursor : -1;
    if (at < 0 && leaf.drawn) {
      if (shown.text[cursor] !== DRAWN_CHARACTER) continue;
      if (shown.index === cursor) {
        return positionLines(piece, source, leaf.drawn) ?? leafLines(piece, source, leaf, 0);
      }
      drawn = leaf.drawn;
      cursor++;
      continue;
    }
    if (at < 0) at = shown.text.indexOf(leaf.text, cursor);
    if (at < 0) continue;
    if (shown.index < at) break;
    if (shown.index < at + leaf.text.length) {
      return leafLines(piece, source, leaf, shown.index - at);
    }
    cursor = at + leaf.text.length;
  }

  // Something the tree does not name is still in its paragraph.
  const texts = leaves.filter((leaf) => leaf.text);
  const last = texts.at(-1);
  if (!block || !last) return null;
  const from = leafLines(piece, source, texts[0]!, 0);
  const to = leafLines(piece, source, last, last.text.length - 1);
  return from && to && [from[0], to[1]];
}

/** The text a block shows itself, without white space, and the place of `point` in it. */
function readShown(root: Element, point: Point): { text: string; index: number } {
  let text = "";
  let index = -1;
  const visit = (parent: Element) => {
    for (const child of parent.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        const { data } = child as Text;
        if (child === point.node) {
          index = text.length + withoutSpace(data.slice(0, point.offset)).length;
        }
        text += withoutSpace(data);
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const element = child as Element;
        if (element.matches(DRAWN)) {
          if (element.contains(point.node)) index = text.length;
          text += DRAWN_CHARACTER;
        } else if (!element.matches(`${CHROME}, ${BLOCK}, [data-markdown-math]`)) visit(element);
      }
    }
  };
  visit(root);
  return { text, index };
}

interface ShownLeaf {
  /** Its text without white space; an image has none. */
  readonly text: string;
  /** Where `text` starts in the text of all leaves. */
  readonly start: number;
  /** The `data-markdown-block` it is directly in. */
  readonly block: string | undefined;
  /** The link, code or image it is in, which can be drawn as a chip. */
  readonly drawn: HastElement | undefined;
  /** The closest element around it that has a source position. */
  readonly positioned: HastElement | undefined;
}

/** What a tree shows in the order it is written, so without footnotes; math has positions. */
export function shownLeaves(tree: Root): ShownLeaf[] {
  const leaves: ShownLeaf[] = [];
  let start = 0;
  const visit = (
    node: Nodes,
    block: string | undefined,
    drawn: HastElement | undefined,
    positioned: HastElement | undefined,
  ) => {
    if (node.type === "text") {
      const text = withoutSpace(node.value);
      if (text) leaves.push({ text, start, block, drawn, positioned });
      start += text.length;
      return;
    }
    if (node.type !== "element" && node.type !== "root") return;
    if (node.type === "element") {
      const { tagName, properties } = node;
      if (
        properties.dataMarkdownMath !== undefined ||
        properties.dataFootnotes !== undefined ||
        properties.dataFootnoteRef !== undefined
      ) {
        return;
      }
      if (typeof properties.dataMarkdownBlock === "string") block = properties.dataMarkdownBlock;
      if (node.position) positioned = node;
      if (tagName === "a" || tagName === "code" || tagName === "img") drawn ??= node;
      if (tagName === "img") leaves.push({ text: "", start, block, drawn, positioned });
    }
    for (const child of node.children) visit(child, block, drawn, positioned);
  };
  visit(tree, undefined, undefined, undefined);
  return leaves;
}

const shownText = (tree: Root) =>
  shownLeaves(tree)
    .map((leaf) => leaf.text)
    .join("");

function positionLines(
  piece: MarkdownPiece,
  source: string,
  element: HastElement | undefined,
): Lines | null {
  const position = element?.position;
  return position
    ? linesBetween(
        source,
        piece.start + position.start.offset!,
        piece.start + position.end.offset! - 1,
      )
    : null;
}

/** The lines that `leaf.text[index]` can be written on: one, unless its spelling hides it. */
export function leafLines(
  piece: MarkdownPiece,
  source: string,
  leaf: ShownLeaf,
  index: number,
): Lines | null {
  const lines = markedLines(piece, source, leaf.start + index);
  const within = positionLines(piece, source, leaf.positioned);
  if (!lines || !within) return lines ?? within;
  const first = Math.max(lines[0], within[0]);
  const last = Math.min(lines[1], within[1]);
  return first <= last ? [first, last] : within;
}

interface MarkedGroup {
  readonly text: string;
  readonly marks: readonly OffsetMark[];
  readonly shown: string;
  readonly starts: ReadonlyMap<MarkdownPiece, number>;
}

// Both selection ends and every drag update share the same rendered group.
const groups = new WeakMap<readonly MarkdownPiece[], MarkedGroup | null>();

function markedGroup(piece: MarkdownPiece): MarkedGroup | null {
  const { siblings } = piece;
  const cached = groups.get(siblings);
  if (cached !== undefined) return cached;
  const tree = piece.markedTree;
  if (!tree) {
    groups.set(siblings, null);
    return null;
  }
  const starts = new Map<MarkdownPiece, number>();
  let shown = "";
  for (const sibling of siblings) {
    starts.set(sibling, shown.length);
    shown += shownText(sibling.tree);
  }
  const group = { ...readOffsetMarks(shownText(tree)), shown, starts };
  groups.set(siblings, group);
  return group;
}

function markedLines(piece: MarkdownPiece, source: string, index: number): Lines | null {
  const group = markedGroup(piece);
  if (!group) return null;
  const { text, marks, shown, starts } = group;
  let at = index + starts.get(piece)!;
  // Should a mark change how some text reads, the text before and after it still lines up.
  if (!text.startsWith(shown.slice(0, at + 1))) {
    if (!text.endsWith(shown.slice(at))) return null;
    at += text.length - shown.length;
  }

  const after = marks.findIndex((mark) => mark.index >= at);
  const next = after < 0 ? undefined : marks[after];
  const previous = after < 0 ? marks.at(-1) : marks[after - 1];
  if (next?.index === at) return linesBetween(source, next.offset, next.offset);
  const near = [previous, next].filter((mark) => mark !== undefined);
  if (near.length === 0) return null;
  const between = linesBetween(source, near[0]!.offset, near.at(-1)!.offset);
  if (near.length === 2 && between[0] === between[1]) return between;

  // Text without a mark is punctuation or a bare link, which is written as it is shown.
  const seek = (mark: OffsetMark, step: 1 | -1) => {
    let { offset } = mark;
    for (let place = mark.index; place !== at;) {
      place += step;
      const character = text[place]!;
      offset =
        step > 0
          ? source.indexOf(character, offset + 1)
          : source.lastIndexOf(character, offset - 1);
      if (offset < (previous?.offset ?? 0) || offset > (next?.offset ?? source.length)) return -1;
    }
    return offset;
  };
  const found = [previous ? seek(previous, 1) : -1, next ? seek(next, -1) : -1].filter(
    (offset) => offset >= 0,
  );
  return found.length > 0 ? linesBetween(source, Math.min(...found), Math.max(...found)) : between;
}
