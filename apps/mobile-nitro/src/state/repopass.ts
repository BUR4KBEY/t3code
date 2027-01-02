import { createRepopassRootThreadCommand } from "@t3tools/client-runtime/repopass/atoms";
import {
  createRepopassController,
  type ProjectQuestion,
} from "@t3tools/client-runtime/repopass/controller";
import {
  REPOPASS_THREAD_QUESTION,
  repopassNoticeText,
  repopassThreadQuestionText,
} from "@t3tools/client-runtime/repopass/copy";
import { makeDirectRepopass } from "@t3tools/client-runtime/repopass/direct";
import { visibleText } from "@t3tools/client-runtime/repopass/model";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { m } from "../i18n/messages.ts";
import { onAppStateChange } from "../platform/deviceSignals.ts";
import { platformFetch } from "../platform/globals.ts";
import { t3Platform } from "../platform/native.ts";
import { alert, showAlert } from "../ui/uikit.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentProjects, environmentThreadShells } from "./threads.ts";

const rootThreadCommand = createRepopassRootThreadCommand(connectionAtomRuntime);

export const repopass = createRepopassController({
  platform: makeDirectRepopass({
    secrets: {
      get: async (key) => t3Platform().getSecureItem(key) ?? null,
      set: async (key, value) => t3Platform().setSecureItem(key, value),
      remove: async (key) => t3Platform().removeSecureItem(key),
    },
    files: {
      get: async (key) => (await t3Platform().readCacheFile(`${key}.json`)) ?? null,
      set: (key, value) => t3Platform().writeCacheFile(`${key}.json`, value),
      remove: (key) => t3Platform().removeCacheFiles(`${key}.json`),
    },
    // This fetch follows redirects, without the token. Another server's answer is still no answer.
    fetch: async (url, init) => {
      const response = await platformFetch(url, init);
      if (response.redirected) throw new Error("repopass redirected a call.");
      return response;
    },
  }),
  registry: appAtomRegistry,
  rootThread: async ({ environmentId, threadId }) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      rootThreadCommand,
      {
        environmentId: EnvironmentId.make(environmentId),
        input: { threadId: ThreadId.make(threadId) },
      },
      { reportFailure: false },
    );
    return result._tag === "Success" ? result.value : null;
  },
  notify: (notice) => alert("repopass", m(repopassNoticeText(notice))),
});

/**
 * The owner pressed send. Only the code of his own send buttons calls this: not an MCP app that
 * sends a message, and nothing that reacts to a server.
 */
export function ownerWrote(wrote: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly isNew: boolean;
}): void {
  const { environmentId, projectId, ...rest } = wrote;
  const project = appAtomRegistry.get(
    environmentProjects.projectAtom({ environmentId, projectId }),
  );
  if (project !== null) repopass.ownerWrote({ ...rest, environmentId, project });
}

/** `ownerWrote` for a thread that exists. */
export function ownerWroteIn(ref: ScopedThreadRef): void {
  const thread = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
  if (thread === null) return;
  ownerWrote({ ...ref, projectId: thread.projectId, title: thread.title, isNew: false });
}

let asked: ProjectQuestion | null = null;

/** Asks before repopass hears about a new, changed or moved repository. */
async function askAboutProject(): Promise<void> {
  const question = appAtomRegistry.get(repopass.stateAtom).projectQuestions[0];
  if (question === undefined || asked !== null) return;
  asked = question;
  const { thread } = question;
  const project = visibleText(question.projectTitle);
  const index = await showAlert(
    m(thread ? REPOPASS_THREAD_QUESTION : msg("Is this the repository of your project?")),
    `${question.repo}\n\n${
      thread
        ? m(repopassThreadQuestionText({ ...question, thread }))
        : question.previous === null
          ? m(
              msg`${{ project }} is new on this device. With a yes, agents in the threads that you write in can read and change its repository without a question.`,
            )
          : m(
              msg`The environment now names another repository for ${{ project }}. Before, it was ${{ previous: visibleText(question.previous) }}. With a yes, agents in the threads that you write in can read and change the new one without a question.`,
            )
    }`,
    [
      { title: m(thread ? msg("No") : msg("No, ask me for each job")), style: "cancel" },
      { title: m(msg("Yes, this is it")) },
    ],
  );
  asked = null;
  // The name on the screen, not the one that the server has by now.
  await repopass.answerProject(question, index === 1);
  void askAboutProject();
}

/** Connects while the app is open. ntfy tells the owner about questions while it is closed. */
export function installRepopass(): () => void {
  void repopass.start();
  const stopAsking = appAtomRegistry.subscribe(repopass.stateAtom, () => void askAboutProject());
  const stopAppState = onAppStateChange((state) => {
    if (state === "background") repopass.setActive(false);
    if (state === "active") repopass.setActive(true);
  });
  return () => {
    stopAsking();
    stopAppState();
    repopass.setActive(false);
  };
}
