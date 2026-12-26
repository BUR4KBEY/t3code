import { TAG } from "./htmlBlocks";

// Noncharacters, which text does not hold and Words reads as letters.
const FIRST_DIGIT = 0xfdd0;
const DIGIT_BITS = 5;
const MARK_LENGTH = 5;
const MARK = `[\\uFDD0-\\uFDEF]{${MARK_LENGTH}}`;
const MARKS = new RegExp(MARK, "g");
// A mark right after white space is that of an entity such as `&nbsp;`.
const SPACE = new RegExp(`\\s+(?:${MARK})?`, "g");

// The first alternatives are syntax that a mark would change, so they are passed over. A mark goes
// after a word's first character, or after a symbol unless its class decides if emphasis closes.
const MARKABLE = new RegExp(
  [
    TAG.source,
    // An opening tag that never ends still starts an HTML block.
    "<\\/?[a-z][\\w-]*",
    // Code fences and their languages.
    "^[ \\t>*+\\-\\d.)]*(?:`{3,}|~{3,}).*$",
    // The labels of definitions, then footnotes, tasks and alerts.
    "\\[(?:\\\\.|[^\\\\[\\]]){1,999}\\]:",
    "\\[(?:\\^[^\\]\\s]+|[ x]|![a-z]+)\\]",
    // List numbers.
    "\\d{1,9}[.)](?=\\s|$)",
    // Windows paths, which keep their backslashes.
    "[a-z]:[\\\\/]\\S*",
    // `wordsBlocks` reads a file that names this attribute as one block.
    "-sourcepos",
    "(?<symbol>&(?:#\\w+|\\w+);|[^\\x00-\\x7f\\s\\p{L}\\p{N}]+)(?![*_~$:])",
    "(?<word>[\\p{L}\\p{N}])[\\p{L}\\p{M}\\p{N}]*",
  ].join("|"),
  "gimu",
);

function encodeOffset(offset: number): string {
  let mark = "";
  for (let digit = MARK_LENGTH - 1; digit >= 0; digit--) {
    mark += String.fromCharCode(
      FIRST_DIGIT + (Math.floor(offset / 2 ** (DIGIT_BITS * digit)) % 2 ** DIGIT_BITS),
    );
  }
  return mark;
}

function decodeOffset(mark: string): number {
  let offset = 0;
  for (let index = 0; index < mark.length; index++) {
    offset = offset * 2 ** DIGIT_BITS + mark.charCodeAt(index) - FIRST_DIGIT;
  }
  return offset;
}

/**
 * `markdown` with the offsets of its words written after their first characters, so that they come
 * out of a render beside the text they belong to. `literal` ranges get none.
 */
export function markOffsets(
  markdown: string,
  literal: ReadonlyArray<readonly [start: number, end: number]>,
): string {
  const ranges = literal.toSorted((a, b) => a[0] - b[0]);
  let marked = "";
  let from = 0;
  let next = 0;
  let literalEnd = 0;
  for (const match of markdown.matchAll(MARKABLE)) {
    const shown = match.groups!.word ?? match.groups!.symbol;
    if (shown === undefined) continue;
    const at = match.index + shown.length;
    for (; next < ranges.length && ranges[next]![0] < at; next++) {
      literalEnd = Math.max(literalEnd, ranges[next]![1]);
    }
    if (at <= literalEnd) continue;
    marked += markdown.slice(from, at) + encodeOffset(at - 1);
    from = at;
  }
  return marked + markdown.slice(from);
}

export const withoutSpace = (text: string) => text.replace(SPACE, "");

export interface OffsetMark {
  /** The character in the shown text. */
  readonly index: number;
  /** Where that character is written. */
  readonly offset: number;
}

/** Takes the marks out of rendered text that has no white space. */
export function readOffsetMarks(marked: string): {
  readonly text: string;
  readonly marks: readonly OffsetMark[];
} {
  const marks: OffsetMark[] = [];
  let text = "";
  let from = 0;
  for (const match of marked.matchAll(MARKS)) {
    text += marked.slice(from, match.index);
    marks.push({ index: text.length - 1, offset: decodeOffset(match[0]) });
    from = match.index + MARK_LENGTH;
  }
  return { text: text + marked.slice(from), marks };
}
