import type { OrchestrationV2UserInputQuestion } from "@t3tools/contracts/orchestrationV2";
import type { ProviderUserInputAnswers } from "@t3tools/contracts/providerPolicy";
import { generatedMediaEmbed } from "@t3tools/shared/generatedImageMarkdown";
import * as Base64 from "effect/encoding/Base64";
import { type DefaultTreeAdapterTypes, parseFragment, serializeOuter } from "parse5";

type Node = DefaultTreeAdapterTypes.ChildNode;
type Element = DefaultTreeAdapterTypes.Element;
type Parent = DefaultTreeAdapterTypes.ParentNode;

interface Option {
  readonly value: string;
  /** Empty when the form gives none. */
  readonly label: string;
  readonly checked: boolean;
  readonly disabled: boolean;
}

interface Block {
  readonly text: string;
  /** A plain line that can ask the question of the field after it, unlike a list or a picture. */
  readonly asks: boolean;
}

interface Field {
  readonly name: string;
  readonly kind: "radio" | "checkbox" | "select" | "text" | "card";
  readonly label: string;
  readonly legend: string;
  /** Where the legend stands in `context`: ahead of what its fieldset says, after what came before. */
  readonly legendAt: number;
  /** What the form says around the field, as Markdown. */
  readonly context: Block[];
  readonly options: Option[];
  readonly multiple: boolean;
  required: boolean;
  readonly value: string;
  readonly placeholder: string;
}

export interface OmpAskForm {
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  /** The form data omp expects for the answers, by control name. */
  readonly data: (answers: ProviderUserInputAnswers) => Record<string, unknown>;
}

const CONTROLS = new Set(["input", "select", "textarea"]);
const SKIPPED = new Set(
  "button head iframe link meta noscript script style template title".split(" "),
);
const INLINE = new Set(
  "a abbr b cite code del em i ins kbd label mark q s samp small span strong sub sup tt u var".split(
    " ",
  ),
);
const UNASKED_INPUTS = new Set(["button", "file", "hidden", "image", "reset", "submit"]);

const isElement = (node: Node): node is Element => "tagName" in node;
const attribute = (element: Element, name: string) =>
  element.attrs.find((candidate) => candidate.name === name)?.value;

function descendants(parent: Parent, matches: (element: Element) => boolean): Element[] {
  return parent.childNodes.flatMap((node) =>
    isElement(node) ? [...(matches(node) ? [node] : []), ...descendants(node, matches)] : [],
  );
}

const hasControls = (parent: Parent) =>
  descendants(parent, (element) => CONTROLS.has(element.tagName)).length > 0;

const collapse = (text: string) =>
  text
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .trim();

/** Text as laid out: source line breaks are spaces, only `<br>` breaks a line. */
function rawText(node: Node, markdown: boolean): string {
  if ("value" in node) return node.value.replace(/\s+/g, " ");
  if (!isElement(node) || SKIPPED.has(node.tagName) || CONTROLS.has(node.tagName)) return "";
  if (node.tagName === "br") return "\n";
  if (node.tagName === "img") return attribute(node, "alt") ?? "";
  if (node.tagName === "svg") {
    const title = node.childNodes.find((child) => isElement(child) && child.tagName === "title");
    return attribute(node, "aria-label") ?? (title === undefined ? "" : sourceText(title));
  }
  const inner = node.childNodes.map((child) => rawText(child, markdown)).join("");
  if (markdown && inner.trim() !== "") {
    if (node.tagName === "code") return `\`${inner}\``;
    if (node.tagName === "strong" || node.tagName === "b") return `**${inner.trim()}**`;
  }
  return INLINE.has(node.tagName) ? inner : ` ${inner} `;
}

const textOf = (node: Node, markdown = false) => collapse(rawText(node, markdown));

/** omp tells its model to draw with these theme variables, which an image cannot read. Mid-tones show on any theme. */
const SVG_COLORS: Record<string, string> = {
  surface: "none",
  accent: "#388bfd",
  success: "#2da44e",
  warning: "#bf8700",
  error: "#e5534b",
  c1: "#388bfd",
  c2: "#2da44e",
  c3: "#bf8700",
  c4: "#e5534b",
  c5: "#a371f7",
  c6: "#1b9e9e",
};
const SVG_TEXT = "#848d97";
/** The question is stored and sent to every client, drawing included. */
const MAX_SVG_BYTES = 64 * 1024;

