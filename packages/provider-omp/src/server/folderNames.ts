import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { Frame } from "./rpc.ts";

const STATUS_KEY = "t3-folder-names";
/** What omp writes in place of a value it hides. */
const HIDDEN_VALUE = /\$\$([A-Z0-9_]+(?::[A-Z])?)\$\$/g;

/**
 * Part of T3's extension. omp hides a value everywhere once an environment variable, password or
 * saved secret equals it, so a project whose dev password is its own name loses its folder name.
 * T3 already shows the thread's folder, so values that occur in that path are the only ones it may
 * see. Codes go without their `$$`, or T3 would restore them in the next report too.
 */
export const FOLDER_NAMES_SOURCE = `
let lastFolderNames = "{}";
function publishFolderNames(omp, ctx) {
  const names = {};
  try {
    const obfuscator = omp.AgentRegistry?.global().get(ctx.agent.id)?.session?.obfuscator;
    const hidden = obfuscator?.obfuscate(ctx.cwd) ?? "";
    for (const [code, key] of hidden.matchAll(${HIDDEN_VALUE})) {
      const value = obfuscator.deobfuscate(code);
      if (value !== code && ctx.cwd.includes(value)) names[key] = value;
    }
  } catch {}
  const text = JSON.stringify(names);
  if (text === lastFolderNames) return;
  lastFolderNames = text;
  ctx.ui.setStatus(${JSON.stringify(STATUS_KEY)}, text);
}
`;

const decodeNames = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);
const encodeText = Schema.encodeSync(Schema.fromJsonString(Schema.String));

/** Puts folder names back in omp's frames. Every other hidden value stays hidden. */
export function makeFolderNames() {
  /** Values as they are written inside a JSON string. */
  let names = new Map<string, string>();
  return {
    /** Takes in the extension's report. False for any other frame. */
    learn: (frame: Frame): boolean => {
      if (frame["statusKey"] !== STATUS_KEY) return false;
      const reported = Option.getOrElse(decodeNames(frame["statusText"]), () => ({}));
      names = new Map(
        Object.entries(reported).map(([key, value]) => [key, encodeText(value).slice(1, -1)]),
      );
      return true;
    },
    /** On the text of a frame, so that nothing in it can be missed and most frames cost one search. */
    restore: (json: string): string =>
      names.size === 0 || !json.includes("$$")
        ? json
        : json.replace(HIDDEN_VALUE, (code, key: string) => names.get(key) ?? code),
  };
}
