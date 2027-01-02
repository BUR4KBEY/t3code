import {
  createRepopassRootThreadCommand,
  createRepopassWaitingAtoms,
} from "@t3tools/client-runtime/repopass/atoms";
import { createRepopassController } from "@t3tools/client-runtime/repopass/controller";
import { repopassNoticeText } from "@t3tools/client-runtime/repopass/copy";
import type { RepopassPlatform } from "@t3tools/client-runtime/repopass/direct";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DesktopBridge } from "@t3tools/contracts/ipc";
import { getMessages } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProject, readThreadShell } from "./entities";

/** The main process holds the token and talks to repopass. This window gets its answers. */
function desktopPlatform(bridge: NonNullable<DesktopBridge["repopass"]>): RepopassPlatform {
  const answer = async (
    call: Promise<{ readonly status: number; readonly text: string | null }>,
  ) => {
    const { status, text } = await call;
    return { status, text: text ?? "" };
  };
  return {
    address: async () => (await bridge.invoke({ op: "address" })).text,
    connect: (address, token) => answer(bridge.invoke({ op: "connect", address, token })),
    disconnect: async () => void (await bridge.invoke({ op: "disconnect" })),
    readRecord: async () => (await bridge.invoke({ op: "read-record" })).text,
    writeRecord: async (record) => void (await bridge.invoke({ op: "write-record", record })),
    readThreads: async () => (await bridge.invoke({ op: "read-threads" })).text,
    writeThreads: async (threads) => void (await bridge.invoke({ op: "write-threads", threads })),
    call: (call) => answer(bridge.invoke({ op: "call", ...call })),
    events: (onText) => {
      const unsubscribe = bridge.onEvents(onText);
      return {
        ended: bridge.invoke({ op: "events" }).then(({ status }) => {
          unsubscribe();
          return status;
        }),
        stop: () => void bridge.invoke({ op: "stop-events" }),
      };
    },
  };
}

// A page from a T3 server, and a custom frontend, can be changed by an agent: no token, no buttons.
const bridge =
  typeof window === "undefined" || window.desktopBridge?.isCustomFrontend?.()
    ? undefined
    : window.desktopBridge?.repopass;

/** Whether this window may answer questions. The web version only links to repopass. */
export const canUseRepopass = bridge !== undefined;

const rootThreadCommand = createRepopassRootThreadCommand(connectionAtomRuntime);

export const repopass = createRepopassController({
  platform: bridge === undefined ? null : desktopPlatform(bridge),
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
    void getMessages().then((m) =>
      toastManager.add({
        type: notice.kind === "answered" ? "info" : "error",
        title: m(repopassNoticeText(notice)),
      }),
    ),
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
  const { environmentId, projectId, threadId, isNew } = wrote;
  const project = readProject({ environmentId, projectId });
  if (project === null) return;
  // The composer's title is the one that a new thread gets from this message.
  const title = (isNew ? null : readThreadShell({ environmentId, threadId })?.title) ?? wrote.title;
  repopass.ownerWrote({ environmentId, threadId, title, isNew, project });
}

/** What the T3 server knows, for the web version. */
export const repopassWaiting = createRepopassWaitingAtoms(connectionAtomRuntime);
