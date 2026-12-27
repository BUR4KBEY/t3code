import * as Schema from "effect/Schema";

/** The command of T3's extension that reads a plan. Kept out of T3's menus. */
export const OMP_PLAN_COMMAND = "t3-plan";

const encodeRequest = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ id: Schema.String, file: Schema.String })),
);
export const readPlanPrompt = (id: string, file: string) =>
  `/${OMP_PLAN_COMMAND} ${encodeRequest({ id, file })}`;

/** The status line entry that carries its answer. */
export const OMP_PLAN_STATUS_KEY = "t3-plan";
export const APPROVE_PLAN = "Approve and execute";
export const REFINE_PLAN = "Refine plan";

const MAX_PLAN_KB = 256;

/** `id` is the approval's. With `problem`, `text` is at most the start of the plan. */
const OmpPlan = Schema.Struct({
  id: Schema.String,
  text: Schema.optional(Schema.String),
  problem: Schema.optional(Schema.Literals(["unreadable", "large"])),
});
export type OmpPlan = typeof OmpPlan.Type;
export const decodeOmpPlan = Schema.decodeUnknownOption(Schema.fromJsonString(OmpPlan));

export const planProblem = (problem: NonNullable<OmpPlan["problem"]>, file: string) =>
  problem === "large"
    ? `T3 Code cannot show the whole plan, because its file is larger than ${MAX_PLAN_KB} KB: ${file}`
    : `T3 Code cannot show this plan, because its file is missing, empty or unreadable: ${file}`;

/**
 * Part of T3's extension. omp writes a plan with the real values of the secrets it hides from the
 * agent, and T3 stores and syncs what it shows, so the text has to pass omp's own filter first.
 */
export const PLAN_SOURCE = `
function addPlanCommand(pi) {
  pi.registerCommand(${JSON.stringify(OMP_PLAN_COMMAND)}, {
    description: "Used by T3 Code to show a plan",
    handler: async (args, ctx) => {
      const { id, file } = JSON.parse(args);
      let plan;
      try {
        const session = pi.pi.AgentRegistry.global().get(ctx.agent.id).session;
        // Undefined means that the user turned hiding off. Anything else unknown shows no plan.
        if (!("obfuscator" in session)) throw new Error("No filter");
        const hide = (text) => {
          if (session.obfuscator === undefined) return text;
          const hidden = session.obfuscator.obfuscate(text);
          if (typeof hidden !== "string") throw new Error("No filtered text");
          return hidden;
        };
        const stats = statSync(file);
        if (!stats.isFile()) throw new Error("Not a file");
        const text = readFileSync(file, "utf8");
        plan =
          stats.size > ${MAX_PLAN_KB * 1024}
            ? { problem: "large", text: hide(text.split("\\n", 12).join("\\n").slice(0, 2000)) }
            : text.trim() ? { text: hide(text) } : { problem: "unreadable" };
      } catch {
        plan = { problem: "unreadable" };
      }
      ctx.ui.setStatus(${JSON.stringify(OMP_PLAN_STATUS_KEY)}, JSON.stringify({ id, ...plan }));
    },
  });
}
`;
