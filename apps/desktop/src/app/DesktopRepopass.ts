import {
  makeDirectRepopass,
  type RepopassPlatform,
  type RepopassStorage,
} from "@t3tools/client-runtime/repopass/direct";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Electron from "electron";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopCustomFrontend from "./DesktopCustomFrontend.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

class DesktopRepopassStorageError extends Schema.TaggedError<DesktopRepopassStorageError>()(
  "DesktopRepopassStorageError",
  {},
) {
  override get message(): string {
    return "This system has no secure storage for the repopass token.";
  }
}

const Stored = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const decodeStored = Schema.decodeEffect(Stored);
const encodeStored = Schema.encodeEffect(Stored);

/**
 * repopass for the app's own window. The token stays in this process: the window only gets the
 * answers. A custom frontend comes from a development server or a folder that an agent can change,
 * so it gets nothing, and neither does the window after one until the app starts again.
 */
export class DesktopRepopass extends Context.Service<
  DesktopRepopass,
  { readonly platform: () => RepopassPlatform | null }
>()("@t3tools/desktop/app/DesktopRepopass") {}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const customFrontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
  const lock = yield* Semaphore.make(1);
  const file = environment.path.join(environment.stateDir, "repopass.json");
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());

  // What can't be read counts as absent: the owner connects again and nothing is at risk.
  const read = Effect.gen(function* () {
    const bytes = yield* Effect.fromResult(Base64.decode(yield* fileSystem.readFileString(file)));
    return yield* decodeStored(yield* safeStorage.decryptString(bytes));
  }).pipe(Effect.orElseSucceed((): Readonly<Record<string, string>> => ({})));

  const write = Effect.fn("DesktopRepopass.write")(function* (
    values: Readonly<Record<string, string>>,
  ) {
    // Linux without a keyring would only hide the token behind a key that everyone knows.
    const backend = Option.getOrNull(yield* safeStorage.selectedStorageBackend);
    if (!(yield* safeStorage.isEncryptionAvailable) || backend === "basic_text") {
      return yield* new DesktopRepopassStorageError();
    }
    const encrypted = yield* safeStorage.encryptString(yield* encodeStored(values));
    yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
    yield* fileSystem.writeFileString(`${file}.tmp`, Base64.encode(encrypted), { mode: 0o600 });
    yield* fileSystem.rename(`${file}.tmp`, file);
  });

  const secrets: RepopassStorage = {
    get: (key) => runPromise(read.pipe(Effect.map((values) => values[key] ?? null))),
    set: (key, value) =>
      runPromise(
        lock.withPermits(1)(
          read.pipe(Effect.flatMap((values) => write({ ...values, [key]: value }))),
        ),
      ),
    remove: (key) =>
      runPromise(
        lock.withPermits(1)(
          Effect.gen(function* () {
            const { [key]: removed, ...rest } = yield* read;
            if (removed === undefined) return;
            if (Object.keys(rest).length > 0) return yield* write(rest);
            yield* fileSystem.remove(file, { force: true });
          }),
        ),
      ),
  };

  const direct = makeDirectRepopass({
    secrets,
    // Agents may run on this computer. In the encrypted file they can't change what it remembers.
    files: secrets,
    // Chromium's network stack, which trusts the certificates that the system trusts.
    fetch: (url, init) => Electron.net.fetch(url, init),
  });

  let hadCustomFrontend = false;
  const noteCustomFrontend = () => {
    hadCustomFrontend = true;
  };
  yield* customFrontend.onChange(noteCustomFrontend);

  return DesktopRepopass.of({
    platform: () => {
      if (customFrontend.current() !== undefined) noteCustomFrontend();
      return hadCustomFrontend ? null : direct;
    },
  });
});

export const layer = Layer.effect(DesktopRepopass, make);
