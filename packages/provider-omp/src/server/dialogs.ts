import type { ProviderSessionId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderRef,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import type {
  ProviderApprovalOption,
  ProviderRequestKind,
  ProviderUserInputAnswers,
} from "@t3tools/contracts/providerPolicy";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  type ProviderAdapterError,
  type ProviderAdapterEvent,
  ProviderAdapterProtocolError,
  type ProviderAdapterRuntimeRequestResponseInput,
  ProviderAdapterRuntimeRequestResponseError,
  type ProviderAdapterTurnInput,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { OmpActivity } from "./activity.ts";
import { parseOmpAskForm } from "./askForm.ts";
import { OMP_PROVIDER } from "./capabilities.ts";
import { APPROVE_PLAN, type OmpPlan, planProblem, REFINE_PLAN } from "./plan.ts";
import { field, num, type OmpConnection, OmpRpcError, str } from "./rpc.ts";

type Response = Record<string, unknown>;
type DialogItem =
  | Pick<
      Extract<OrchestrationV2TurnItem, { readonly type: "approval_request" }>,
      "type" | "requestKind" | "prompt" | "options" | "fullAccessOverride"
    >
  | Pick<
      Extract<OrchestrationV2TurnItem, { readonly type: "user_input_request" }>,
      "type" | "questions"
    >;

interface Dialog {
  readonly item: DialogItem;
  /** What omp gets for the user's answer; undefined when the answer is no answer. */
  readonly respond: (input: ProviderAdapterRuntimeRequestResponseInput) => Response | undefined;
}

interface PendingDialog {
  readonly nativeId: string;
  readonly expiresAt: number | null;
  readonly respond: Dialog["respond"];
  readonly request: OrchestrationV2RuntimeRequest;
  readonly node: OrchestrationV2ExecutionNode;
  readonly turnItem: OrchestrationV2TurnItem;
}

const CANCELLED = { cancelled: true };

const REQUEST_KINDS: Record<string, ProviderRequestKind> = {
  bash: "command",
  eval: "command",
  edit: "file-change",
  write: "file-change",
  ast_edit: "file-change",
  read: "file-read",
  grep: "file-read",
  glob: "file-read",
  ast_grep: "file-read",
};

const strings = (value: unknown) =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];

function questionDialog(
  question: Omit<OrchestrationV2UserInputQuestion, "id" | "header">,
  toValue: (answer: unknown) => Response | undefined = (answer) =>
    typeof answer === "string" ? { value: answer } : undefined,
): Dialog {
  return {
    item: {
      type: "user_input_request",
      questions: [{ id: "answer", header: "Question", ...question }],
    },
    respond: ({ answers }) => toValue(answers?.["answer"]),
  };
}

function approvalDialog(
  title: string,
  labels: ReadonlyArray<string>,
  runtimeMode: string,
): Dialog | undefined {
  const accept = labels.find((label) => ["Approve", "Approve Once", APPROVE_PLAN].includes(label));
  const decline = labels.find((label) => label === "Deny" || label === REFINE_PLAN);
  if (accept === undefined || decline === undefined) return undefined;
  const session = labels.find((label) => /^Approve .+ for this session$/.test(label));
  const options: ProviderApprovalOption[] = [
    { decision: "accept", label: accept },
    ...(session === undefined ? [] : [{ decision: "acceptForSession" as const, label: session }]),
    { decision: "decline", label: decline },
  ];
  const tool = /^Allow tool: (\S+)/.exec(title)?.[1];
  return {
    item: {
      type: "approval_request",
      requestKind: REQUEST_KINDS[tool ?? ""] ?? "permission",
      prompt: title,
      options,
      ...(runtimeMode === "full-access" && tool !== undefined
        ? {
            fullAccessOverride: title.includes("\nProvider safety checks:")
              ? ("provider_check" as const)
              : ("ask_rule" as const),
          }
        : {}),
    },
    respond: ({ decision }) => {
      if (decision === "decline") return { value: decline };
      if (decision === "acceptForSession") return { value: session ?? accept };
      // A broader grant than omp offers approves only this call.
      if (decision === "accept" || decision === "acceptAlways") return { value: accept };
      return undefined;
    },
  };
}

