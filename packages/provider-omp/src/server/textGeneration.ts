import { TextGenerationError } from "@t3tools/contracts/git";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { OmpSettings } from "../settings.ts";
import { applyOmpModel, ompToollessArgs } from "./launch.ts";
import { field, makeOmpConnection, num, str } from "./rpc.ts";

const TIMEOUT_MS = 180_000;
const PROMPT_ID = "t3-text-generation";
const SYSTEM_PROMPT =
  "Complete the request using only the text it contains. You have no tools and cannot read files.";

const isTextGenerationError = Schema.is(TextGenerationError);

const WORD_JOINER = "\u2060";

/**
 * omp runs a prompt that starts with `/` as a command and attaches the file behind any `@path`,
 * even without tools. Prompts here quote diffs and other people's messages, so neither may happen.
 */
export const inertOmpPrompt = (prompt: string) =>
  WORD_JOINER + prompt.replaceAll("@", `@${WORD_JOINER}`);

// The provider's message can echo credentials, so only its HTTP status is shown.
function failureDetail(result: unknown): string {
  const error = field(result, "error");
  const status = num(error, "httpStatus");
  if (str(error, "code") === "cost_cap") return "oh-my-pi reached its session cost limit.";
  return status === undefined
    ? "oh-my-pi could not generate text."
    : `oh-my-pi could not generate text: the model provider returned HTTP ${status}.`;
}

export const makeOmpTextGeneration = Effect.fn("OmpTextGeneration.makeOmpTextGeneration")(
  function* (
    settings: Pick<OmpSettings, "binaryPath" | "launchArgs">,
    environment: NodeJS.ProcessEnv,
  ) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const run: TextGenerationOperations.Runner = Effect.fn("OmpTextGeneration.run")(
      function* (request) {
        const { operation } = request;
        const connection = yield* makeOmpConnection({
          command: settings.binaryPath || "omp",
          args: [
            ...(yield* ompToollessArgs(settings)),
            "--no-skills",
            "--no-rules",
            "--no-context-files",
            "--system-prompt",
            SYSTEM_PROMPT,
          ],
          cwd: request.cwd,
          env: environment,
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        const baseline = yield* connection.request({ type: "get_state" });
        yield* applyOmpModel(connection, request.modelSelection, baseline);

        const accepted = yield* connection.request({
          id: PROMPT_ID,
          type: "prompt",
          message: inertOmpPrompt(request.prompt),
        });
        if (field(accepted, "agentInvoked") === false) {
          return yield* new TextGenerationError({
            operation,
            detail: "oh-my-pi did not send the request to a model.",
          });
        }
        let result: Record<string, unknown>;
        do {
          result = yield* Queue.take(connection.events);
        } while (result["type"] !== "prompt_result" || result["id"] !== PROMPT_ID);
        if (result["status"] !== "completed") {
          return yield* new TextGenerationError({ operation, detail: failureDetail(result) });
        }

        const reply = str(yield* connection.request({ type: "get_last_assistant_text" }), "text")
          ?.replaceAll(WORD_JOINER, "")
          .trim();
        if (!reply) {
          return yield* new TextGenerationError({
            operation,
            detail: "oh-my-pi returned empty output.",
          });
        }
        return yield* TextGenerationOperations.decodeJsonReply(request, "oh-my-pi", reply);
      },
      (effect, { operation }) =>
        effect.pipe(
          Effect.timeoutOrElse({
            duration: TIMEOUT_MS,
            orElse: () =>
              Effect.fail(
                new TextGenerationError({ operation, detail: "oh-my-pi request timed out." }),
              ),
          }),
          Effect.mapError((cause) =>
            isTextGenerationError(cause)
              ? cause
              : new TextGenerationError({
                  operation,
                  detail:
                    cause.operation === "launch" || cause.operation === "set_model"
                      ? `oh-my-pi text generation failed: ${cause.detail}`
                      : "oh-my-pi text generation failed.",
                  cause,
                }),
          ),
          Effect.scoped,
        ),
    );

    return TextGenerationOperations.fromRunner(
      "OmpTextGeneration",
      TextGenerationOperations.withoutInvestigation("oh-my-pi", run),
    );
  },
);
