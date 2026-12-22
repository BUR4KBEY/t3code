import { describe, expect, it } from "vite-plus/test";

import { collectComposerInlineTokens } from "./composerInlineTokens.ts";
import {
  findInsertedSecret,
  findPastedSecret,
  holdInsertedSecrets,
  insertHeldSecret,
  maskSecret,
  replaceWithSavedSecret,
  savedSecretName,
} from "./savedSecrets.ts";

const GITHUB = `ghp_${"a1B2".repeat(9)}`;
const DATABASE = `postgres://app:${"hunter2".repeat(2)}@db:5432/x`;
const AWS = `AKIA${"ABCD".repeat(4)}`;
const BEARER = "abc123".repeat(4);

describe("findPastedSecret", () => {
  it.each([
    [`GITHUB_TOKEN="${GITHUB}"`, GITHUB, "github_token"],
    [`use ${GITHUB} please`, GITHUB, "github-token"],
    [`DATABASE_URL=${DATABASE}`, DATABASE, "database_url"],
    [`Authorization: Bearer ${BEARER}`, BEARER, "bearer-token"],
    [`${AWS} then ${GITHUB}`, AWS, "aws-access-key"],
  ])("finds the first credential in %s", (text, value, suggestedName) => {
    const found = findPastedSecret(text);
    expect(found).toMatchObject({ value, suggestedName });
    expect(text.slice(found!.start, found!.end)).toBe(value);
  });

  it.each([
    "325cf3678019a1b2c3d4e5f60718293a4b5c6d7e",
    "https://github.com/BUR4KBEY/t3code/pull/44",
    "const token = readToken(session);",
    "task-list-item-with-a-very-long-readable-slug-name",
    "see @s:github-token",
  ])("leaves %s alone", (text) => {
    expect(findPastedSecret(text)).toBeNull();
  });
});

it("finds a credential an edit pasted, not one that was already there or is being typed", () => {
  expect(findInsertedSecret("TOKEN= then", `TOKEN=${GITHUB} then`)).toMatchObject({
    start: 6,
    value: GITHUB,
    suggestedName: "token",
  });
  expect(findInsertedSecret(`${GITHUB} `, `${GITHUB} ${AWS}`)).toMatchObject({
    start: GITHUB.length + 1,
    value: AWS,
  });
  expect(findInsertedSecret("pick me", GITHUB)).toMatchObject({ value: GITHUB });
  expect(findInsertedSecret(GITHUB.slice(0, -1), GITHUB)).toBeNull();
  expect(findInsertedSecret(`${GITHUB} `, `${GITHUB} and some more words`)).toBeNull();
});

it.each([
  [`TOKEN="${GITHUB}"`, 'TOKEN="@s:gh"'],
  [`(token:${GITHUB}).`, "(token: @s:gh)."],
  [`It is ${GITHUB}. Use it`, "It is @s:gh . Use it"],
])("swaps the secret for a mention the agent can read in %s", (text, expected) => {
  expect(replaceWithSavedSecret(text, findPastedSecret(text)!, "gh")).toBe(expected);
});

it("turns typed names into names the agent accepts", () => {
  expect(savedSecretName("  My GitHub Token! ")).toBe("my-github-token");
  expect(savedSecretName("--stdin")).toBe("stdin");
  expect(savedSecretName("🔑")).toBe("");
});

it("never shows more than a quarter of a value", () => {
  expect(maskSecret("hunter2")).toBe("…");
  expect(maskSecret(GITHUB)).toBe("ghp_a…a1B2");
});

it("does not read a secret mention as a file", () => {
  expect(collectComposerInlineTokens("use @s:github-token and @README.md now")).toMatchObject([
    { type: "mention", value: "README.md" },
  ]);
});

const NPM = `npm_${"c3D4".repeat(9)}`;

it("cuts every credential of a paste and puts each back in its own place", () => {
  const pasted = `Use GH=${GITHUB}\nNPM=${NPM}\n`;
  const held = holdInsertedSecrets("Use ", pasted, { start: pasted.length, end: pasted.length });

  expect(held).toMatchObject({ text: "Use GH=\nNPM=\n", selection: { start: 13, end: 13 } });
  const [github, npm] = held!.secrets;
  // Back to front, so the first insertion does not move the second place.
  const withNpm = insertHeldSecret(held!.text, npm!.at, npm!.secret, null);
  expect(insertHeldSecret(withNpm.text, github!.at, github!.secret, "gh").text).toBe(
    `Use GH=@s:gh\nNPM=${NPM}\n`,
  );
});

it("leaves the caret after a mention that ends the draft, clear of its name", () => {
  const held = holdInsertedSecrets("Use ", `Use ${GITHUB}`, { start: 44, end: 44 });
  expect(
    insertHeldSecret(held!.text, held!.secrets[0]!.at, held!.secrets[0]!.secret, "gh"),
  ).toEqual({ text: "Use @s:gh ", caret: 10 });
});