function selectDialog(event: Response, title: string, runtimeMode: string): Dialog | undefined {
  const labels = strings(field(event, "options"));
  if (field(event, "approval") === true) {
    const approval = approvalDialog(title, labels, runtimeMode);
    if (approval !== undefined) return approval;
  }
  if (labels.length === 0) return undefined;
  const details = field(event, "optionDetails");
  const checked = field(event, "checkedIndices");
  return questionDialog(
    {
      question: title,
      allowCustomAnswer: false,
      options: labels.map((value, index) => {
        const label = value.trim() || "Empty value";
        const detail = Array.isArray(details) ? str(details[index], "description")?.trim() : "";
        const mark = Array.isArray(checked) && checked.includes(index) ? "Checked" : "";
        return {
          label,
          value,
          description: [mark, detail].filter(Boolean).join(". ") || label,
        };
      }),
    },
    (answer) =>
      typeof answer === "string" && labels.includes(answer) ? { value: answer } : undefined,
  );
}

function confirmDialog(title: string, message: string): Dialog {
  return {
    item: {
      type: "approval_request",
      requestKind: "permission",
      prompt: [title, message].filter((text) => text.trim() !== "").join("\n\n"),
      options: [
        { decision: "accept", label: "Yes" },
        { decision: "decline", label: "No" },
      ],
    },
    respond: ({ decision }) =>
      decision === undefined || decision === "cancel"
        ? undefined
        : { confirmed: decision !== "decline" },
  };
}

function askDialog(event: Response): Dialog | undefined {
  const asked = field(event, "questions");
  if (!Array.isArray(asked) || asked.length === 0) return undefined;
  const parsed = asked.map((question, index) => {
    const options = field(question, "options");
    const recommended = num(question, "recommended");
    const multi = field(question, "multi") === true;
    const choices = Array.isArray(options) ? options : [];
    return {
      nativeId: str(question, "id") ?? "",
      multi,
      labels: choices.map((option) => str(option, "label") ?? ""),
      question: {
        id: `q${index + 1}`,
        header: str(question, "header")?.trim() || `Question ${index + 1}`,
        question: str(question, "question")?.trim() || `Question ${index + 1}`,
        multiSelect: multi,
        ...(multi ? { customAnswerWithSelections: true } : {}),
        options: choices.map((option, optionIndex) => {
          const value = str(option, "label") ?? "";
          const label = value.trim() || "Empty value";
          const preview = str(option, "preview");
          return {
            label,
            value,
            description: str(option, "description")?.trim() || label,
            ...(preview === undefined ? {} : { preview }),
            ...(recommended === optionIndex ? { recommended: true } : {}),
          };
        }),
      } satisfies OrchestrationV2UserInputQuestion,
    };
  });
  return {
    item: { type: "user_input_request", questions: parsed.map(({ question }) => question) },
    respond: ({ answers }) =>
      answers === undefined
        ? undefined
        : {
            answers: parsed.map(({ nativeId, multi, labels, question }) => {
              const answer = answers[question.id];
              const given = Array.isArray(answer) ? strings(answer) : strings([answer]);
              const selected = [...new Set(given.filter((value) => labels.includes(value)))];
              const typed = given.find((value) => !labels.includes(value) && value.trim() !== "");
              return {
                id: nativeId,
                // omp refuses a single choice that carries both.
                selectedOptions: multi ? selected : typed === undefined ? selected.slice(0, 1) : [],
                ...(typed === undefined ? {} : { customInput: typed }),
              };
            }),
          },
  };
}

function formDialog(html: string): Dialog | undefined {
  const form = parseOmpAskForm(html);
  if (form === undefined) return undefined;
  return {
    item: { type: "user_input_request", questions: form.questions },
    respond: ({ answers }: { readonly answers?: ProviderUserInputAnswers }) =>
      answers === undefined ? undefined : { data: form.data(answers) },
  };
}

