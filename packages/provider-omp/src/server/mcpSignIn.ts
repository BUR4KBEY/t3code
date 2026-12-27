import { ProviderMcpSignInError } from "@t3tools/contracts/provider";
import type { ProviderAdapterMcpSignIn } from "@t3tools/provider-core/server/ProviderAdapter";
import { oauthCallbackUrl } from "@t3tools/shared/oauthCallback";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import type { Frame, OmpConnection } from "./rpc.ts";

const STATUS_KEY = "t3-mcp-status";

/**
 * Part of T3's extension. omp tells only its own UI what became of an MCP server, so this passes it
 * on. `/mcp reauth` also opens a browser on omp's machine, which is often not the user's: T3 opens
 * the page where the user is, so that one start of a browser is dropped.
 */
export const MCP_SIGN_IN_SOURCE = `
let startingMcpSignIn = false;
if (globalThis.Bun) {
  const { spawn } = Bun;
  Bun.spawn = (command, ...rest) => {
    const opensPage =
      startingMcpSignIn &&
      /^(?:xdg-open|open|wslview)$/.test(command?.[0]) &&
      /[?&]redirect_uri=/.test(command[1]);
    if (!opensPage) return spawn(command, ...rest);
    startingMcpSignIn = false;
    return { exited: Promise.resolve(0) };
  };
}

function watchMcpServers(pi) {
  // T3 drops what an extension reports before the connection is open, so the first input waits for it.
  let early = [];
  const report = (event) =>
    main?.ui.setStatus(${JSON.stringify(STATUS_KEY)}, JSON.stringify(event));
  pi.events.on("mcp:connection-status", (event) => void (early ? early.push(event) : report(event)));
  pi.on("input", ({ text }) => {
    startingMcpSignIn = /^\\/mcp reauth /.test(text);
    early?.forEach(report);
    early = undefined;
  });
}
`;

const decodeStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literals(["connected", "failed"]),
      serverName: Schema.String,
      error: Schema.optional(Schema.String),
      /** Why omp connected without the login it holds. */
      warning: Schema.optional(Schema.String),
    }),
  ),
);

/** T3's own server, and the name omp gives a config file it cannot read. */
const NOT_A_USERS_SERVER = new Set(["t3-code", ".mcp.json"]);
const REFUSED_LOGIN = /\bHTTP 401\b|\bunauthorized\b|\bOAuth login\b/iu;

/** What omp says about a sign-in, as 19.8.14 writes it. */
const PAGE =
  /^━━━ OAuth Authorization Required ━━━\nOpening your browser to authorize\. If it did not open:\n(\S+)(?:\n\n[^]*)?$/u;
const PROGRESS =
  /^(?:Reauthorizing ".+"… opening your browser \(5 minute timeout\)\.|Waiting for you to finish in the browser…|Finishing sign-in…|Preferred port \d+ unavailable, using (?:registered )?port \d+)$/u;
const SIGNED_IN = /^✓ Reauthorized "(.+)" \((?:user|project) config\)\.( Server reconnected\.)?/u;
const NOT_SIGNED_IN =
  /^(?:Reauthorization cancelled for "(.+)"\.$|Failed to reauthorize server "(.+?)": )/u;

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

type Ending = "connected" | "disconnected" | "failed";
interface SignIn {
  readonly server: string;
  /** The page to approve on. Fails when omp ends the sign-in without one. */
  readonly page: Deferred.Deferred<string, void>;
  readonly ended: Deferred.Deferred<Ending>;
  callback?: { readonly redirectUri: string; readonly state: string };
}

/** What a session knows of one server: null when it works. */
export type OmpMcpServerStatus = { readonly needsSignIn: boolean } | null;

/**
 * Signs in the servers of omp's own config with `/mcp reauth`. omp runs one sign-in at a time, waits
 * five minutes for the browser on a local port, and reports in plain text after the prompt is done.
 */
