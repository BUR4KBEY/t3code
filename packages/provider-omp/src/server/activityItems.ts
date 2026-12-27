import type { ProviderAdapterTurnInput } from "@t3tools/provider-core/server/ProviderAdapter";
import type {
  OrchestrationV2PlanStep,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { mcpToolPresentation } from "@t3tools/provider-core/server/mcpToolPresentation";
import { viewedImagePreviewPath } from "@t3tools/shared/mediaPreview";
import { commandDescription } from "@t3tools/shared/toolActivity";

import { field, num, str } from "./rpc.ts";

export type OmpItemStatus = "running" | "completed" | "failed" | "cancelled" | "interrupted";

export type OmpItemBase = Pick<
  Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>,
  | "id"
  | "threadId"
  | "runId"
  | "nodeId"
  | "providerThreadId"
  | "providerTurnId"
  | "nativeItemRef"
  | "parentItemId"
  | "ordinal"
  | "status"
  | "title"
  | "startedAt"
  | "completedAt"
  | "updatedAt"
>;

export interface OmpToolCall {
  readonly name: string;
  readonly args: unknown;
  readonly intent: string | undefined;
  /** Output streamed so far, shown when the call ends without a result. */
  readonly live: string;
}

const URL_PATH = /^[a-z][a-z\d+.-]*:\/\//iu;

export const contentText = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .map((block) => (str(block, "type") === "text" ? (str(block, "text") ?? "") : ""))
          .join("")
      : "";

/** Tools whose output streams, and which OMP can move to a background job. */
export const isOmpProcessTool = (name: string) => name === "bash" || name === "eval";

const nonBlank = (text: string | undefined) => (text?.trim() ? text : undefined);

const fileOperation = (file: unknown): "create" | "delete" | "edit" | "move" => {
  if (nonBlank(str(file, "sourcePath")) ?? nonBlank(str(file, "move"))) return "move";
  const op = str(file, "op");
  return op === "create" || op === "delete" ? op : "edit";
};

function fileChange(
  base: OmpItemBase,
  call: OmpToolCall,
  result: unknown,
  text: string,
): OrchestrationV2TurnItem | undefined {
  const details = field(result, "details");
  const path = nonBlank(str(call.args, "path"));
  if (call.name === "write") {
    // `write` also sends messages and stdin through agent:// and proc:// paths.
    if (path === undefined || URL_PATH.test(path) || field(details, "touchesNoFiles") === true) {
      return undefined;
    }
    const content = str(call.args, "content");
    return {
      ...base,
      title: call.name,
      type: "file_change",
      fileName: path,
      ...(base.status === "failed" && text.trim()
        ? { diffStr: text }
        : content === undefined
          ? {}
          : { newStr: content }),
    };
  }
  const perFile = field(details, "perFileResults");
  const files = Array.isArray(perFile) && perFile.length > 0 ? perFile : [details];
  const changes = files.flatMap((file) => {
    const changed = nonBlank(str(file, "path"));
    if (changed === undefined) return [];
    const target = nonBlank(str(file, "move")) ?? changed;
    const oldPath = nonBlank(str(file, "sourcePath")) ?? (target === changed ? undefined : changed);
    return [
      {
        operation: fileOperation(file),
        path: target,
        ...(oldPath === undefined ? {} : { oldPath }),
      },
    ];
  });
  const only = files.length === 1 ? files[0] : undefined;
  const operation = changes.length === 1 ? changes[0]?.operation : undefined;
  const newStr = str(only, "newText") ?? (operation === "delete" ? "" : undefined);
  const oldStr = str(only, "oldText") ?? (operation === "create" ? "" : undefined);
  const diff = nonBlank(str(details, "diff"));
  return {
    ...base,
    title: call.name,
    type: "file_change",
    fileName: changes[0]?.path ?? path ?? "file",
    ...(operation === undefined ? {} : { operation }),
    ...(changes.length === 0 ? {} : { changes }),
    // Clients build a proper patch from both texts; OMP drops them from large edits.
    ...(oldStr !== undefined && newStr !== undefined
      ? { oldStr, newStr }
      : diff !== undefined
        ? { diffStr: diff }
        : base.status === "failed" && text.trim()
          ? { diffStr: text }
          : {}),
  };
}

export function ompToolItem(
  base: OmpItemBase,
  call: OmpToolCall,
  result: unknown,
): OrchestrationV2TurnItem {
  const { args, name } = call;
  const content = field(result, "content");
  const details = field(result, "details");
  const text = contentText(content);
  if (isOmpProcessTool(name)) {
    const exitCode = num(details, "exitCode");
    const output = text || call.live;
    return {
      ...base,
      title: name === "eval" ? (nonBlank(str(args, "title")) ?? name) : name,
      type: "command_execution",
      input: str(args, name === "eval" ? "code" : "command") ?? "",
      ...(call.intent?.trim() ? { description: call.intent } : commandDescription(args)),
      ...(output ? { output } : {}),
      ...(field(field(details, "meta"), "truncation") === undefined
        ? {}
        : { savedOutputPath: null }),
      ...(exitCode === undefined ? {} : { exitCode: Math.trunc(exitCode) }),
    };
  }
  if (name === "web_search") {
    const query = nonBlank(str(args, "query"));
    const response = field(details, "response");
    const sources = field(response, "sources");
    // Some search providers answer in words; a failed search says why in its text.
    const answer = nonBlank(str(response, "answer"));
    const found = (Array.isArray(sources) ? sources : []).map((source) => {
      const title = nonBlank(str(source, "title"));
      const url = nonBlank(str(source, "url"));
      const snippet = nonBlank(str(source, "snippet"));
      return {
        ...(title === undefined ? {} : { title }),
        ...(url === undefined ? {} : { url: url.trim() }),
        ...(snippet === undefined ? {} : { snippet }),
      };
    });
    const summary = answer ?? (found.length === 0 ? nonBlank(text) : undefined);
    const results = summary === undefined ? found : [{ snippet: summary }, ...found];
    return {
      ...base,
      type: "web_search",
      ...(query === undefined ? {} : { patterns: [query] }),
      ...(results.length === 0 ? {} : { results }),
    };
  }
  const change =
    name === "edit" || name === "write" ? fileChange(base, call, result, text) : undefined;
  if (change !== undefined) return change;
  const textOnly =
    !Array.isArray(content) || content.every((block) => str(block, "type") === "text");
  const viewedImagePath = name === "read" ? viewedImagePreviewPath(str(args, "path")) : undefined;
  return {
    ...base,
    title: name,
    type: "dynamic_tool",
    ...mcpToolPresentation({ toolName: name }),
    toolName: name,
    input: args ?? {},
    ...(textOnly ? (text ? { output: text } : {}) : { output: { content } }),
    ...(viewedImagePath === undefined ? {} : { viewedImagePath }),
  };
}

/** OMP phases as one flat list. Dropped tasks leave it, since T3 has no abandoned state. */
export const ompTodoSteps = (phases: ReadonlyArray<unknown>): Array<OrchestrationV2PlanStep> =>
  phases.flatMap((phase) => {
    const tasks = field(phase, "tasks");
    return (Array.isArray(tasks) ? tasks : []).flatMap((task) => {
      const text = str(task, "content")?.trim();
      const status = str(task, "status");
      return !text || status === "abandoned"
        ? []
        : [
            {
              // OMP itself identifies a task by its phase and text.
              id: `${str(phase, "name") ?? ""}/${text}`.trim(),
              text,
              status:
                status === "completed"
                  ? ("completed" as const)
                  : status === "in_progress"
                    ? ("running" as const)
                    : ("pending" as const),
            },
          ];
    });
  });

/** One agent's output destination: the run itself, or a subagent's child thread. */
export interface OmpLaneIdentity extends Pick<
  OmpItemBase,
  "threadId" | "runId" | "providerThreadId" | "providerTurnId"
> {
  readonly rootNodeId: ProviderAdapterTurnInput["rootNodeId"];
}
