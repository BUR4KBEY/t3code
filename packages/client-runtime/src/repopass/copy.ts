import { msg, type Msg } from "gt-i18n";

import type { ProjectQuestion, RepopassNotice } from "./controller.ts";
import { type RepopassAnswerChoice, type RepopassRequest, visibleText } from "./model.ts";

/** What the owner reads when something didn't work. repopass's own words are always English. */
export function repopassNoticeText(notice: RepopassNotice): string | Msg {
  switch (notice.kind) {
    case "unreachable":
      return msg`${{ name: "repopass" }} can't be reached. Everything else goes on as usual.`;
    case "unauthorized":
      return msg`${{ name: "repopass" }} doesn't accept this token. Make a new one on its settings page and connect again.`;
    case "no-storage":
      return msg("This system has no secure storage, so the token can't be kept here.");
    case "no-root":
      return msg`${{ name: "repopass" }} doesn't know about this message, because the environment didn't say which job it belongs to.`;
    case "answered":
      return msg("This question was already answered, its time is over, or it changed.");
    case "call-failed":
      return msg("GitHub refused the call that you approved.");
    case "refused":
      return notice.message === null
        ? msg`${{ name: "repopass" }} refused this.`
        : msg`${{ name: "repopass" }}: ${{ message: notice.message }}`;
    case "blocked":
      return notice.by === "stopped"
        ? msg`You stopped this job in ${{ name: "repopass" }}, so it can't use ${{ repo: notice.repo }} until you allow it there.`
        : msg`You said no to ${{ repo: notice.repo }} for this job, so it can't use it until you allow it in ${{ name: "repopass" }}.`;
  }
}

export const REPOPASS_THREAD_QUESTION = msg("Is this the repository of your thread?");

/** The question about a thread that has another repository than before. The app shows the new one. */
export function repopassThreadQuestionText(
  question: Pick<ProjectQuestion, "projectTitle" | "previous"> & {
    readonly thread: { readonly title: string };
  },
): string | Msg {
  const values = {
    thread: visibleText(question.thread.title),
    project: visibleText(question.projectTitle),
  };
  return question.previous === null
    ? msg`The environment now says that the thread “${{ thread: values.thread }}” belongs to the project ${{ project: values.project }}. Before, it had no repository on GitHub. With a yes, its agents can read and change this one without a question.`
    : msg`The environment now says that the thread “${{ thread: values.thread }}” belongs to the project ${{ project: values.project }}. Before, its repository was ${{ previous: visibleText(question.previous) }}. With a yes, its agents can read and change the new one without a question.`;
}

export function repopassAnswerLabel(
  choice: RepopassAnswerChoice,
  request: Pick<RepopassRequest, "kind" | "machine">,
): string | Msg {
  switch (choice) {
    case "deny":
      return msg({ context: "button, refuses an agent's question" })`Deny`;
    case "task":
      return msg("Always for this task");
    case "group":
      return msg("More time for all its repositories");
    case "always":
      return msg`Always on ${{ machine: visibleText(request.machine) }}`;
    case "once":
      return request.kind === "repo"
        ? msg("Once for this job")
        : request.kind === "extend"
          ? msg("Allow more time")
          : msg("Approve this call");
  }
}