/** An inline `<svg>` as an image source, empty when too large: model markup never becomes part of the page. */
function svgSource(svg: Element): string {
  const has = (name: string) => svg.attrs.some((candidate) => candidate.name === name);
  const markup = serializeOuter(svg)
    // The HTML serializer writes an entity XML does not know.
    .replaceAll("&nbsp;", "&#160;")
    .replace(/var\(\s*--([\w-]+)[^)]*\)/g, (_, name: string) => SVG_COLORS[name] ?? SVG_TEXT);
  if (Buffer.byteLength(markup) > MAX_SVG_BYTES) return "";
  const added = [
    has("xmlns") ? "" : ' xmlns="http://www.w3.org/2000/svg"',
    markup.includes("xlink:") && !has("xlink") ? ' xmlns:xlink="http://www.w3.org/1999/xlink"' : "",
    has("color") ? "" : ` color="${SVG_TEXT}"`,
    has("font-family") ? "" : ' font-family="sans-serif"',
  ].join("");
  return `data:image/svg+xml;base64,${Base64.encode(markup.replace("<svg", `<svg${added}`))}`;
}

function picture(node: Element): string {
  const alt = textOf(node).replace(/\s+/g, " ");
  const source = node.tagName === "svg" ? svgSource(node) : (attribute(node, "src") ?? "").trim();
  if (source === "") {
    return alt ? `[${alt}]` : node.tagName === "svg" ? "[Picture too large to show]" : "";
  }
  // Clients load a path through the asset route their chat images use, relative to the workspace.
  if (!/^(?:https?|data|file):/i.test(source)) return generatedMediaEmbed(source, alt);
  const unsafe = /^data:/i.test(source) ? /[<>\s\\&]/g : /[<>\s\\]/g;
  return `![${alt.replace(/[\\[\]]/g, "\\$&")}](<${source.replace(unsafe, encodeURIComponent)}>)`;
}

function sourceText(node: Node): string {
  if ("value" in node) return node.value;
  return isElement(node) ? node.childNodes.map(sourceText).join("") : "";
}

