import * as Schema from "effect/Schema";

import { ThreadId } from "./baseSchemas.ts";

/** Methods of this fork for repopass. None of them carries a token or an answer of the owner. */
export const REPOPASS_WS_METHODS = {
  rootThread: "repopass.rootThread",
  subscribeWaiting: "repopass.subscribeWaiting",
} as const;

export const RepopassRootThreadInput = Schema.Struct({ threadId: ThreadId });

/** The job of a thread, by the name that its agents give to repopass. */
export const RepopassRootThread = Schema.Struct({ job: Schema.String, title: Schema.String });

export class RepopassRootThreadError extends Schema.TaggedError<RepopassRootThreadError>()(
  "RepopassRootThreadError",
  { threadId: ThreadId, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return "Could not find the thread that this job began with.";
  }
}

/** A question that an agent here asked. The web version links to it and can't answer it. */
export const RepopassWaitingQuestion = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  repo: Schema.String,
  holder: Schema.String,
  group: Schema.String,
  url: Schema.String,
});
export type RepopassWaitingQuestion = typeof RepopassWaitingQuestion.Type;

export const RepopassWaitingQuestions = Schema.Array(RepopassWaitingQuestion);
