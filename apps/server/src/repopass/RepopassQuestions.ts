import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type RepopassRootThread,
  RepopassRootThreadError,
  type RepopassWaitingQuestion,
} from "@t3tools/contracts/repopass";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { jobNameOf, rootThreadOf } from "../orchestration-v2/RootThread.ts";

const decodeList = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      requests: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          title: Schema.String,
          repo: Schema.String,
          holder: Schema.String,
          group: Schema.String,
        }),
      ),
    }),
  ),
);

/**
 * What the T3 server itself may know about repopass. It has the key of the machine and never a
 * token of the owner, so it can say that a question waits but can't answer one.
 */
export class RepopassQuestions extends Context.Service<
  RepopassQuestions,
  {
    readonly rootThread: (
      threadId: ThreadId,
    ) => Effect.Effect<typeof RepopassRootThread.Type, RepopassRootThreadError>;
    /** Asks repopass at most every 30 seconds, and only while somebody listens. */
    readonly waiting: Stream.Stream<ReadonlyArray<RepopassWaitingQuestion>>;
  }
>()("t3/repopass/RepopassQuestions") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const fileSystem = yield* FileSystem.FileSystem;
  const httpClient = yield* HttpClient.HttpClient;
  const environment = yield* HostProcess.Environment;
  const address = environment.REPOPASS_URL?.trim().replace(/\/+$/, "");
  const keyFile = environment.REPOPASS_KEY_FILE?.trim();

  const rootThread: RepopassQuestions["Service"]["rootThread"] = Effect.fn(
    "RepopassQuestions.rootThread",
  )(
    function* (threadId) {
      const root = yield* rootThreadOf(
        yield* projections.getThread(threadId),
        yield* identity.getEnvironmentId,
        (next) => projections.findThread(next).pipe(Effect.orElseSucceed(() => null)),
      );
      return { job: jobNameOf(root), title: root.title };
    },
    (effect, threadId) =>
      Effect.mapError(effect, (cause) => new RepopassRootThreadError({ threadId, cause })),
  );

  const readWaiting = Effect.fn("RepopassQuestions.readWaiting")(function* (
    url: string,
    file: string,
  ) {
    // Read each time, so that a new key needs no restart.
    const key = (yield* fileSystem.readFileString(file)).trim();
    const response = yield* httpClient
      .execute(
        HttpClientRequest.get(`${url}/v1/requests?status=waiting`).pipe(
          HttpClientRequest.bearerToken(key),
        ),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      );
    const list = Option.getOrNull(decodeList(yield* response.text));
    return (list?.requests ?? []).map(({ id, title, repo, holder, group }) => ({
      id,
      title,
      repo,
      holder,
      group,
      url: `${url}/requests/${encodeURIComponent(id)}`,
    }));
  });

  const nothing = Effect.succeed<ReadonlyArray<RepopassWaitingQuestion>>([]);
  // All clients share one answer. A server that is gone or too old for this call has no questions.
  const list =
    address && keyFile
      ? yield* readWaiting(address, keyFile).pipe(
          Effect.timeout("10 seconds"),
          Effect.orElseSucceed((): ReadonlyArray<RepopassWaitingQuestion> => []),
          Effect.cachedWithTTL("29 seconds"),
        )
      : nothing;
  const waiting =
    address && keyFile
      ? Stream.fromEffectSchedule(list, Schedule.spaced("30 seconds")).pipe(
          Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
        )
      : Stream.fromEffect(nothing).pipe(Stream.concat(Stream.never));

  return RepopassQuestions.of({ rootThread, waiting });
});

export const layer = Layer.effect(RepopassQuestions, make);