function readFields(root: Parent): Field[] {
  const fields: Field[] = [];
  const groups = new Map<string, Field>();
  const controlIds = new Set(
    descendants(root, (element) => CONTROLS.has(element.tagName)).flatMap(
      (element) => attribute(element, "id") ?? [],
    ),
  );
  const labels = new Map(
    descendants(root, (element) => element.tagName === "label").flatMap((label) => {
      const target = attribute(label, "for");
      return target !== undefined && controlIds.has(target) ? [[target, label] as const] : [];
    }),
  );
  let context: Block[] = [];
  let inline = "";
  let legend = "";
  let legendAt = 0;

  /** Text among or after a field's options joins its context, ahead of the line that asks its question. */
  const surround = (field: Field) => {
    field.context.splice(
      field.context.at(-1)?.asks ? -1 : field.context.length,
      0,
      ...context.map(({ text }) => ({ text, asks: false })),
    );
    context = [];
  };
  const push = (text: string, asks: boolean) => {
    if (text !== "") context.push({ text, asks });
  };
  const flush = () => {
    push(collapse(inline), true);
    inline = "";
  };
  const add = (field: Pick<Field, "name" | "kind"> & Partial<Field>) => {
    const added: Field = {
      label: "",
      legend,
      legendAt,
      context,
      options: [],
      multiple: false,
      required: false,
      value: "",
      placeholder: "",
      ...field,
    };
    fields.push(added);
    context = [];
    legendAt = 0;
    return added;
  };

  const control = (element: Element, wrapping: string) => {
    flush();
    const name = attribute(element, "name") ?? "";
    // omp submits only named controls.
    if (name === "") return;
    const target = labels.get(attribute(element, "id") ?? "");
    const label =
      wrapping ||
      (target === undefined ? "" : textOf(target)) ||
      (attribute(element, "aria-label") ?? attribute(element, "title") ?? "").trim();
    const required = attribute(element, "required") !== undefined;
    const placeholder = (attribute(element, "placeholder") ?? "").replace(/\s+/g, " ").trim();
    if (element.tagName === "select") {
      const options = descendants(element, (child) => child.tagName === "option").map((option) => {
        const text = textOf(option);
        return {
          value: attribute(option, "value") ?? text,
          label: text,
          checked: attribute(option, "selected") !== undefined,
          disabled: attribute(option, "disabled") !== undefined,
        };
      });
      const multiple = attribute(element, "multiple") !== undefined;
      add({ name, kind: "select", label, options, multiple, required: required || !multiple });
      return;
    }
    if (element.tagName === "textarea") {
      const value = element.childNodes.map(sourceText).join("");
      add({ name, kind: "text", label, required, placeholder, value });
      return;
    }
    const type = (attribute(element, "type") ?? "text").toLowerCase();
    if (UNASKED_INPUTS.has(type)) return;
    const value = attribute(element, "value");
    if (type !== "radio" && type !== "checkbox") {
      add({ name, kind: "text", label, required, placeholder, value: value ?? "" });
      return;
    }
    const key = `${type}:${name}`;
    let group = groups.get(key);
    if (group === undefined) {
      group = add({ name, kind: type, multiple: type === "checkbox" });
      groups.set(key, group);
    } else {
      surround(group);
    }
    group.required ||= required;
    group.options.push({
      value: value ?? "on",
      label,
      checked: attribute(element, "checked") !== undefined,
      disabled: attribute(element, "disabled") !== undefined,
    });
  };

  const table = (element: Element) => {
    const rows = descendants(element, (child) => child.tagName === "tr").map((row) =>
      row.childNodes.filter(
        (cell): cell is Element =>
          isElement(cell) && (cell.tagName === "td" || cell.tagName === "th"),
      ),
    );
    if (!hasControls(element)) {
      const lines = rows.map(
        (cells) =>
          `| ${cells.map((cell) => textOf(cell, true).replace(/\n/g, " ").replaceAll("|", "\\|")).join(" | ")} |`,
      );
      const [head, ...body] = lines;
      if (head === undefined) return;
      push([head, `|${" --- |".repeat(rows[0]?.length ?? 1)}`, ...body].join("\n"), false);
      return;
    }
    let header: ReadonlyArray<string> = [];
    for (const cells of rows) {
      const text = cells
        .filter((cell) => !hasControls(cell))
        .map((cell) => textOf(cell))
        .filter(Boolean)
        .join(" · ");
      if (!cells.some(hasControls)) {
        if (cells.every((cell) => cell.tagName === "th"))
          header = cells.map((cell) => textOf(cell));
        else push(text, true);
        continue;
      }
      const names = cells.flatMap((cell) =>
        descendants(cell, (child) => CONTROLS.has(child.tagName)).map((child) =>
          attribute(child, "name"),
        ),
      );
      // Options side by side are named by their column; one option per row is named by the row.
      const matrix = new Set(names).size < names.length;
      if (matrix) push(text, true);
      cells.forEach((cell, column) => {
        for (const child of descendants(cell, (inner) => CONTROLS.has(inner.tagName))) {
          control(child, textOf(cell) || (matrix ? "" : text) || (header[column] ?? ""));
        }
      });
    }
  };

  const walk = (node: Node): void => {
    if (!isElement(node)) {
      inline += rawText(node, true);
      return;
    }
    const tag = node.tagName;
    if (SKIPPED.has(tag)) return;
    if (CONTROLS.has(tag)) return control(node, "");
    switch (tag) {
      case "label": {
        const controls = descendants(node, (child) => CONTROLS.has(child.tagName));
        for (const child of controls) control(child, textOf(node));
        const target = attribute(node, "for");
        if (controls.length === 0 && (target === undefined || labels.get(target) !== node)) {
          node.childNodes.forEach(walk);
        }
        return;
      }
      case "fieldset": {
        flush();
        const outer = legend;
        const title = node.childNodes.find(
          (child) => isElement(child) && child.tagName === "legend",
        );
        if (title !== undefined) {
          if (outer !== "") push(textOf(title), true);
          else {
            legend = textOf(title);
            legendAt = context.length;
            // The legend asks now, not a line above the fieldset.
            context = context.map(({ text }) => ({ text, asks: false }));
          }
        }
        for (const child of node.childNodes) if (child !== title) walk(child);
        flush();
        legend = outer;
        return;
      }
      case "booldeck": {
        flush();
        for (const card of descendants(node, (child) => child.tagName === "card")) {
          const start = context.length;
          card.childNodes.forEach(walk);
          flush();
          // The card's first line is its question, even below a picture that would push it out of view.
          const line = context.findIndex((block, at) => at > start && block.asks);
          if (line !== -1 && !context[start]?.asks) {
            context.splice(start, 0, ...context.splice(line, 1));
          }
          const name = attribute(card, "name") ?? "";
          if (name === "") continue;
          const side = (key: "yes" | "no", fallback: string) => ({
            value: String(key === "yes"),
            label: attribute(card, key)?.trim() || attribute(node, key)?.trim() || fallback,
            checked: false,
            disabled: false,
          });
          add({ name, kind: "card", options: [side("yes", "Yes"), side("no", "No")] });
        }
        return;
      }
      case "pre": {
        flush();
        const classes = [node, ...node.childNodes.filter(isElement)]
          .map((element) => attribute(element, "class") ?? "")
          .join(" ");
        const language = /(?:^|\s)(?:language-)?mermaid(?:\s|$)/i.test(classes) ? "mermaid" : "";
        push(`\`\`\`${language}\n${sourceText(node).replace(/^\n/, "").trimEnd()}\n\`\`\``, false);
        return;
      }
      case "table":
        flush();
        table(node);
        return;
      case "ul":
      case "ol":
        if (hasControls(node)) break;
        flush();
        push(
          node.childNodes
            .filter((child) => isElement(child) && child.tagName === "li")
            .map((item, index) => `${tag === "ol" ? `${index + 1}.` : "-"} ${textOf(item, true)}`)
            .join("\n"),
          false,
        );
        return;
      case "img":
      case "svg":
        flush();
        push(picture(node), false);
        return;
    }
    if (INLINE.has(tag) || tag === "br") {
      if (hasControls(node)) node.childNodes.forEach(walk);
      else inline += rawText(node, true);
      return;
    }
    flush();
    node.childNodes.forEach(walk);
    flush();
  };

  root.childNodes.forEach(walk);
  flush();
  const last = fields.at(-1);
  if (last !== undefined) surround(last);
  return fields;
}

