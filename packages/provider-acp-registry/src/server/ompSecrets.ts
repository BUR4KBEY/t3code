import {
  ProviderSecretsError,
  type ProviderSecretsResult,
} from "@t3tools/contracts/providerSecrets";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const TIMEOUT = "20 seconds";

/** `--profile` picks which agent folder, and so which secrets, a session uses. */
function profileArgs(args: ReadonlyArray<string>): ReadonlyArray<string> {
  const index = args.findIndex((arg) => arg === "--profile" || arg.startsWith("--profile="));
  if (index < 0) return [];
  return args.slice(index, args[index] === "--profile" ? index + 2 : index + 1);
}

/** Reads `omp secrets list`: a storage line, then `<name>\t<updated at>` per secret. */
function parseOmpSecrets(stdout: string): ProviderSecretsResult {
  return {
    encrypted: /^storage: OS keychain$/m.test(stdout),
    secrets: stdout.split("\n").flatMap((line) => {
      const [name, updatedAt] = line.trim().split("\t");
      return name && updatedAt ? [{ name, updatedAt }] : [];
    }),
  };
}

/** omp's saved secrets through its own CLI, so T3 never stores a value or a second list of names. */
export const makeOmpSecrets = Effect.fn("OmpSecrets.make")(function* (options: {
  readonly commandPath: string;
  readonly commandArgs: ReadonlyArray<string>;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const run = Effect.fn("OmpSecrets.run")(
    function* (args: ReadonlyArray<string>, value?: Redacted.Redacted<string>) {
      const command = yield* resolveSpawnCommand(
        options.commandPath,
        [...profileArgs(options.commandArgs), "secrets", ...args],
        { env: options.environment },
      );
      const result = yield* spawnAndCollect(
        options.commandPath,
        ChildProcess.make(command.command, command.args, {
          cwd: options.cwd,
          env: options.environment,
          shell: command.shell,
          // stdin, never an argument: other processes can read arguments.
          stdin:
            value === undefined
              ? "ignore"
              : Stream.encodeText(Stream.succeed(Redacted.value(value))),
        }),
      );
      if (result.code === 0) return result.stdout;
      // omp prints its usage below the reason.
      const reason = /^error: (.{1,300})/im.exec(result.stderr)?.[1];
      return yield* new ProviderSecretsError({
        message: reason || `omp secrets exited with code ${result.code}.`,
      });
    },
    (effect) =>
      effect.pipe(
        Effect.timeout(TIMEOUT),
        Effect.catchTags({
          TimeoutError: () =>
            Effect.fail(new ProviderSecretsError({ message: "omp did not answer in time." })),
        }),
        Effect.mapError((error) =>
          error._tag === "ProviderSecretsError"
            ? error
            : new ProviderSecretsError({ message: "Could not run omp." }),
        ),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
  );
  const list = run(["list"]).pipe(Effect.map(parseOmpSecrets));
  const secrets: NonNullable<ProviderInstance["secrets"]> = {
    list,
    save: ({ name, value }) => run(["add", name, "--stdin"], value).pipe(Effect.andThen(list)),
    remove: (name) => run(["rm", name]).pipe(Effect.andThen(list)),
  };
  return secrets;
});
