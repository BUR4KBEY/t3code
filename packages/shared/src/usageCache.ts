import * as NodeBuffer from "node:buffer";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { writeFileStringAtomically } from "./atomicWrite.ts";

class UsageCacheCodecError extends Schema.TaggedError<UsageCacheCodecError>()(
  "UsageCacheCodecError",
  { cause: Schema.Defect() },
) {}

const compress = NodeUtil.promisify(NodeZlib.zstdCompress);
const decompress = NodeUtil.promisify(NodeZlib.zstdDecompress);
const options = { params: { [NodeZlib.constants.ZSTD_c_compressionLevel]: 5 } };

export const readUsageCache = Effect.fn("readUsageCache")(function* (
  filePath: string,
  legacyPath?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const read = fs.readFile(filePath).pipe(
    Effect.flatMap((bytes) =>
      Effect.tryPromise({
        try: async () => {
          const json = await decompress(bytes, {
            maxOutputLength: NodeBuffer.constants.MAX_STRING_LENGTH,
          });
          return json.toString("utf8");
        },
        catch: (cause) => new UsageCacheCodecError({ cause }),
      }),
    ),
  );
  if (legacyPath === undefined) return yield* read;
  return yield* read.pipe(
    Effect.catchReason("PlatformError", "NotFound", () => fs.readFileString(legacyPath)),
  );
});

export const writeUsageCache = Effect.fn("writeUsageCache")(function* (
  filePath: string,
  contents: string | Iterable<string>,
  legacyPath?: string,
) {
  // Concatenated Zstandard frames let the atomic writer keep batching large transcript trees.
  yield* writeFileStringAtomically({
    filePath,
    contents,
    encodeChunk: (text) =>
      Effect.tryPromise({
        try: () => compress(text, options),
        catch: (cause) => new UsageCacheCodecError({ cause }),
      }),
  });
  if (legacyPath !== undefined) {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.remove(legacyPath).pipe(Effect.ignore);
  }
});
