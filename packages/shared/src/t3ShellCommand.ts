export interface T3ShellCall {
  readonly tool: string;
  /** Undefined when the command does not spell the whole input out, or only asks for help. */
  readonly input?: Record<string, unknown>;
}

export interface T3ShellCommand {
  /** T3 tool calls in the order they are written; a loop's body counts once. */
  readonly calls: ReadonlyArray<T3ShellCall>;
  /** Commands that do something else. Filters on piped output, `cd` and `echo` are not counted. */
  readonly otherCount: number;
  /** The command is one T3 call and nothing else, apart from a leading `cd` and output filters. */
  readonly isSingleCall: boolean;
}

interface Word {
  readonly text: string;
  /** False when the shell fills part of the word in, so its text is not the real value. */
  readonly literal: boolean;
}

interface Segment {
  readonly words: Array<Word>;
  readonly piped: boolean;
}

const T3_PROGRAM = /^mcp__t3_?code_{1,2}(?<tool>[a-z0-9][a-z0-9_]*)$/i;
const SEPARATORS = ["&&", "||", ";;", "|&", "|", ";", "&", "\n", "(", ")"];
const REDIRECT = /^(?:\d*|&)(?:<<<|<<-?|>>|>\||>&|<&|>|<)/;

/** Index just past the `)` that closes the substitution whose `(` is at `open`. */
function substitutionEnd(command: string, open: number): number {
  let depth = 0;
  for (let index = open; index < command.length; index += 1) {
    const char = command[index];
    if (char === "\\") index += 1;
    else if (char === "'") index = Math.max(index, command.indexOf("'", index + 1));
    else if (char === "(") depth += 1;
    else if (char === ")" && (depth -= 1) === 0) return index + 1;
  }
  return command.length;
}