function toDialog(event: Response, runtimeMode: string): Dialog | undefined {
  const title = str(event, "title")?.trim() || "Question";
  switch (str(event, "method")) {
    case "select":
      return selectDialog(event, title, runtimeMode);
    case "confirm":
      return confirmDialog(title, str(event, "message") ?? "");
    case "input": {
      const placeholder = str(event, "placeholder")?.trim();
      return questionDialog({
        question: title,
        options: [],
        required: false,
        ...(placeholder ? { placeholder } : {}),
      });
    }
    case "editor": {
      const prefill = str(event, "prefill");
      return questionDialog({
        question: title,
        options: [],
        required: false,
        ...(prefill ? { initialAnswer: prefill } : {}),
      });
    }
    case "ask":
      return askDialog(event);
    case "form":
      return formDialog(str(event, "html") ?? "");
    default:
      return undefined;
  }
}

const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor", "ask", "form"]);

/**
 * Shows omp's `extension_ui_request` dialogs, tool approvals included, as T3 requests.
 *
 * omp owns the timeout: it resolves an expired dialog to its default and sends `cancel`.
 * Every dialog T3 cannot show is cancelled at once, because an unanswered one blocks the agent.
 */
export const makeOmpDialogs = Effect.fn("makeOmpDialogs")(function* (options: {
  readonly connection: Pick<OmpConnection, "send">;
  readonly providerSessionId: ProviderSessionId;
  readonly emit: (event: ProviderAdapterEvent) => Effect.Effect<void>;
  readonly turn: () => ProviderAdapterTurnInput | null;
  /** The active turn's shared item counter (`makeOmpActivity`'s `ordinal`). */
  readonly ordinal: (nativeItemId: string) => number;
  readonly toolNode: OmpActivity["toolNode"];
  /** Asks for the plan an approval is about, which then goes to `plan`. False if nobody can tell. */
  readonly readPlan: (nativeId: string, file: string) => Effect.Effect<boolean, OmpRpcError>;
  readonly showPlan: (nativeId: string, markdown: string) => Effect.Effect<void>;
  readonly planApproved: Effect.Effect<void>;
}) {
  const { connection, emit } = options;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const pending = new Map<RuntimeRequestId, PendingDialog>();
  /** Plan approvals, by native id, whose plan is still being read. */
  const waiting = new Map<string, Response>();

  const reply = (nativeId: string, response: Response) =>
    connection.send({ type: "extension_ui_response", id: nativeId, ...response });

  /** The caller has already taken the dialog out of `pending`, so each one ends once. */
  const settle = Effect.fnUntraced(function* (
    dialog: PendingDialog,
    status: "resolved" | "expired" | "cancelled",
  ) {
    const now = yield* DateTime.now;
    const ended = {
      status: status === "resolved" ? ("completed" as const) : ("cancelled" as const),
      completedAt: now,
    };
    yield* emit({
      type: "runtime_request.updated",
      driver: OMP_PROVIDER,
      threadId: dialog.node.threadId,
      runtimeRequest: { ...dialog.request, status, resolvedAt: now },
    });
    yield* emit({
      type: "node.updated",
      driver: OMP_PROVIDER,
      node: { ...dialog.node, ...ended },
    });
    yield* emit({
      type: "turn_item.updated",
      driver: OMP_PROVIDER,
      turnItem: { ...dialog.turnItem, ...ended, updatedAt: now },
    });
  });

  const itemBase = (turn: ProviderAdapterTurnInput, nativeId: string, now: DateTime.Utc) => ({
    threadId: turn.threadId,
    runId: turn.runId,
    providerThreadId: turn.providerThread.id,
    providerTurnId: ids.derive.providerTurn({
      driver: OMP_PROVIDER,
      nativeTurnId: `${turn.providerThread.id}:attempt:${turn.attemptId}`,
    }),
    nativeItemRef: {
      driver: OMP_PROVIDER,
      nativeId,
      strength: "strong",
    } satisfies OrchestrationV2ProviderRef,
    parentItemId: null,
    ordinal: options.ordinal(`dialog:${nativeId}`),
    startedAt: now,
    updatedAt: now,
  });

  const notify = Effect.fnUntraced(function* (
    nativeId: string,
    message: string,
    level: "info" | "warning" | "error",
  ) {
    const turn = options.turn();
    if (turn === null || message.trim() === "") return;
    const now = yield* DateTime.now;
    yield* emit({
      type: "turn_item.updated",
      driver: OMP_PROVIDER,
      turnItem: {
        ...itemBase(turn, nativeId, now),
        id: ids.derive.turnItemFromProviderItem({
          driver: OMP_PROVIDER,
          nativeItemId: `dialog:${nativeId}`,
        }),
        nodeId: null,
        type: "system_notice",
        status: "completed",
        completedAt: now,
        title: null,
        message,
        level,
      },
    });
  });

  const plan = Effect.fn("OmpDialogs.plan")(function* ({ id, text = "", problem }: OmpPlan) {
    const event = waiting.get(id);
    if (event === undefined) return;
    waiting.delete(id);
    const why = problem && planProblem(problem, str(event, "planFilePath") ?? "");
    if (why === undefined) yield* options.showPlan(id, text);
    if (options.turn()?.runtimePolicy.interactionMode === "plan") {
      // An agent or a schedule asked for a plan. Whoever reads it answers with the next message.
      if (why !== undefined) yield* notify(id, why, "warning");
      return yield* reply(id, { value: REFINE_PLAN });
    }
    // omp's title goes on with the first lines of the plan, without hiding secrets in them.
    const question = str(event, "title")?.split("\n", 1)[0] ?? "";
    const title = why === undefined ? question : [why, question, text].filter(Boolean).join("\n\n");
    yield* open({ ...event, title }, id);
  });

  const open = Effect.fnUntraced(function* (event: Response, nativeId: string) {
    const turn = options.turn();
    // T3 stores answers in the thread, so a secret must not be typed into one.
    const secret = field(event, "secret") === true;
    const dialog =
      turn === null || secret ? undefined : toDialog(event, turn.runtimePolicy.runtimeMode);
    if (turn === null || dialog === undefined) {
      yield* reply(nativeId, CANCELLED);
      if (secret) {
        yield* notify(
          nativeId,
          `omp asked for a secret (${str(event, "title")?.trim() || "no title"}). T3 Code would save the answer in this thread, so the request was cancelled. Enter it in omp's terminal UI instead.`,
          "warning",
        );
      }
      return;
    }
    const now = yield* DateTime.now;
    const base = itemBase(turn, nativeId, now);
    const requestId = yield* ids.allocate
      .runtimeRequest({
        driver: OMP_PROVIDER,
        providerTurnId: base.providerTurnId,
        nativeRequestId: nativeId,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new OmpRpcError({
              operation: "extension_ui_request",
              detail: "Could not allocate a request id.",
              cause,
            }),
        ),
      );
    const nodeId = ids.derive.approvalNode({ requestId });
    const timeout = num(event, "timeout");
    const request: OrchestrationV2RuntimeRequest = {
      id: requestId,
      nodeId,
      providerTurnId: base.providerTurnId,
      nativeRequestRef: base.nativeItemRef,
      kind: dialog.item.type === "approval_request" ? dialog.item.requestKind : "user_input",
      status: "pending",
      responseCapability: { type: "live", providerSessionId: options.providerSessionId },
      createdAt: now,
      resolvedAt: null,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId: turn.threadId,
      runId: turn.runId,
      // A call made inside another one has no row of its own.
      parentNodeId:
        options.toolNode(str(event, "toolCallId")) ??
        options.toolNode(str(event, "parentToolCallId")) ??
        turn.rootNodeId,
      rootNodeId: turn.rootNodeId,
      kind: dialog.item.type,
      status: "waiting",
      countsForRun: false,
      providerThreadId: base.providerThreadId,
      providerTurnId: base.providerTurnId,
      nativeItemRef: base.nativeItemRef,
      runtimeRequestId: requestId,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    };
    const turnItem: OrchestrationV2TurnItem = {
      ...base,
      id: ids.derive.approvalTurnItem({ requestId }),
      nodeId,
      status: "waiting",
      title: null,
      completedAt: null,
      requestId,
      ...dialog.item,
    };
    pending.set(requestId, {
      nativeId,
      expiresAt:
        timeout === undefined || timeout <= 0 ? null : DateTime.toEpochMillis(now) + timeout,
      respond: dialog.respond,
      request,
      node,
      turnItem,
    });
    yield* emit({
      type: "runtime_request.updated",
      driver: OMP_PROVIDER,
      threadId: turn.threadId,
      runtimeRequest: request,
    });
    yield* emit({ type: "node.updated", driver: OMP_PROVIDER, node });
    yield* emit({ type: "turn_item.updated", driver: OMP_PROVIDER, turnItem });
  });

  const handle = Effect.fn("OmpDialogs.handle")(function* (event: Record<string, unknown>) {
    if (event["type"] !== "extension_ui_request") return;
    const method = str(event, "method") ?? "";
    const nativeId = str(event, "id");
    if (nativeId === undefined) return;
    if (method === "cancel") {
      const target = str(event, "targetId");
      if (target !== undefined && waiting.delete(target)) return;
      const found = [...pending].find(([, dialog]) => dialog.nativeId === target);
      if (found === undefined) return;
      const [requestId, dialog] = found;
      pending.delete(requestId);
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      yield* settle(
        dialog,
        dialog.expiresAt !== null && now >= dialog.expiresAt ? "expired" : "cancelled",
      );
      return;
    }
    if (method === "notify") {
      const level = str(event, "notifyType");
      yield* notify(
        nativeId,
        str(event, "message") ?? "",
        level === "warning" || level === "error" ? level : "info",
      );
      return;
    }
    const planFile = str(event, "planFilePath");
    if (planFile !== undefined && options.turn() !== null) {
      waiting.set(nativeId, event);
      if (!(yield* options.readPlan(nativeId, planFile)))
        yield* plan({ id: nativeId, problem: "unreadable" });
      return;
    }
    if (DIALOG_METHODS.has(method)) yield* open(event, nativeId);
  });

  const respond = Effect.fn("OmpDialogs.respond")(
    function* (input: ProviderAdapterRuntimeRequestResponseInput) {
      const dialog = pending.get(input.requestId);
      if (dialog === undefined) {
        return yield* new ProviderAdapterProtocolError({
          driver: OMP_PROVIDER,
          detail: `omp is no longer waiting on request ${input.requestId}`,
        });
      }
      pending.delete(input.requestId);
      // T3 has already recorded the answer, so one omp cannot use must end the dialog, not leave it open.
      const response = dialog.respond(input);
      yield* reply(dialog.nativeId, response ?? CANCELLED).pipe(
        Effect.tapError(() => settle(dialog, "cancelled")),
      );
      yield* settle(dialog, response === undefined ? "cancelled" : "resolved");
      if (response?.["value"] === APPROVE_PLAN) yield* options.planApproved;
    },
    (effect, input): Effect.Effect<void, ProviderAdapterError> =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterRuntimeRequestResponseError({
              driver: OMP_PROVIDER,
              requestId: input.requestId,
              cause,
            }),
        ),
      ),
  );

  const cancel = Effect.suspend(() => {
    const open = [...pending.values()];
    const unread = [...waiting.keys()];
    pending.clear();
    waiting.clear();
    return Effect.forEach(unread, (nativeId) => reply(nativeId, CANCELLED).pipe(Effect.ignore), {
      discard: true,
    }).pipe(
      Effect.andThen(
        Effect.forEach(
          open,
          (dialog) =>
            reply(dialog.nativeId, CANCELLED).pipe(
              Effect.ignore,
              Effect.andThen(settle(dialog, "cancelled")),
            ),
          { discard: true },
        ),
      ),
    );
  });

  return { handle, plan, respond, cancel };
});
