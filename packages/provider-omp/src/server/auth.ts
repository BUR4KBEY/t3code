import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ProviderAuthMethod, ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import { providerProbeEnvironment } from "@t3tools/provider-core/server/snapshotProbe";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Hash from "effect/Hash";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { OmpSettings } from "../settings.ts";
import { ompAccountArgs, ompLoginCommand } from "./launch.ts";
import { field, makeOmpConnection, num, type OmpConnection, type OmpRpcError, str } from "./rpc.ts";

interface OmpLoginProvider {
  readonly id: string;
  readonly name: string;
  readonly authenticated: boolean;
}

/** One login or API key that omp stores. */
interface OmpAccount {
  readonly methodId: string;
  readonly name: string;
  readonly providerId: string;
  readonly credentialId: number;
}

export interface OmpLogins {
  readonly providers: ReadonlyArray<OmpLoginProvider>;
  readonly accounts: ReadonlyArray<OmpAccount>;
}

/** `ProviderAuthState.methods` holds no more, and omp has over a hundred providers. */
const MAX_METHODS = 32;
const OTHER: ProviderAuthMethod = {
  id: "t3:other",
  name: "Another provider",
  description: "Type its name.",
  type: "credentials",
};
const SIGN_IN_URL = /^https?:\/\//iu;
const MAX_URL_LENGTH = 16_384;
const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])$/u;
/** The sign-in flow ends first, after five minutes. */
const LOGIN_TIMEOUT_MS = 600_000;

const list = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

/** Reads what omp can sign in to, in its order, and the accounts it stores. */
export const readOmpLogins = Effect.fn("OmpAuth.readLogins")(function* (
  connection: Pick<OmpConnection, "request">,
): Effect.fn.Return<OmpLogins, OmpRpcError> {
  const reported = yield* connection.request({ type: "get_login_providers" });
  const providers = list(field(reported, "providers")).flatMap((provider) => {
    const id = str(provider, "id")?.trim();
    const name = str(provider, "name")?.trim();
    if (!id || id.length > 128 || !name || field(provider, "available") === false) return [];
    return [{ id, name, authenticated: field(provider, "authenticated") === true }];
  });
  // Two entries can share one account, such as both kinds of Anthropic sign-in.
  const accounts = new Map<number, OmpAccount>();
  for (const provider of providers) {
    if (!provider.authenticated) continue;
    const stored = yield* connection.request({
      type: "get_logout_accounts",
      providerId: provider.id,
    });
    for (const account of list(field(stored, "accounts"))) {
      const credentialId = num(account, "credentialId");
      const label = str(account, "label")?.trim();
      if (credentialId === undefined || !label || accounts.has(credentialId)) continue;
      // The id alone could name another account by the time the user picks this one.
      const identity = Hash.string([provider.id, str(account, "type"), label].join("\u0000"));
      accounts.set(credentialId, {
        methodId: `account:${credentialId}:${identity}`,
        name: `${provider.name} · ${label}`,
        providerId: provider.id,
        credentialId,
      });
    }
  }
  return { providers, accounts: [...accounts.values()] };
});

const authMethods = ({ accounts, providers }: OmpLogins): ReadonlyArray<ProviderAuthMethod> => {
  const methods = [
    ...accounts.slice(0, MAX_METHODS - 1).map(({ methodId, name }) => ({
      id: methodId,
      name,
      description: "Saved account. Signs in to it again.",
      canRemove: true,
      type: "agent" as const,
    })),
    ...providers.map(({ id, name, authenticated }) => ({
      id,
      name,
      description: authenticated ? "Signed in" : null,
      type: "agent" as const,
    })),
  ];
  return methods.length > MAX_METHODS ? [...methods.slice(0, MAX_METHODS - 1), OTHER] : methods;
};

interface SignInPage {
  readonly url: string;
  /** False for a page that only shows where to get an API key. */
  readonly isOAuth: boolean;
  readonly state: string | null;
  /** Where omp itself waits for the browser, on this machine. */
  readonly loopback: string | undefined;
}

function readSignInPage(url: string): SignInPage {
  const params = URL.parse(url)?.searchParams;
  const redirect = URL.parse(params?.get("redirect_uri") ?? params?.get("callback_url") ?? "");
  return {
    url,
    isOAuth: redirect !== null || params?.has("client_id") === true,
    state: params?.get("state") ?? null,
    loopback:
      redirect?.protocol === "http:" && LOOPBACK_HOST.test(redirect.hostname)
        ? `${redirect.origin}${redirect.pathname}`
        : undefined,
  };
}

