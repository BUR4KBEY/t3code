import { ServerProviderSkill, ServerProviderSlashCommand } from "@t3tools/contracts/server";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type { OmpCommands } from "./status.ts";

const MAX_FOLDERS = 20;

const Stored = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      cwd: Schema.String,
      slashCommands: Schema.Array(ServerProviderSlashCommand),
      skills: Schema.Array(ServerProviderSkill),
    }),
  ),
);
const decodeStored = Schema.decodeEffect(Stored);
const encodeStored = Schema.encodeSync(Stored);

/** `found`, and what every one of `lists` has besides. */
const withShared = <A extends { readonly name: string }>(
  found: ReadonlyArray<A>,
  [first = [], ...others]: ReadonlyArray<ReadonlyArray<A>>,
): ReadonlyArray<A> => {
  const has = (list: ReadonlyArray<A>, name: string) => list.some((entry) => entry.name === name);
  return [
    ...found,
    ...first.filter(({ name }) => !has(found, name) && others.every((list) => has(list, name))),
  ];
};

/**
 * What omp sessions reported in each folder, kept in `file` across restarts. T3's own check starts
 * omp without the user's extensions, so it misses every skill and command those bring.
 */
export const makeOmpFolderCommands = Effect.fn("OmpFolderCommands.make")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stored = yield* fs.readFileString(file).pipe(
    Effect.flatMap(decodeStored),
    Effect.orElseSucceed(() => []),
  );
  const folders = new Map(stored.map(({ cwd, ...commands }) => [cwd, commands as OmpCommands]));
  const lock = yield* Semaphore.make(1);
  const changed = yield* Effect.acquireRelease(Queue.unbounded<string, Cause.Done>(), (queue) =>
    Queue.end(queue),
  );

  const report = Effect.fn("OmpFolderCommands.report")(function* (
    cwd: string,
    commands: OmpCommands,
  ) {
    if (Equal.equals(folders.get(cwd), commands)) return;
    folders.delete(cwd);
    folders.set(cwd, commands);
    for (const oldest of [...folders.keys()].slice(0, -MAX_FOLDERS)) folders.delete(oldest);
    yield* Queue.offer(changed, cwd);
    yield* writeFileStringAtomically({
      filePath: file,
      contents: encodeStored([...folders].map(([cwd, commands]) => ({ cwd, ...commands }))),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.ignore({ log: true }),
    );
  }, lock.withPermit);

  /** Adds what the check could not find. A folder without a session yet gets what every folder had. */
  const complete = (cwd: string, found: OmpCommands): OmpCommands => {
    const own = folders.get(cwd);
    const lists = own ? [own] : [...folders.values()];
    return {
      slashCommands: withShared(
        found.slashCommands,
        lists.map((list) => list.slashCommands),
      ),
      skills: withShared(
        found.skills,
        lists.map((list) => list.skills),
      ),
    };
  };

  return { report, complete, changes: Stream.fromQueue(changed) };
});
