import { DesktopRepopassAnswer, DesktopRepopassRequest } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Electron from "electron";

import * as DesktopRepopass from "../../app/DesktopRepopass.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const DONE: DesktopRepopassAnswer = { status: 200, text: null };
const REFUSED: DesktopRepopassAnswer = { status: 403, text: null };

/** One window follows repopass, so a new stream, as after a reload, ends the one before it. */
let stopEvents = () => {};

export const repopass = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.REPOPASS_CHANNEL,
  payload: DesktopRepopassRequest,
  result: DesktopRepopassAnswer,
  handler: Effect.fn("desktop.ipc.repopass")(function* (request, event) {
    const service = yield* DesktopRepopass.DesktopRepopass;
    const platform = service.platform();
    if (platform === null) {
      stopEvents();
      return REFUSED;
    }
    const answer = async (): Promise<DesktopRepopassAnswer> => {
      switch (request.op) {
        case "address":
          return { status: 200, text: await platform.address() };
        case "connect":
          return platform.connect(request.address, request.token);
        case "disconnect":
          stopEvents();
          await platform.disconnect();
          return DONE;
        case "read-record":
          return { status: 200, text: await platform.readRecord() };
        case "write-record":
          await platform.writeRecord(request.record);
          return DONE;
        case "read-threads":
          return { status: 200, text: await platform.readThreads() };
        case "write-threads":
          await platform.writeThreads(request.threads);
          return DONE;
        case "call":
          return platform.call(request);
        case "stop-events":
          stopEvents();
          return DONE;
        case "events": {
          stopEvents();
          const sender =
            event === undefined ? undefined : Electron.webContents.fromId(event.sender.id);
          if (sender === undefined) return REFUSED;
          const stream = platform.events((text) => {
            // The window can close or load a custom frontend while the stream is open.
            if (sender.isDestroyed() || service.platform() === null) return stream.stop();
            sender.send(IpcChannels.REPOPASS_EVENTS_CHANNEL, text);
          });
          stopEvents = stream.stop;
          return { status: await stream.ended, text: null };
        }
      }
    };
    return yield* Effect.promise(() => answer().catch(() => ({ status: 507, text: null })));
  }),
});
