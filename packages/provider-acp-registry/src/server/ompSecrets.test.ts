import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Redacted from "effect/Redacted";

import { makeOmpSecrets } from "./ompSecrets.ts";

it.effect("hands omp a secret on stdin in the session's profile, and relays its refusal", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped();
    const commandPath = `${directory}/omp`;
    yield* fileSystem.writeFileString(
      commandPath,
      `#!/bin/sh
echo "$*" >> "${directory}/args"
case "$*" in
  *"secrets list") printf 'storage: OS keychain\\nnpm\\t2026-12-22T10:25:59.658Z\\n' ;;
  *"secrets add"*) cat > "${directory}/value" ;;
  *) printf 'error: Secret not found.\\n\\nUSAGE\\n  $ omp secrets\\n' >&2; exit 1 ;;
esac
`,
    );
    yield* fileSystem.chmod(commandPath, 0o755);
    const secrets = yield* makeOmpSecrets({
      commandPath,
      commandArgs: ["--profile", "work", "acp"],
      cwd: directory,
      environment: process.env,
    });

    const saved = yield* secrets.save({ name: "npm", value: Redacted.make("line one\nline two") });
    assert.deepEqual(saved, {
      encrypted: true,
      secrets: [{ name: "npm", updatedAt: "2026-12-22T10:25:59.658Z" }],
    });
    assert.equal(yield* fileSystem.readFileString(`${directory}/value`), "line one\nline two");
    assert.equal(
      yield* fileSystem.readFileString(`${directory}/args`),
      "--profile work secrets add npm --stdin\n--profile work secrets list\n",
    );
    const refused = yield* secrets.remove("gone").pipe(Effect.flip);
    assert.equal(refused.message, "Secret not found.");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
