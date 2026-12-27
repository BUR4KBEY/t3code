import { assert, describe, it } from "@effect/vitest";

import { parseOmpAskForm } from "./askForm.ts";

const ask = (html: string) => {
  const form = parseOmpAskForm(html);
  assert.isDefined(form);
  return form!;
};

describe("omp ask forms", () => {
  it("asks each control once and answers by control name", () => {
    const form = ask(`<form>
      <p>We need <b>two</b> decisions.</p><ul><li>Run <code>db:migrate</code></li></ul>
      <fieldset><legend>Which database?</legend>
        <label><input type="radio" name="db" value="pg" checked> Postgres</label>
        <label><input type="radio" name="db" value="sqlite"> SQLite</label>
      </fieldset>
      <p>Which features?</p>
      <label><input type="checkbox" name="features" value="auth"> Auth</label>
      <label><input type="checkbox" name="features" value="billing"> Billing</label>
      <label>Region <select name="region"><option value="">None</option><option value="eu">Europe</option></select></label>
      <label>Port <input type="number" name="port" value="8080" placeholder="1-65535"></label>
      <label><input type="checkbox" name="tls" value="on"> Use TLS</label>
      <input type="hidden" name="token" value="x"><button name="go">Go</button>
    </form>`);
    assert.deepEqual(
      form.questions.map(({ header, question }) => [header, question]),
      [
        ["Question 1", "We need **two** decisions.\n\n- Run `db:migrate`\n\nWhich database?"],
        ["Question 2", "Which features?"],
        ["Question 3", "Region"],
        ["Question 4", "Port"],
        ["Question 5", "Use TLS"],
      ],
    );
    assert.deepEqual(
      form.questions[4]?.options.map((option) => option.label),
      ["Yes"],
    );
    assert.deepEqual(form.questions[0]?.options, [
      { label: "Postgres", description: "Postgres", value: "pg", recommended: true },
      { label: "SQLite", description: "SQLite", value: "sqlite" },
    ]);
    assert.deepEqual(
      form.data({ q1: "DuckDB", q2: ["auth", "Search"], q3: "", q4: "9000", q5: ["on"] }),
      { db: "DuckDB", features: ["auth", "Search"], region: "", port: "9000", tls: "on" },
    );
    // omp fails the whole call on a value the control does not offer.
    assert.deepEqual(form.data({ q3: "mars", q5: [] }), { features: [] });
  });

  it("keeps the question when a picture or diagram sits between it and the options", () => {
    const form = ask(`<form>
      <p>Which layout?</p><img src="shots/new [2].png" alt="New layout">
      <label><input type="radio" name="l" value="a"> A</label>
      <label><input type="radio" name="l" value="b"> B</label>
      <p>About the flow.</p>
      <fieldset><legend>Which flow?</legend><pre class="mermaid">graph TD
  A--&gt;B</pre>
        <label><input type="radio" name="f" value="a"> A</label>
        <label><input type="radio" name="f" value="b"> B</label>
      </fieldset>
      <img src="data:image/svg+xml,<svg a='1'/>"><input name="n">
    </form>`);
    assert.deepEqual(
      form.questions.map(({ question }) => question),
      [
        "Which layout?\n\n![New layout](<shots/new [2].png>)",
        "About the flow.\n\nWhich flow?\n\n```mermaid\ngraph TD\n  A-->B\n```",
        "![](<data:image/svg+xml,%3Csvg%20a='1'/%3E>)",
      ],
    );
    assert.deepEqual(
      ask(`<form><input name="only"></form>`).questions.map(({ question }) => question),
      ["only"],
    );
  });

  it("turns inline SVG into a standalone image, never into markup", () => {
    const [question] = ask(`<form><svg viewBox="0 0 9 9"><title>Plan</title>
      <path stroke="var(--border)" d="M0 0"/><text>a&nbsp;b</text></svg><input name="n"></form>`).questions;
    const [, encoded = ""] =
      /^!\[Plan\]\(<data:image\/svg\+xml;base64,([\w+/=]+)>\)$/.exec(question?.question ?? "") ??
      [];
    const svg = Buffer.from(encoded, "base64").toString();
    assert.include(svg, 'xmlns="http://www.w3.org/2000/svg"');
    assert.include(svg, "a&#160;b");
    assert.notInclude(svg, "var(");
    const large = ask(
      `<form><svg><title>Plan</title><text>${"x".repeat(65_536)}</text></svg><input name="n"></form>`,
    );
    assert.strictEqual(large.questions[0]?.question, "[Plan]");
  });

  it("names matrix options by column and one-per-row options by row", () => {
    const matrix = ask(`<form><table>
      <tr><th></th><th>Keep</th><th>Drop</th></tr>
      <tr><td>Redis</td><td><input type="radio" name="redis" value="k"></td><td><input type="radio" name="redis" value="d"></td></tr>
      <tr><td>Kafka</td><td><input type="radio" name="kafka" value="k"></td><td><input type="radio" name="kafka" value="d"></td></tr>
    </table></form>`);
    assert.deepEqual(
      matrix.questions.map(({ question, options }) => [question, options.map((o) => o.label)]),
      [
        ["Redis", ["Keep", "Drop"]],
        ["Kafka", ["Keep", "Drop"]],
      ],
    );
    const rows = ask(`<form><p>Pick a plan</p><table>
      <tr><td><input type="radio" name="plan" value="a"></td><td>Small</td><td>$5</td></tr>
      <tr><td><input type="radio" name="plan" value="b"></td><td>Large</td><td>$9</td></tr>
    </table></form>`);
    assert.deepEqual(
      rows.questions.map(({ question, options }) => [question, options.map((o) => o.label)]),
      [["Pick a plan", ["Small · $5", "Large · $9"]]],
    );
  });

  it("answers swipe cards with booleans and omits skipped ones", () => {
    const deck = ask(`<form><p>What should I fix?</p><booldeck yes="Fix" no="Ignore">
      <card name="n1"><p>N+1 queries</p></card>
      <card name="badge"><img src="badge.png" alt="Badge"><p>Stale badge</p></card>
      <card name="toast"><p>Slow toast</p></card>
    </booldeck></form>`);
    assert.deepEqual(
      deck.questions[1]?.options.map((option) => option.label),
      ["Fix", "Ignore"],
    );
    assert.strictEqual(deck.questions[1]?.question, "Stale badge\n\n![Badge](<badge.png>)");
    assert.deepEqual(deck.data({ q1: "true", q2: "false" }), { n1: true, badge: false });
  });

  it("has nothing to show for a form without named controls", () => {
    assert.isUndefined(parseOmpAskForm("<form><p>Hello</p><input></form>"));
  });
});
