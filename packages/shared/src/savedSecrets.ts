const SAVED_SECRET_NAME = "[a-z0-9][a-z0-9._-]{0,63}";
const SAVED_SECRET_MENTION_PATH = new RegExp(`^s:${SAVED_SECRET_NAME}$`);

/** `@s:name` refers to a secret the agent keeps, not to a file. */
export const isSavedSecretMentionPath = (path: string) => SAVED_SECRET_MENTION_PATH.test(path);

export const formatSavedSecretMention = (name: string) => `@s:${name}`;

/** What follows `@s:` in an `@` query, or null when the query is not for a secret. */
export const savedSecretQuery = (query: string): string | null =>
  query.startsWith("s:") ? query.slice(2).toLowerCase() : null;

/** The form a typed name is saved under, or "" when nothing usable is left. */
export function savedSecretName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-._]+/, "")
    .slice(0, 64)
    .replace(/[-._]+$/, "");
}

const token = (source: string, flags = "g") =>
  new RegExp(`(?<![A-Za-z0-9_-])(?:${source})(?![A-Za-z0-9_-])`, flags);

// Known credential shapes only: an entropy rule would stop commit ids and generated file names.
const PATTERNS: ReadonlyArray<{ readonly name: string; readonly pattern: RegExp }> = [
  {
    name: "github-token",
    pattern: token("gh[opusr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{36,}"),
  },
  { name: "gitlab-token", pattern: token("glpat-[A-Za-z0-9_-]{20,}") },
  { name: "anthropic-key", pattern: token("sk-ant-[A-Za-z0-9_-]{36,}") },
  { name: "openai-key", pattern: token("sk-(?!ant-)(?:proj-)?[A-Za-z0-9_-]{36,}") },
  { name: "aws-access-key", pattern: token("(?:AKIA|ASIA)[A-Z0-9]{16}") },
  { name: "google-api-key", pattern: token("AIza[A-Za-z0-9_-]{30,}") },
  { name: "slack-token", pattern: token("xox[abprs]-[A-Za-z0-9-]{10,}") },
  { name: "npm-token", pattern: token("npm_[A-Za-z0-9]{30,}") },
  { name: "stripe-key", pattern: token("[sr]k_(?:live|test)_[A-Za-z0-9]{20,}") },
  { name: "stripe-webhook-secret", pattern: token("whsec_[A-Za-z0-9]{20,}") },
  { name: "huggingface-token", pattern: token("hf_[A-Za-z0-9]{30,}") },
  { name: "sendgrid-key", pattern: token("SG\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}") },
  {
    name: "jwt",
    pattern: token("eyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}"),
  },
  { name: "bearer-token", pattern: /(?<=\bBearer )[A-Za-z0-9._~+/=-]{20,}/gi },
  {
    name: "private-key",
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  },
  {
    // The whole URL: an agent reads `@s:` only at the start of a word, so not in place of a password.
    name: "connection-url",
    pattern: /\b[a-z][a-z0-9+.-]{0,20}:\/\/[^/:@?#\s]{0,256}:[^/?#@\s]{8,512}@[^\s"'`<>)]+/gi,
  },
];
const ASSIGNED_NAME = /([A-Za-z_][\w-]*)["']?\s*[:=]\s*["']?$/;

export interface PastedSecret {
  readonly start: number;
  readonly end: number;
  readonly value: string;
  /** From `NAME=value` when written that way, else the kind of token. */
  readonly suggestedName: string;
}

/** The first thing in pasted text that looks like a credential. */
export function findPastedSecret(text: string): PastedSecret | null {
  let found: PastedSecret | null = null;
  for (const { name, pattern } of PATTERNS) {
    pattern.lastIndex = 0;
    const match = pattern.exec(text);
    if (!match || (found !== null && found.start <= match.index)) continue;
    const assigned = ASSIGNED_NAME.exec(
      text.slice(Math.max(0, match.index - 80), match.index),
    )?.[1];
    found = {
      start: match.index,
      end: match.index + match[0].length,
      value: match[0],
      suggestedName: (assigned !== undefined && savedSecretName(assigned)) || name,
    };
  }
  return found;
}

/** `text` with the secret swapped for its mention, spaced so the agent reads exactly `name`. */
export function replaceWithSavedSecret(text: string, secret: PastedSecret, name: string): string {
  const before = text.slice(0, secret.start);
  const after = text.slice(secret.end);
  const gapBefore = before === "" || /[\s"'`(<=]$/.test(before) ? "" : " ";
  const gapAfter = /^[a-z0-9._-]/i.test(after) ? " " : "";
  return `${before}${gapBefore}${formatSavedSecretMention(name)}${gapAfter}${after}`;
}

/**
 * A credential that one edit added to a draft, at its place in `next`. For inputs that report only
 * the text after a paste; typing adds a character at a time and never matches.
 */
export function findInsertedSecret(previous: string, next: string): PastedSecret | null {
  const shared = Math.min(previous.length, next.length);
  let start = 0;
  while (start < shared && previous[start] === next[start]) start += 1;
  let kept = 0;
  while (
    kept < shared - start &&
    previous[previous.length - 1 - kept] === next[next.length - 1 - kept]
  ) {
    kept += 1;
  }
  const end = next.length - kept;
  if (end - start < 8) return null;
  // From the start of the word: it can name the secret, as `TOKEN=` does, or share its first characters.
  const from = start - (/\S*$/.exec(next.slice(0, start))?.[0].length ?? 0);
  const secret = findPastedSecret(next.slice(from));
  if (secret === null || secret.start + from >= end || secret.end + from <= start) return null;
  return { ...secret, start: secret.start + from, end: secret.end + from };
}

export interface HeldSecret {
  readonly secret: PastedSecret;
  /** Where it was cut from, in the text that is left. */
  readonly at: number;
}

export interface HeldSecretsEdit {
  readonly text: string;
  readonly selection: { readonly start: number; readonly end: number };
  readonly secrets: ReadonlyArray<HeldSecret>;
}

/** `next` without the credentials that one edit added to it, or null when it added none. */
export function holdInsertedSecrets(
  previous: string,
  next: string,
  selection: { readonly start: number; readonly end: number },
): HeldSecretsEdit | null {
  const secrets: HeldSecret[] = [];
  let text = next;
  let { start, end } = selection;
  for (
    let secret = findInsertedSecret(previous, text);
    secret !== null;
    secret = findInsertedSecret(previous, text)
  ) {
    const at = secret.start;
    const length = secret.end - at;
    text = text.slice(0, at) + text.slice(secret.end);
    start = start <= at ? start : Math.max(at, start - length);
    end = end <= at ? end : Math.max(at, end - length);
    secrets.push({ secret, at });
  }
  return secrets.length === 0 ? null : { text, selection: { start, end }, secrets };
}

/** Puts a held credential into `text`: the mention of the secret it was saved as, or its value. */
export function insertHeldSecret(
  text: string,
  at: number,
  secret: PastedSecret,
  savedName: string | null,
): { readonly text: string; readonly caret: number } {
  let next =
    savedName === null
      ? text.slice(0, at) + secret.value + text.slice(at)
      : replaceWithSavedSecret(text, { ...secret, start: at, end: at }, savedName);
  // Typing on would otherwise extend the name.
  if (savedName !== null && at === text.length) next += " ";
  return { text: next, caret: at + next.length - text.length };
}

/** Enough of a value to recognize it by, never more than a quarter of it. */
export function maskSecret(value: string): string {
  const chars = [...value.replace(/\s+/g, " ")];
  const head = chars.slice(0, Math.min(8, Math.floor(chars.length / 8))).join("");
  const tailLength = Math.min(4, Math.floor(chars.length / 8));
  return `${head}…${tailLength === 0 ? "" : chars.slice(-tailLength).join("")}`;
}

/** Saved secrets matching what follows `@s:`, names starting with it first. */
export function matchSavedSecrets<T extends { readonly name: string }>(
  secrets: ReadonlyArray<T>,
  query: string,
): ReadonlyArray<T> {
  const matches = secrets.filter((secret) => secret.name.includes(query));
  return [
    ...matches.filter((secret) => secret.name.startsWith(query)),
    ...matches.filter((secret) => !secret.name.startsWith(query)),
  ];
}