/** The query of a pasted redirect address or `code#state`, or what is wrong with it. */
function readPasted(
  pasted: string,
  page: SignInPage,
): { readonly query: URLSearchParams } | { readonly problem: string } {
  const isUrl = /^[a-z][a-z0-9+.-]*:\/\//iu.test(pasted);
  const [code = "", codeState] = pasted.split("#", 2);
  const query = isUrl
    ? (URL.parse(pasted)?.searchParams ?? new URLSearchParams())
    : new URLSearchParams({
        code,
        ...((codeState ?? page.state) ? { state: codeState ?? page.state! } : {}),
      });
  if (!["code", "authCode", "error"].some((name) => query.get(name)) || /\s/u.test(pasted)) {
    return { problem: "Paste the full address your browser ended on, or the code it shows." };
  }
  return page.state !== null && query.get("state") !== page.state
    ? { problem: "That is from another sign-in. Use the page you opened from here." }
    : { query };
}

/**
 * Sign-in for the accounts omp stores itself. Each flow runs its own short-lived omp and signs in to
 * one of its model providers, so T3 Code never stores a credential.
 */
export const makeOmpAuth = Effect.fn("makeOmpAuth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly settings: OmpSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
  /** Refreshes the provider status, which also reports the logins again. */
  readonly onChanged: Effect.Effect<void>;
}) {
  const { environment, settings } = options;
  const scope = yield* Scope.Scope;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const logins = yield* Ref.make<OmpLogins>({ providers: [], accounts: [] });

  // No cause: omp's own text can quote a provider's reply or the pasted address.
  const failure = (operation: string, detail: string) =>
    new ProviderSetupError({ instanceId: options.instanceId, operation, detail });
  const stopped = (operation: string) => () =>
    failure(operation, "oh-my-pi stopped answering. Try again.");

  const connect = Effect.fnUntraced(
    function* (operation: string) {
      const connection = yield* ompAccountArgs(settings).pipe(
        Effect.flatMap((args) =>
          makeOmpConnection({
            command: settings.binaryPath || "omp",
            args,
            env: providerProbeEnvironment(environment),
            cwd: options.cwd,
          }),
        ),
        Effect.mapError((error) =>
          failure(
            operation,
            error.operation === "launch"
              ? error.detail
              : "Could not start oh-my-pi for this. Use `/login` or `/logout` in its terminal instead.",
          ),
        ),
      );
      // Waits for the catalog refresh, which can renew a sign-in that stopping omp would lose. omp
      // answers nothing else during a login, so this cannot wait until the end.
      yield* connection.request({ type: "get_available_models" }).pipe(Effect.ignore);
      return connection;
    },
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );

  const loginFailure = Effect.fnUntraced(function* (error: OmpRpcError, providerId: string) {
    if (error.operation !== "login") return yield* stopped("start")();
    // omp has no error codes here, and its text is not safe to show.
    if (/terminal UI/iu.test(error.detail)) {
      const command = yield* ompLoginCommand(settings, providerId).pipe(
        Effect.orElseSucceed(() => `omp login ${providerId}`),
      );
      return yield* failure(
        "start",
        `This sign-in only works in a terminal. Run \`${command}\` on the computer that runs oh-my-pi, then refresh its status here.`,
      );
    }
    return yield* failure(
      "start",
      /\bin use\b/iu.test(error.detail)
        ? "Another program uses the port this sign-in needs. Finish or cancel other sign-ins, then start again."
        : /cancel/iu.test(error.detail)
          ? "The sign-in was cancelled or expired. Start again."
          : "The provider did not accept this sign-in. Check the account, code or key, then start again.",
    );
  });

  const askProvider = Effect.fnUntraced(function* (
    context: ProviderAuthFlow.ProviderAuthFlowContext,
    providers: ReadonlyArray<OmpLoginProvider>,
  ) {
    const chosen = yield* Deferred.make<OmpLoginProvider>();
    yield* context.setInteraction(
      {
        type: "credentials",
        id: OTHER.id,
        fields: [{ name: "provider", label: "Provider name, such as Mistral", secret: false }],
      },
      (response) => {
        if (response.type !== "credentials") return Effect.void;
        const text = response.values.provider?.trim().toLowerCase() ?? "";
        const exact = providers.find(
          ({ id, name }) => id.toLowerCase() === text || name.toLowerCase() === text,
        );
        const matches =
          exact !== undefined
            ? [exact]
            : text === ""
              ? []
              : providers.filter(({ id, name }) => `${id} ${name}`.toLowerCase().includes(text));
        if (matches.length === 1) return Deferred.succeed(chosen, matches[0]!).pipe(Effect.asVoid);
        return Effect.fail(
          failure(
            "respond",
            matches.length === 0
              ? "oh-my-pi has no provider with that name."
              : `Several providers match: ${matches
                  .slice(0, 8)
                  .map(({ name }) => name)
                  .join(", ")}. Type the whole name.`,
          ),
        );
      },
    );
    return yield* Deferred.await(chosen);
  });

  /** Shows what omp asks for during a login. Ends only when omp does. */
  const serveLogin = Effect.fnUntraced(function* (
    connection: OmpConnection,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    let page: SignInPage | undefined;
    // "server": the browser runs on this machine, so omp's localhost page works by itself.
    const isRemote = context.callbackMode !== "server";

    const openPage = Effect.fnUntraced(function* (url: string, instructions: string) {
      if (!SIGN_IN_URL.test(url) || url.length > MAX_URL_LENGTH)
        return yield* failure("start", "oh-my-pi returned an invalid sign-in link.");
      page = readSignInPage(url);
      const { loopback } = page;
      const current = page;
      const userCode = /\bcode:\s*(\S{4,256})\s*$/iu.exec(instructions)?.[1];
      if (userCode !== undefined)
        return yield* context.setInteraction({ type: "deviceCode", id: "code", url, userCode });
      yield* context.setInteraction(
        {
          type: "browser",
          id: "browser",
          url,
          requiresConsent: false,
          acceptsCallback: isRemote && loopback !== undefined,
          callbackKind: "url",
        },
        undefined,
        loopback === undefined
          ? undefined
          : Effect.fnUntraced(function* (pasted: string) {
              const result = readPasted(pasted.trim(), current);
              if ("problem" in result) return yield* failure("complete", result.problem);
              yield* httpClient.get(`${loopback}?${result.query}`).pipe(
                Effect.timeout("10 seconds"),
                // A span would record the address, and so the one-time code.
                Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
                Effect.mapError(() =>
                  failure("complete", "oh-my-pi no longer waits for this sign-in. Start again."),
                ),
              );
              yield* context.verifying;
            }),
      );
    });

    const ask = Effect.fnUntraced(function* (id: string, title: string) {
      const answer = (value: string) =>
        // First, because omp can ask again right after the answer.
        context.verifying.pipe(
          Effect.andThen(connection.send({ type: "extension_ui_response", id, value })),
          Effect.mapError(stopped("respond")),
        );
      if (page?.isOAuth === true) {
        const current = page;
        return yield* context.setInteraction(
          {
            type: "browser",
            id,
            url: page.url,
            requiresConsent: false,
            acceptsCallback: isRemote || page.loopback === undefined,
            callbackKind: page.loopback === undefined ? "code" : "url",
          },
          undefined,
          (pasted) => {
            const result = readPasted(pasted.trim(), current);
            return "problem" in result
              ? Effect.fail(failure("complete", result.problem))
              : answer(pasted.trim());
          },
        );
      }
      // omp marks no prompt as secret here, and after a link it asks for that page's API key.
      yield* context.setInteraction(
        {
          type: "credentials",
          id,
          fields: [
            {
              name: "answer",
              label: page === undefined ? title : `${title} (${page.url})`,
              secret: page !== undefined,
            },
          ],
        },
        (response) =>
          response.type === "credentials"
            ? answer(response.values.answer?.trim() ?? "")
            : Effect.void,
      );
    });

    return yield* Stream.fromQueue(connection.events).pipe(
      Stream.runForEach((frame) => {
        const id = str(frame, "id");
        if (frame["type"] !== "extension_ui_request" || id === undefined) return Effect.void;
        switch (frame["method"]) {
          case "open_url":
            return openPage(str(frame, "url") ?? "", str(frame, "instructions") ?? "");
          case "input":
            return ask(id, str(frame, "title")?.trim() || "Answer");
          case "select":
          case "confirm":
          case "editor":
          case "form":
            return connection
              .send({ type: "extension_ui_response", id, cancelled: true })
              .pipe(Effect.mapError(stopped("start")));
          default:
            return Effect.void;
        }
      }),
      Effect.mapError((error) => (error._tag === "OmpRpcError" ? stopped("start")() : error)),
      Effect.andThen(Effect.never),
    );
  });

  const authenticate = Effect.fn("OmpAuth.authenticate")(function* (
    methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    const { accounts, providers } = yield* Ref.get(logins);
    const providerId =
      accounts.find((account) => account.methodId === methodId)?.providerId ?? methodId;
    const provider =
      methodId === OTHER.id
        ? yield* askProvider(context, providers)
        : providers.find(({ id }) => id === providerId);
    if (provider === undefined)
      return yield* failure("start", "oh-my-pi no longer offers this provider.");
    // omp can save the account just before a cancel. Added before omp starts, so this runs after it.
    yield* Effect.addFinalizer((exit) =>
      Exit.isSuccess(exit)
        ? Effect.void
        : options.onChanged.pipe(Effect.forkIn(scope), Effect.asVoid),
    );
    const connection = yield* connect("start");
    yield* connection.request({ type: "login", providerId: provider.id }, LOGIN_TIMEOUT_MS).pipe(
      Effect.catch((error) => loginFailure(error, provider.id)),
      Effect.raceFirst(serveLogin(connection, context)),
    );
    yield* context.verifying;
    yield* options.onChanged;
  });

  /** Signs out of one stored account. */
  const removeAccount = Effect.fn("OmpAuth.removeAccount")(
    function* (methodId: string) {
      const failed = Effect.mapError(() =>
        failure("removeMethod", "oh-my-pi could not remove this account. Try again."),
      );
      const connection = yield* connect("removeMethod");
      const { accounts } = yield* readOmpLogins(connection).pipe(failed);
      const account = accounts.find((entry) => entry.methodId === methodId);
      if (account === undefined)
        return yield* failure(
          "removeMethod",
          "This account changed or is already gone, so nothing was removed. Check the list again.",
        );
      const { credentialId, providerId } = account;
      const result = yield* connection
        .request({ type: "logout", providerId, credentialId })
        .pipe(failed);
      yield* Ref.update(logins, (current) => ({
        ...current,
        accounts: current.accounts.filter((entry) => entry.methodId !== methodId),
      }));
      if (field(result, "signOutError") !== undefined)
        return yield* failure(
          "removeMethod",
          "The account is removed, but its provider did not confirm the sign-out. End that session on the provider's website too.",
        );
    },
    (effect) =>
      effect.pipe(
        Effect.scoped,
        Effect.timeoutOrElse({
          duration: "60 seconds",
          orElse: () =>
            Effect.fail(failure("removeMethod", "oh-my-pi did not remove this account in time.")),
        }),
        Effect.ensuring(options.onChanged),
        // The caller is uninterruptible, where timeouts could not stop anything.
        Effect.interruptible,
        Effect.forkIn(scope),
        Effect.flatMap(Fiber.join),
      ),
  );

  // One click must not delete every account, also from omp's terminal.
  const logout = Effect.fail(
    failure("logout", "Remove oh-my-pi's accounts one at a time in Settings → Providers."),
  );

  const profile = /--profile[= ]\s*(\S+)/u.exec(settings.launchArgs)?.[1];
  const flow = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: {
      owner: "provider",
      // What picks omp's folder, and so its accounts.
      key: [
        "omp",
        environment.HOME ?? environment.USERPROFILE,
        environment.PI_CONFIG_DIR,
        environment.PI_CODING_AGENT_DIR,
        environment.XDG_DATA_HOME,
        profile ?? environment.OMP_PROFILE ?? environment.PI_PROFILE,
      ].join("\u0000"),
    },
    methods: Ref.get(logins).pipe(Effect.map(authMethods)),
    authenticate,
    removeMethod: removeAccount,
    logout,
  });
  const controller: ProviderAuthController = {
    ...flow,
    // Running threads keep the accounts they use, so another sign-in does not stop them.
    start: (owner, _stopSessions, ...rest) => flow.start(owner, undefined, ...rest),
    // The flow would stop running threads before it fails.
    logout: () => logout,
  };
  return {
    controller,
    setLogins: (next: OmpLogins) =>
      Ref.set(logins, next).pipe(Effect.andThen(flow.refreshMethods ?? Effect.void)),
  };
});