/** omp adds a typed "Other" answer to groups of two or more options that have none of their own. */
const takesOther = (field: Field) =>
  (field.kind === "radio" || field.kind === "checkbox") &&
  field.options.length > 1 &&
  !field.options.some((option) => /^\s*other\b/i.test(option.label || option.value));

const hasText = (field: Field) =>
  field.label !== "" ||
  field.legend !== "" ||
  field.context.length > 0 ||
  field.options.some((option) => option.label !== "");

function toQuestion(
  field: Field,
  index: number,
  fields: ReadonlyArray<Field>,
): OrchestrationV2UserInputQuestion {
  const lone =
    field.options.length === 1 && (field.kind === "radio" || field.kind === "checkbox")
      ? field.options[0]
      : undefined;
  const asked = field.context.some((block) => block.asks);
  // A lone option that asks its own question is answered with "Yes", not with its label again.
  const ownQuestion = asked ? "" : (lone?.label ?? "");
  const title = field.label || ownQuestion || (asked ? "" : field.legend);
  const blocks = field.context.map((block) => block.text);
  blocks.splice(title === field.legend ? field.legendAt : blocks.length, 0, title);
  const question = blocks.filter(Boolean).join("\n\n");
  const other = takesOther(field);
  return {
    id: `q${index + 1}`,
    header: (title === field.legend ? "" : field.legend) || `Question ${index + 1}`,
    question: question || (fields.some(hasText) ? `Question ${index + 1}` : field.name),
    options: field.options
      .filter((option) => !option.disabled)
      .map((option) => {
        const label =
          option === lone
            ? (ownQuestion === "" && option.label) || "Yes"
            : option.label.trim() || option.value.trim() || "No answer";
        return {
          label,
          description: label,
          value: option.value,
          ...(option.checked ? { recommended: true } : {}),
        };
      }),
    required: field.required,
    ...(field.kind === "text"
      ? {
          ...(field.value === "" ? {} : { initialAnswer: field.value }),
          ...(field.placeholder === "" ? {} : { placeholder: field.placeholder }),
        }
      : {
          multiSelect: field.multiple,
          allowCustomAnswer: other,
          ...(other && field.multiple ? { customAnswerWithSelections: true } : {}),
        }),
  };
}

function toValue(field: Field, answer: unknown): unknown {
  if (field.kind === "text") return typeof answer === "string" ? answer : undefined;
  const offered = new Set(
    field.options.flatMap((option) => (option.disabled ? [] : [option.value])),
  );
  const given = (Array.isArray(answer) ? answer : [answer]).filter(
    (value): value is string => typeof value === "string",
  );
  const values = [...new Set(given.filter((value) => offered.has(value)))];
  const typed = given.find((value) => !offered.has(value) && value.trim() !== "");
  if (typed !== undefined && takesOther(field)) values.push(typed);
  if (field.kind === "card") return values[0] === undefined ? undefined : values[0] === "true";
  return field.multiple && field.options.length > 1 ? values : values[0];
}

/** An omp `form` dialog as T3 questions; undefined when it holds nothing to answer. */
export function parseOmpAskForm(html: string): OmpAskForm | undefined {
  const document = parseFragment(html);
  const form = descendants(document, (element) => element.tagName === "form")[0] ?? document;
  const fields = readFields(form).filter(
    (field) => field.kind === "text" || field.options.some((option) => !option.disabled),
  );
  if (fields.length === 0) return undefined;
  const questions = fields.map(toQuestion);
  return {
    questions,
    data: (answers) =>
      Object.fromEntries(
        fields.flatMap((field, index) => {
          const value = toValue(field, answers[`q${index + 1}`]);
          return value === undefined ? [] : [[field.name, value]];
        }),
      ),
  };
}
