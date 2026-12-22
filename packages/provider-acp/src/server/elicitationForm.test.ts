import { assert, describe, it } from "@effect/vitest";

import { parseElicitationForm, withOptionalChoices } from "./elicitationForm.ts";

describe("parseElicitationForm", () => {
  it("asks each question once when a choice has a free-text companion field", () => {
    // OMP's ask dialog follows each choice `q<n>` with a free-text `q<n>__other` field.
    const ask = (question: string, header: string) => ({
      type: "string",
      title: question,
      description: header,
      oneOf: [
        { const: "Yes", title: "Yes" },
        { const: "No", title: "No" },
      ],
    });
    const form = parseElicitationForm(
      {
        type: "object",
        properties: {
          q0: ask("Use Postgres for the new service?", "Database"),
          q0__other: { type: "string", title: "Other (type your own)" },
          q1: ask("Deploy to staging first?", "Deploy"),
          q1__other: { type: "string", title: "Other (type your own)" },
        },
      },
      "Answer 2 questions",
    );
    assert(form !== undefined);
    assert.deepStrictEqual(
      form.questions.map((question) =>
        [question.header, question.question].some((text) => text.endsWith("?")),
      ),
      [true, true],
    );
    assert.deepStrictEqual(form.content({ q0: "Yes", q1: "Only on Fridays" }), {
      q0: "Yes",
      q1__other: "Only on Fridays",
    });

    // A single-underscore `<id>_other` companion folds the same way.
    const singleUnderscore = parseElicitationForm(
      {
        type: "object",
        properties: {
          q0: ask("Use Postgres for the new service?", "Database"),
          q0_other: { type: "string", title: "Other" },
        },
      },
      "Answer 1 question",
    );
    assert(singleUnderscore !== undefined);
    assert.deepStrictEqual(
      singleUnderscore.questions.map((question) => question.id),
      ["q0"],
    );
    assert.deepStrictEqual(singleUnderscore.content({ q0: "Only on Fridays" }), {
      q0_other: "Only on Fridays",
    });

    // With allowOther, typed text still goes to the folded companion, not the choice.
    const allowOther = parseElicitationForm(
      {
        type: "object",
        properties: {
          framework: { type: "string", enum: ["react", "vue"] },
          framework_other: { type: "string" },
        },
      },
      "Pick a framework",
      { allowOther: true },
    );
    assert(allowOther !== undefined);
    assert.deepStrictEqual(allowOther.content({ framework: "svelte" }), {
      framework_other: "svelte",
    });
  });

  it("asks a checkbox group and its Other field as one question", () => {
    // omp's checkbox group with an Other box.
    const form = parseElicitationForm(
      {
        type: "object",
        properties: {
          features: {
            type: "array",
            title: "Editor features",
            items: {
              anyOf: [
                { const: "lsp", title: "LSP" },
                { const: "format", title: "Format on save" },
                { const: "lint", title: "Lint" },
              ],
            },
            default: ["lsp", "format"],
          },
          features__other: {
            type: "string",
            title: "Editor features — Other",
            description: "Another answer, added to those checked",
          },
        },
      },
      "Fill in the form",
    );
    assert(form !== undefined);
    const [question, ...rest] = form.questions;
    assert(question !== undefined);
    assert.deepStrictEqual(rest, []);
    assert.strictEqual(question.customAnswerWithSelections, true);
    assert.notStrictEqual(question.allowCustomAnswer, false);
    assert.deepStrictEqual(
      question.options.filter((option) => option.recommended).map((option) => option.value),
      ["lsp", "format"],
    );
    assert.deepStrictEqual(form.content({ features: ["lsp", "format", "vim mode"] }), {
      features: ["lsp", "format"],
      features__other: "vim mode",
    });
    assert.deepStrictEqual(form.content({ features: ["lsp", "format"] }), {
      features: ["lsp", "format"],
    });
    assert.deepStrictEqual(form.content({ features: ["vim mode"] }), {
      features__other: "vim mode",
    });
    assert.isUndefined(form.content({ features: ["lsp", "vim mode", "emacs keys"] }));
  });

  it("requires a multi-select only for a required minimum and accepts none otherwise", () => {
    const items = { type: "string", enum: ["web", "mobile"] };
    const form = parseElicitationForm(
      {
        type: "object",
        properties: {
          targets: { type: "array", minItems: 1, items },
          extras: { type: "array", items },
          platforms: { type: "array", minItems: 1, items },
          pair: { type: "array", minItems: 2, items },
        },
        required: ["targets", "pair"],
      },
      "Choose",
    );
    assert(form !== undefined);
    assert.deepStrictEqual(
      form.questions.map((question) => [question.id, question.required, question.minSelections]),
      [
        ["targets", true, undefined],
        ["extras", undefined, undefined],
        ["platforms", undefined, undefined],
        ["pair", true, 2],
      ],
    );
    assert.isUndefined(form.content({ targets: ["web"], pair: ["web"] }));
    assert.deepStrictEqual(
      form.content({ targets: ["web"], extras: [], platforms: [], pair: ["web", "mobile"] }),
      { targets: ["web"], extras: [], pair: ["web", "mobile"] },
    );
  });

  it("marks optional number and integer fields as not required and omits blank answers", () => {
    const form = parseElicitationForm(
      {
        type: "object",
        properties: {
          limit: { type: "integer" },
          ratio: { type: "number" },
          retries: { type: "integer" },
          threshold: { type: "number" },
        },
        required: ["retries", "threshold"],
      },
      "Configure limits",
    );
    assert(form !== undefined);
    assert.deepStrictEqual(
      form.questions.map((question) => [question.id, question.required]),
      [
        ["limit", false],
        ["ratio", false],
        ["retries", undefined],
        ["threshold", undefined],
      ],
    );
    assert.deepStrictEqual(form.content({ limit: "", ratio: "", retries: "3", threshold: "0.5" }), {
      retries: 3,
      threshold: 0.5,
    });
    assert.isUndefined(form.content({ limit: "", ratio: "", retries: "", threshold: "0.5" }));
  });

  it("refuses an integer answer that a JSON number would round", () => {
    const form = parseElicitationForm(
      {
        type: "object",
        properties: { limit: { type: "integer" }, id: { type: "integer" } },
        required: ["id"],
      },
      "Pick a record",
    );
    assert(form !== undefined);
    const sent = (id: string) => form.content({ id })?.id;

    assert.isUndefined(form.content({ id: "9007199254740993" }));
    assert.isUndefined(form.content({ id: "0x20000000000001" }));
    assert.isUndefined(form.content({ id: `1.${"0".repeat(400)}1` }));
    assert.isUndefined(form.content({ id: "1e-400" }));
    assert.deepStrictEqual(form.content({ limit: "-9007199254740993", id: "9007199254740992" }), {
      id: 9007199254740992,
    });

    assert.strictEqual(sent("-9007199254740992"), -9007199254740992);
    assert.strictEqual(sent("0x20000000000000"), 9007199254740992);
    assert.strictEqual(sent("12.50e1"), 125);
    assert.strictEqual(sent("1e23"), 1e23);
    assert.strictEqual(sent("-0.0"), -0);
    // Quadratic if trailing zeros are stripped with a backtracking /0+$/.
    assert.strictEqual(sent(`${"0".repeat(144_000)}1`), 1);
    assert.strictEqual(sent(`1${"0".repeat(144_000)}e-144000`), 1);
  });

  it("lets optional boolean and single-choice fields be skipped", () => {
    const form = parseElicitationForm(
      {
        type: "object",
        properties: {
          extras: { type: "boolean" },
          mode: { type: "string", enum: ["", "fast"] },
          confirm: { type: "boolean" },
          tier: { type: "string", enum: ["free", "pro"] },
        },
        required: ["confirm", "tier"],
      },
      "Configure run",
    );
    assert(form !== undefined);
    assert.deepStrictEqual(
      form.questions.map((question) => [question.id, question.required]),
      [
        ["extras", false],
        ["mode", false],
        ["confirm", undefined],
        ["tier", undefined],
      ],
    );
    assert.deepStrictEqual(form.content({ confirm: "true", tier: "pro" }), {
      confirm: true,
      tier: "pro",
    });
    assert.deepStrictEqual(
      form.content({ extras: "false", mode: "", confirm: "true", tier: "pro" }),
      { extras: false, mode: "", confirm: true, tier: "pro" },
    );
    assert.isUndefined(form.content({ extras: "true", tier: "pro" }));
  });
});