export const makeOmpMcpSignIn = Effect.fn("OmpMcpSignIn.make")(function* (
  connection: Pick<OmpConnection, "request">,
) {
  const lock = yield* Semaphore.make(1);
  const running: Array<SignIn> = [];
  const latest = new Map<string, SignIn>();
  let starting: SignIn | undefined;
  const statuses = new Map<string, OmpMcpServerStatus>();

  const end = Effect.fnUntraced(function* (signIn: SignIn, ending: Ending) {
    running.splice(running.indexOf(signIn), 1);
    yield* Deferred.fail(signIn.page, undefined);
    yield* Deferred.succeed(signIn.ended, ending);
  });

  const fail = (server: string, detail: string) => new ProviderMcpSignInError({ server, detail });

  return {
    /** What changed about each server since the last call. */
    takeStatuses: () => {
      const taken = [...statuses];
      statuses.clear();
      return taken;
    },
    /** Takes in the extension's report. False for any other frame. */
    readStatus: (frame: Frame) => {
      if (frame["statusKey"] !== STATUS_KEY) return false;
      const event = Option.getOrUndefined(decodeStatus(frame["statusText"]));
      if (event && !NOT_A_USERS_SERVER.has(event.serverName))
        statuses.set(
          event.serverName,
          event.type === "failed"
            ? { needsSignIn: REFUSED_LOGIN.test(event.error ?? "") }
            : event.warning === undefined
              ? null
              : { needsSignIn: true },
        );
      return true;
    },
    /** Takes in what omp says about a sign-in T3 started. False for any other output. */
    readOutput: Effect.fnUntraced(function* (text: string) {
      const signedIn = SIGNED_IN.exec(text);
      if (signedIn?.[1] && signedIn[2]) statuses.set(signedIn[1], null);
      if (running.length === 0) return false;
      if (PROGRESS.test(text)) return true;
      const url = PAGE.exec(text)?.[1];
      if (url) {
        if (starting) yield* Deferred.succeed(starting.page, url);
        return true;
      }
      const refused = signedIn ? null : NOT_SIGNED_IN.exec(text);
      const server = signedIn?.[1] ?? refused?.[1] ?? refused?.[2];
      // A new sign-in cancels the one before it, so the older one ends first.
      const signIn = running.find((candidate) => candidate.server === server);
      if (!signIn) return false;
      yield* end(signIn, refused ? "failed" : signedIn?.[2] ? "connected" : "disconnected");
      return true;
    }),
    /** omp said something else. While a sign-in has no page yet, that is why there will be none. */
    readOtherOutput: Effect.suspend(() => (starting ? end(starting, "failed") : Effect.void)),
    mcpSignIn: {
      start: Effect.fn("OmpMcpSignIn.start")(
        function* ({ server }) {
          const signIn: SignIn = {
            server,
            page: yield* Deferred.make<string, void>(),
            ended: yield* Deferred.make<Ending>(),
          };
          running.push(signIn);
          starting = signIn;
          const authorizationUrl = yield* connection
            .request({ type: "prompt", message: `/mcp reauth ${server}` })
            .pipe(Effect.andThen(Deferred.await(signIn.page)), Effect.timeout("30 seconds"));
          const { searchParams } = yield* Effect.try({
            try: () => new URL(authorizationUrl),
            catch: () => undefined,
          });
          const redirectUri = searchParams.get("redirect_uri");
          const state = searchParams.get("state");
          if (!redirectUri || !state) return yield* Effect.fail(undefined);
          signIn.callback = { redirectUri, state };
          latest.set(server, signIn);
          return { authorizationUrl };
        },
        (effect, { server }) =>
          effect.pipe(
            Effect.ensuring(Effect.sync(() => (starting = undefined))),
            lock.withPermit,
            Effect.mapError(() =>
              fail(
                server,
                `oh-my-pi couldn't start the sign-in to ${server}. To see why, send /mcp reauth ${server} as a message.`,
              ),
            ),
          ),
      ),
      complete: Effect.fn("OmpMcpSignIn.complete")(function* ({ server, callbackUrl }) {
        const signIn = latest.get(server);
        if (!signIn?.callback) return yield* fail(server, `Start the sign-in to ${server} again.`);
        const { redirectUri, state } = signIn.callback;
        // A browser on omp's machine may already have reached omp's own page.
        const early = yield* Deferred.poll(signIn.ended);
        let delivered = false;
        if (Option.isNone(early)) {
          const callback = yield* Effect.try({
            try: () => oauthCallbackUrl(callbackUrl, redirectUri, state),
            catch: () =>
              fail(
                server,
                "That address isn't from this sign-in. Paste the address your browser went to after you approved.",
              ),
          });
          if (!LOOPBACK_HOSTNAMES.has(callback.hostname))
            return yield* fail(
              server,
              `oh-my-pi takes this sign-in at ${callback.host}. Finish it in a browser that can reach that address.`,
            );
          delivered = yield* HttpClient.get(callback).pipe(
            Effect.provide(FetchHttpClient.layer),
            Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
            Effect.provideService(HttpClient.TracerPropagationEnabled, false),
            Effect.timeout("10 seconds"),
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
        }
        const ending = yield* Deferred.await(signIn.ended).pipe(
          Effect.timeoutOrElse({
            duration: delivered ? "30 seconds" : "2 seconds",
            orElse: () =>
              Effect.fail(
                fail(server, `oh-my-pi didn't finish the sign-in to ${server}. Start again.`),
              ),
          }),
        );
        if (latest.get(server) === signIn) latest.delete(server);
        if (ending === "failed")
          return yield* fail(
            server,
            delivered
              ? `${server} didn't accept the sign-in. Start again.`
              : `The sign-in to ${server} was cancelled or ran out of time. Start again.`,
          );
        if (ending === "disconnected")
          return yield* fail(
            server,
            `Signed in, but ${server} didn't reconnect. Restart the agent session to use it.`,
          );
      }),
    } satisfies ProviderAdapterMcpSignIn,
  };
});
