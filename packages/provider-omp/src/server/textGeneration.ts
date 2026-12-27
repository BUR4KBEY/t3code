import { TextGenerationError } from "@t3tools/contracts/git";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { toJsonSchemaObject } from "@t3tools/provider-core/server/textGenerationUtils";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { OmpSettings } from "../settings.ts";
import { applyOmpModel, ompToollessArgs } from "./launch.ts";
import { field, makeOmpConnection, num, OmpRpcError, str } from "./rpc.ts";

const TIMEOUT_MS = 180_000;
const PROMPT_ID = "t3-text-generation";
const SYSTEM_PROMPT =
  "Complete the request using only the text it contains. You have no tools and cannot read files.";

const INVESTIGATION_TOOLS = ["read", "grep", "glob"];

const investigationSystemPrompt = (checkout: string, outputSchema: Schema.Top) =>
  `Complete the request by reading. You can only read files: you have no shell and cannot change anything.

The checkout is at ${checkout}, not in your working directory, which holds only its Git history. Give absolute paths under ${checkout} to your tools, and paths relative to it in your answer.

Read these URLs instead of running Git commands:
- git diff A...B: git://diff/A...B, with ?stat=1 for the file list only or ?path=<path> for one file
- git log A..B: git://log/A..B
- git show <rev>:<path>: git://show/<rev>:<path>

Your last message must be only a JSON object that matches this JSON schema:
${JSON.stringify(toJsonSchemaObject(outputSchema))}`;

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

/**
 * `--no-tools` makes the `--tools` list everything the model can call, MCP and extensions included.
 * An omp where that does not hold reports more tools here.
 */
const onlyReads = (state: unknown) => {
  const tools = field(state, "dumpTools");
  return (
    Array.isArray(tools) &&
    tools.length > 0 &&
    tools.every((tool) => INVESTIGATION_TOOLS.includes(str(tool, "name") ?? ""))
  );
};

export const makeOmpTextGeneration = Effect.fn("OmpTextGeneration.makeOmpTextGeneration")(
  function* (
    settings: Pick<OmpSettings, "binaryPath" | "launchArgs">,
    environment: NodeJS.ProcessEnv,
  ) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    /**
     * omp reads `.env` and `.omp/config.yml` from its working directory, and the checkout's are part
     * of the change under review. So omp runs beside it, in a clone without files, which also gives
     * `git://` the history.
     */
    const prepareInvestigation = Effect.fn("OmpTextGeneration.prepareInvestigation")(function* (
      checkout: string,
    ) {
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-omp-review-" });
      const cwd = path.join(directory, "history");
      const config = path.join(directory, "omp.yml");
      yield* fs.writeFileString(config, "fetch:\n  enabled: false\n");
      const exitCode = yield* spawner.exitCode(
        ChildProcess.make(
          "git",
          ["clone", "--quiet", "--shared", "--no-checkout", "--", checkout, cwd],
          { env: environment, stdin: "ignore", stdout: "ignore", stderr: "ignore" },
        ),
      );
      if (exitCode !== 0)
        return yield* new OmpRpcError({
          operation: "launch",
          detail: "Could not read the checkout's Git history.",
        });
      return { cwd, config };
    });

    const run: TextGenerationOperations.Runner = Effect.fn("OmpTextGeneration.run")(
      function* (request) {
        const { operation, investigate } = request;
        const investigation = investigate && (yield* prepareInvestigation(request.cwd));
        const connection = yield* makeOmpConnection({
          command: settings.binaryPath || "omp",
          args: [
            ...(yield* ompToollessArgs(
              settings,
              investigate &&
                ((value) =>
                  value.startsWith("~") ? value : path.resolve(investigate.projectCwd, value)),
            )),
            // This mode asks before a call that does more than read, and before `ssh://`. T3 declines.
            ...(investigation
              ? [
                  "--tools",
                  INVESTIGATION_TOOLS.join(","),
                  "--approval-mode",
                  "always-ask",
                  "--config",
                  investigation.config,
                ]
              : []),
            "--no-skills",
            "--no-rules",
            "--no-context-files",
            "--system-prompt",
            investigation
              ? investigationSystemPrompt(request.cwd, request.outputSchema)
              : SYSTEM_PROMPT,
          ],
          cwd: investigation?.cwd ?? request.cwd,
          env: environment,
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        const baseline = yield* connection.request({ type: "get_state" });
        if (investigate && !onlyReads(baseline))
          return yield* TextGenerationOperations.investigationUnsupported(
            operation,
            "This oh-my-pi version",
          );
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
          if (result["type"] === "extension_ui_request" && typeof result["id"] === "string")
            yield* connection.send({
              type: "extension_ui_response",
              id: result["id"],
              cancelled: true,
            });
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
      (effect, { operation, investigate }) =>
        effect.pipe(
          Effect.timeoutOrElse({
            duration: investigate?.timeoutMs ?? TIMEOUT_MS,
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
                    cause._tag === "OmpRpcError" &&
                    (cause.operation === "launch" || cause.operation === "set_model")
                      ? `oh-my-pi text generation failed: ${cause.detail}`
                      : "oh-my-pi text generation failed.",
                  cause,
                }),
          ),
          Effect.scoped,
        ),
    );

    return TextGenerationOperations.fromRunner("OmpTextGeneration", run);
  },
);
