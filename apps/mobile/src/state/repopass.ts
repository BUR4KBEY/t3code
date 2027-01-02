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
import { fetch } from "expo/fetch";
import { File, Paths } from "expo-file-system";
import * as SecureStore from "expo-secure-store";
import { getMessages, msg } from "gt-react-native";
import { AppState, Platform, ToastAndroid } from "react-native";

import * as Dialog from "../components/ui/Dialog";
import { connectionAtomRuntime } from "../connection/runtime";
import { writeFileAtomically } from "../lib/atomic-file";
import { appAtomRegistry } from "./atom-registry";
import { environmentProjects } from "./projects";

const deviceOnly = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const file = (key: string) => new File(Paths.document, `${key}.json`);
const rootThreadCommand = createRepopassRootThreadCommand(connectionAtomRuntime);

export const repopass = createRepopassController({
  platform: makeDirectRepopass({
    secrets: {
      get: (key) => SecureStore.getItemAsync(key, deviceOnly),
      set: (key, value) => SecureStore.setItemAsync(key, value, deviceOnly),
      remove: (key) => SecureStore.deleteItemAsync(key, deviceOnly),
    },
    files: {
      get: async (key) => (file(key).exists ? file(key).text() : null),
      set: (key, value) => writeFileAtomically(file(key), value),
      remove: async (key) => {
        if (file(key).exists) file(key).delete();
      },
    },
    // React Native's own fetch can't read the event stream.
    fetch: (url, init) => fetch(url, init),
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
  notify: (notice) =>
    void getMessages().then((m) => {
      const text = m(repopassNoticeText(notice));
      // A toast cuts a text after two lines, and these say what to do.
      const long = notice.kind === "blocked" || notice.kind === "refused";
      if (Platform.OS === "android" && !long) ToastAndroid.show(text, ToastAndroid.LONG);
      else Dialog.alert("repopass", text);
    }),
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

let asked: ProjectQuestion | null = null;

/** Asks before repopass hears about a new, changed or moved repository. */
async function askAboutProject(): Promise<void> {
  const question = appAtomRegistry.get(repopass.stateAtom).projectQuestions[0];
  if (question === undefined || asked !== null) return;
  asked = question;
  const m = await getMessages();
  const { thread } = question;
  const project = visibleText(question.projectTitle);
  const answer = (allowed: boolean) => {
    asked = null;
    // The name on the screen, not the one that the server has by now.
    void repopass.answerProject(question, allowed).then(askAboutProject);
  };
  Dialog.alert(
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
      {
        text: m(thread ? msg("No") : msg("No, ask me for each job")),
        onPress: () => answer(false),
      },
      { text: m(msg("Yes, this is it")), onPress: () => answer(true) },
    ],
    {
      cancelable: false,
      // Another dialog took its place, which is no answer. It comes back with the next change.
      onDismiss: () => {
        asked = null;
      },
    },
  );
}

/** Connects while the app is open. ntfy tells the owner about questions while it is closed. */
export function installRepopass(): () => void {
  void repopass.start();
  const stopAsking = appAtomRegistry.subscribe(repopass.stateAtom, () => void askAboutProject());
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "background") repopass.setActive(false);
    if (state !== "active") return;
    repopass.setActive(true);
    void askAboutProject();
  });
  return () => {
    stopAsking();
    subscription.remove();
    repopass.setActive(false);
  };
}
