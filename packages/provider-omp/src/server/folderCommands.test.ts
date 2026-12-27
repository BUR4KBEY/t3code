import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";

import { makeOmpFolderCommands } from "./folderCommands.ts";
import { type OmpCommands, parseOmpCommands } from "./status.ts";

const commands = (...names: ReadonlyArray<string>) =>
  parseOmpCommands({ commands: names.map((name) => ({ name })) });
const namesOf = ({ slashCommands, skills }: OmpCommands) => [
  ...slashCommands.map(({ name }) => name),
  ...skills.map(({ name }) => `$${name}`),
];

it.effect("adds what sessions reported to a folder's list, also after a restart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = `${yield* fs.makeTempDirectoryScoped()}/commands.json`;
    const found = commands("model");
    const before = yield* makeOmpFolderCommands(file);
    yield* before.report("/a", commands("model", "deploy", "skill:mine", "skill:only-a"));
    yield* before.report("/b", commands("model", "skill:mine"));
    yield* before.report("/b", commands("model", "skill:mine"));
    assert.deepEqual(yield* before.changes.pipe(Stream.take(2), Stream.runCollect), ["/a", "/b"]);

    const { complete } = yield* makeOmpFolderCommands(file);
    assert.deepEqual(namesOf(complete("/a", found)), ["model", "deploy", "$mine", "$only-a"]);
    assert.deepEqual(namesOf(complete("/b", found)), ["model", "$mine"]);
    // Never opened: only what is there in every folder.
    assert.deepEqual(namesOf(complete("/new", found)), ["model", "$mine"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
