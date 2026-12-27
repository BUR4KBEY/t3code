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
      <card name="badge"><p>Stale badge</p></card>
      <card name="toast"><p>Slow toast</p></card>
    </booldeck></form>`);
    assert.deepEqual(
      deck.questions[1]?.options.map((option) => option.label),
      ["Fix", "Ignore"],
    );
    assert.deepEqual(deck.data({ q1: "true", q2: "false" }), { n1: true, badge: false });
  });

  it("has nothing to show for a form without named controls", () => {
    assert.isUndefined(parseOmpAskForm("<form><p>Hello</p><input></form>"));
  });
});