describe("parseElicitationForm defaults", () => {
  const recommended = (property: Record<string, unknown>) => {
    const form = parseElicitationForm({ type: "object", properties: { pick: property } }, "Pick");
    assert(form !== undefined);
    const [question] = form.questions;
    assert(question !== undefined);
    return {
      options: question.options,
      values: question.options.filter((option) => option.recommended).map((option) => option.value),
      content: (answer: unknown) => form.content({ pick: answer }),
    };
  };
  const oneOf = [
    { const: "a", title: "A" },
    { const: "b", title: "B" },
    { const: "c", title: "C" },
  ];

  it("marks a valid default as the recommended answer, which submits as typed", () => {
    const single = recommended({ type: "string", title: "One", oneOf, default: "b" });
    assert.deepStrictEqual(single.values, ["b"]);
    assert.deepStrictEqual(single.content("b"), { pick: "b" });

    const many = recommended({
      type: "array",
      title: "Many",
      items: { anyOf: oneOf },
      default: ["a", "zzz", "c"],
    });
    assert.deepStrictEqual(many.values, ["a", "c"]);
    assert.deepStrictEqual(many.content(["a", "c"]), { pick: ["a", "c"] });

    const lone = recommended({ type: "boolean", title: "Agree", default: true });
    assert.deepStrictEqual(lone.values, ["true"]);
    assert.deepStrictEqual(lone.content("true"), { pick: true });
  });

  const prefilled = (property: Record<string, unknown>, required = false) => {
    const form = parseElicitationForm(
      {
        type: "object",
        properties: { field: property },
        ...(required ? { required: ["field"] } : {}),
      },
      "Fill in",
    );
    assert(form !== undefined);
    const [question] = form.questions;
    assert(question !== undefined);
    return { question, content: (answer: unknown) => form.content({ field: answer }) };
  };

  it("prefills a valid text or number default, which submits typed", () => {
    const tabWidth = prefilled(
      { type: "number", title: "Tab width", minimum: 1, maximum: 8, default: 2 },
      true,
    );
    assert.strictEqual(tabWidth.question.initialAnswer, "2");
    assert.strictEqual(tabWidth.question.required, true);
    assert.deepStrictEqual(tabWidth.content(tabWidth.question.initialAnswer), { field: 2 });

    const name = prefilled({ type: "string", title: "Project name", default: "t3code" });
    assert.strictEqual(name.question.initialAnswer, "t3code");
    // An optional field can still be cleared.
    assert.deepStrictEqual(name.content(""), { field: "" });
    assert.isUndefined(prefilled({ type: "string", title: "Project name" }).question.initialAnswer);
  });

  it("ignores a text or number default that is not a valid answer", () => {
    for (const property of [
      { type: "number", minimum: 1, maximum: 8, default: 9 },
      { type: "number", minimum: 1, default: 0 },
      { type: "number", default: "two" },
      { type: "integer", default: 2.5 },
      { type: "string", maxLength: 3, default: "toolong" },
      { type: "string", minLength: 5, default: "abc" },
      { type: "string", default: 7 },
    ]) {
      assert.isUndefined(prefilled(property).question.initialAnswer, JSON.stringify(property));
    }
  });

  it("ignores a default that is not a valid answer", () => {
    const plain = recommended({ type: "string", title: "One", oneOf });
    for (const property of [
      { type: "string", title: "One", oneOf, default: "zzz" },
      { type: "array", title: "Many", items: { anyOf: oneOf }, default: ["zzz"] },
      { type: "array", title: "Many", items: { anyOf: oneOf }, maxItems: 1, default: ["a", "b"] },
      { type: "boolean", title: "Agree", default: "maybe" },
    ]) {
      assert.deepStrictEqual(recommended(property).values, []);
    }
    assert.deepStrictEqual(plain.options, [
      { label: "A", description: "A", value: "a" },
      { label: "B", description: "B", value: "b" },
      { label: "C", description: "C", value: "c" },
    ]);
  });
});

describe("withOptionalChoices", () => {
  const choice = (id: string) => ({
    id,
    header: id,
    question: id,
    options: [{ label: "Fast", description: "Fast", value: "fast" }],
  });
  const form = withOptionalChoices(
    {
      questions: [
        choice("mode"),
        choice("tier"),
        { ...choice("tags"), multiSelect: true },
        { ...choice("notes"), options: [] },
      ],
      respond: (answers) => ({ action: "accept", content: { answered: Object.keys(answers) } }),
    },
    {
      type: "object",
      properties: {
        mode: { type: "string" },
        tier: { type: "string" },
        tags: { type: "array" },
        notes: { type: "string" },
      },
      required: ["tier"],
    },
  );

  it("answers without a skipped choice and cancels without a required one", () => {
    assert.deepStrictEqual(form.respond({ tier: "fast" }), {
      action: "accept",
      content: { answered: ["tier"] },
    });
    assert.deepStrictEqual(form.respond({ mode: "fast" }), { action: "cancel" });
  });
});