function readWord(command: string, start: number): { word: Word; end: number } {
  let text = "";
  let literal = true;
  let index = start;
  let inDouble = false;
  while (index < command.length) {
    const char = command[index]!;
    if (!inDouble && /[\s|&;<>()]/.test(char)) break;
    if (char === '"') {
      inDouble = !inDouble;
      index += 1;
    } else if (char === "'" && !inDouble) {
      const close = command.indexOf("'", index + 1);
      const end = close < 0 ? command.length : close;
      text += command.slice(index + 1, end);
      index = end + 1;
    } else if (char === "\\") {
      const next = command[index + 1] ?? "";
      if (inDouble && !/["\\$`\n]/.test(next)) text += char;
      if (next !== "\n") text += next;
      index += 2;
    } else if (char === "$" && command[index + 1] === "(") {
      literal = false;
      index = substitutionEnd(command, index + 1);
    } else if (char === "`") {
      literal = false;
      const close = command.indexOf("`", index + 1);
      index = close < 0 ? command.length : close + 1;
    } else {
      if (char === "$") literal = false;
      text += char;
      index += 1;
    }
  }
  return { word: { text, literal }, end: index };
}

function splitSegments(command: string): ReadonlyArray<Segment> {
  const segments: Array<Segment> = [{ words: [], piped: false }];
  const heredocs: Array<string> = [];
  let index = 0;
  while (index < command.length) {
    const char = command[index]!;
    if (char === " " || char === "\t" || char === "\r") {
      index += 1;
      continue;
    }
    if (command.startsWith("\\\n", index)) {
      index += 2;
      continue;
    }
    if (char === "#") {
      const end = command.indexOf("\n", index);
      index = end < 0 ? command.length : end;
      continue;
    }
    const redirect = REDIRECT.exec(command.slice(index, index + 8))?.[0];
    if (redirect !== undefined) {
      index += redirect.length;
      while (command[index] === " ") index += 1;
      const target = readWord(command, index);
      if (/<<-?$/.test(redirect)) heredocs.push(target.word.text);
      index = target.end;
      continue;
    }
    const separator = SEPARATORS.find((candidate) => command.startsWith(candidate, index));
    if (separator !== undefined) {
      index += separator.length;
      while (separator === "\n" && heredocs.length > 0) {
        const delimiter = heredocs.shift()!;
        while (index < command.length) {
          const newline = command.indexOf("\n", index);
          const end = newline < 0 ? command.length : newline;
          const line = command.slice(index, end).trim();
          index = end + 1;
          if (line === delimiter) break;
        }
      }
      segments.push({ words: [], piped: separator === "|" || separator === "|&" });
      continue;
    }
    const { word, end } = readWord(command, index);
    segments.at(-1)!.words.push(word);
    index = end;
  }
  return segments;
}

const SHELL_KEYWORDS = /^(?:do|then|else|elif|if|while|until|time|!|\{|\})$/;
const SHELL_STRUCTURE = /^(?:for|done|fi|case|esac|select|function)$/;
const QUIET_COMMANDS = /^(?:cd|echo|printf|sleep|set|export|true|:|wait)$/;
// They only reshape the call's output, so the row is still about the call.
const OUTPUT_FILTERS = /^(?:awk|cat|column|cut|fold|grep|head|jq|rg|sed|sort|tail|tee|tr|uniq|wc)$/;

function jsonRecord(word: Word | undefined): Record<string, unknown> | undefined {
  if (word?.literal !== true) return undefined;
  try {
    const parsed: unknown = JSON.parse(word.text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

const flagValue = (word: Word): unknown =>
  /^\d{1,15}$/.test(word.text) ? Number(word.text) : word.text;

/** Reads omp's two argument forms, `-j '<json>'` and `--name value…`. */
function readInput(words: ReadonlyArray<Word>): {
  readonly input?: Record<string, unknown> | undefined;
  readonly positional?: string | undefined;
} {
  const json = words.findIndex((word) => word.text === "-j");
  if (json >= 0) return { input: jsonRecord(words[json + 1]) };
  const input: Record<string, unknown> = {};
  let positional: string | undefined;
  let exact = true;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    const flag = /^--([A-Za-z][\w-]*)(?:=([\s\S]*))?$/.exec(word.text);
    if (flag === null) {
      if (word.literal) positional ??= word.text;
      else exact = false;
      continue;
    }
    const values: Array<Word> =
      flag[2] === undefined ? [] : [{ text: flag[2], literal: word.literal }];
    while (flag[2] === undefined && words[index + 1]?.text.startsWith("--") === false) {
      values.push(words[(index += 1)]!);
    }
    if (values.some((value) => !value.literal)) exact = false;
    const key = values.length === 0 ? flag[1]!.replace(/^no-/, "") : flag[1]!;
    const value =
      values.length === 0
        ? key === flag[1]
        : key === "arguments"
          ? jsonRecord(values[0])
          : values.length === 1
            ? flagValue(values[0]!)
            : values.map(flagValue);
    input[key] = Object.hasOwn(input, key) ? [input[key], value].flat() : value;
  }
  return {
    positional,
    input: exact && Object.keys(input).length > 0 ? input : undefined,
  };
}

function readCall(tool: string, words: ReadonlyArray<Word>): T3ShellCall {
  // Help on a tool is a lookup, whichever tool it is about.
  if (words.some((word) => word.text === "--help" || word.text === "-h")) {
    return { tool: "tool_search" };
  }
  const { input, positional } = readInput(words);
  if (tool === "tool_call") {
    const name = typeof input?.name === "string" ? input.name : positional;
    if (name !== undefined) {
      const inner = input?.arguments;
      return {
        tool: name,
        ...(typeof inner === "object" && inner !== null && !Array.isArray(inner)
          ? { input: inner as Record<string, unknown> }
          : {}),
      };
    }
  }
  // Flags beside a positional value are only part of the input.
  return { tool, ...(input === undefined || positional !== undefined ? {} : { input }) };
}

function parse(command: string): T3ShellCommand | null {
  const calls: Array<T3ShellCall> = [];
  let otherCount = 0;
  let isSingleCall = true;
  for (const [position, segment] of splitSegments(command).entries()) {
    let start = 0;
    while (
      segment.words[start] !== undefined &&
      (SHELL_KEYWORDS.test(segment.words[start]!.text) ||
        /^[A-Za-z_]\w*\+?=/.test(segment.words[start]!.text))
    ) {
      start += 1;
      isSingleCall = false;
    }
    const [program, ...args] = segment.words.slice(start);
    if (program === undefined) continue;
    const tool = T3_PROGRAM.exec(program.text)?.groups?.tool;
    if (tool !== undefined) {
      calls.push(readCall(tool, args));
      if (args.some((word) => !word.literal)) isSingleCall = false;
    } else if (segment.piped && OUTPUT_FILTERS.test(program.text)) {
      continue;
    } else if (QUIET_COMMANDS.test(program.text) || SHELL_STRUCTURE.test(program.text)) {
      if (program.text !== "cd" || position > 0) isSingleCall = false;
    } else {
      otherCount += 1;
    }
  }
  return calls.length === 0
    ? null
    : { calls, otherCount, isSingleCall: isSingleCall && calls.length === 1 && otherCount === 0 };
}

// Timelines read every command row again on each update.
const parsedCommands = new Map<string, T3ShellCommand | null>();
const PARSED_COMMANDS_LIMIT = 2_000;

/** Reads the T3 tool calls out of a shell command; omp exposes T3's tools as `mcp__t3_code_<tool>`. */
export function parseT3ShellCommand(command: string): T3ShellCommand | null {
  if (!command.includes("mcp__t3")) return null;
  const cached = parsedCommands.get(command);
  if (cached !== undefined) return cached;
  const parsed = parse(command.trim());
  if (parsedCommands.size >= PARSED_COMMANDS_LIMIT) parsedCommands.clear();
  parsedCommands.set(command, parsed);
  return parsed;
}
