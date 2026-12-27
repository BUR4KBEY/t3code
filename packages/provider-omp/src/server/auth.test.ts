import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import { makeOmpAuth, readOmpLogins } from "./auth.ts";
import { makeFakeOmp } from "./fakeOmp.testkit.ts";

const OWNER = "owner";
const LOOPBACK = "http://localhost:1455/auth/callback";
const authorizeUrl = (redirect: string) =>
  `https://login.example/authorize?client_id=omp&state=s1&redirect_uri=${encodeURIComponent(redirect)}`;

const ui = (id: string, method: string, fields: Record<string, unknown>) => ({
  type: "extension_ui_request",
  id,
  method,
  ...fields,
});

const makeHarness = Effect.fn(function* (
  respond?: (record: Record<string, unknown>) => Record<string, unknown> | undefined,
) {
  const logins = yield* Queue.unbounded<unknown>();
  const forwarded: Array<string> = [];
  const counts = { open: 0, changed: 0 };
  const fake = yield* makeFakeOmp({
    respond: (record) => {
      const custom = respond?.(record);
      if (custom !== undefined || record.type !== "login") return custom;
      Queue.offerUnsafe(logins, record.id);
      // omp answers a login only at its end.
      return { type: "login_pending" };
    },
  });
  const auth = yield* makeOmpAuth({
    instanceId: ProviderInstanceId.make("omp"),
    settings: {
      enabled: true,
      binaryPath: "omp",
      launchArgs: "--profile work --model acme/big",
      customModels: [],
    },
    environment: {},
    cwd: "/",
    onChanged: Effect.sync(() => {
      counts.changed += 1;
    }),
  }).pipe(
    Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          counts.open += 1;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              counts.open -= 1;
            }),
          );
          return yield* fake.spawner.spawn(command);
        }),
      ),
    ),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request, url) =>
        Effect.sync(() => {
          forwarded.push(url.href);
          return HttpClientResponse.fromWeb(request, new Response());
        }),
      ),
    ),
  );
  yield* auth.setLogins({
    providers: [{ id: "acme", name: "Acme", authenticated: false }],
    accounts: [],
  });
  const { controller } = auth;
  const until = (matches: (state: ProviderAuthState) => boolean) =>
    controller
      .subscribe(OWNER)
      .pipe(Stream.filter(matches), Stream.runHead, Effect.map(Option.getOrThrow));
  const start = Effect.fn(function* (callbackMode: "server" | "client" = "client") {
    const { flowId } = yield* controller.start(
      OWNER,
      Effect.die("a sign-in must not stop running threads"),
      "acme",
      undefined,
      callbackMode,
    );
    const id = yield* Queue.take(logins);
    return {
      flowId: flowId!,
      finish: (error?: string) =>
        fake.process().emit({
          id,
          type: "response",
          command: "login",
          ...(error === undefined ? { success: true } : { success: false, error }),
        }),
    };
  });
  return { auth, controller, counts, fake, forwarded, logins, start, until };
});

it.effect("signs in with a code pasted for omp's own prompt", () =>
  Effect.gen(function* () {
    const { controller, counts, fake, start, until } = yield* makeHarness();
    const { flowId, finish } = yield* start();
    assert.includeMembers(
      [...fake.process().args],
      ["--profile", "work", "--model", "openai/gpt-5"],
    );
    assert.notInclude(fake.process().args, "acme/big");
    yield* fake
      .process()
      .emit(
        ui("open", "open_url", { url: authorizeUrl("vscode://acme/authentication") }),
        ui("ask", "input", { title: "Paste the authorization code (or full redirect URL):" }),
      );
    const waiting = yield* until(({ interaction }) => interaction?.id === "ask");
    assert.containSubset(waiting.interaction, { acceptsCallback: true, callbackKind: "code" });

    const stale = yield* Effect.flip(
      controller.complete(OWNER, {
        flowId,
        callbackUrl: "vscode://acme/authentication?code=secret&state=other",
      }),
    );
    assert.include(stale.detail, "another sign-in");
    assert.isEmpty(fake.requestsOf("extension_ui_response"));

    yield* controller.complete(OWNER, { flowId, callbackUrl: " secret-code " });
    yield* until(({ phase }) => phase === "verifying");
    yield* finish();
    const done = yield* until(({ phase }) => phase === "succeeded");
    assert.containSubset(fake.requestsOf("extension_ui_response"), [
      { id: "ask", value: "secret-code" },
    ]);
    assert.notInclude(JSON.stringify(done), "secret-code");
    assert.deepEqual(counts, { open: 0, changed: 1 });
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.effect("hands a pasted localhost address only to the page omp waits on", () =>
  Effect.gen(function* () {
    const { controller, fake, forwarded, start, until } = yield* makeHarness();
    const { flowId, finish } = yield* start();
    yield* fake.process().emit(ui("open", "open_url", { url: authorizeUrl(LOOPBACK) }));
    yield* until(({ phase }) => phase === "waiting");
    yield* controller.complete(OWNER, {
      flowId,
      callbackUrl: "http://169.254.169.254/latest?code=c1&state=s1",
    });
    assert.deepEqual(forwarded, [`${LOOPBACK}?code=c1&state=s1`]);
    yield* finish();
    yield* until(({ phase }) => phase === "succeeded");
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.effect("asks for an API key as a secret and shows a device code", () =>
  Effect.gen(function* () {
    const { controller, fake, start, until } = yield* makeHarness();
    const { flowId, finish } = yield* start();
    yield* fake.process().emit(
      ui("device", "open_url", {
        url: "https://acme.example/device",
        instructions: "Enter code: AB12-CD34",
      }),
    );
    const device = yield* until(({ phase }) => phase === "waiting");
    assert.containSubset(device.interaction, { type: "deviceCode", userCode: "AB12-CD34" });

    yield* fake
      .process()
      .emit(
        ui("open", "open_url", { url: "https://acme.example/keys", instructions: "Copy a key" }),
        ui("key", "input", { title: "Paste your Acme API key" }),
      );
    const asked = yield* until(({ interaction }) => interaction?.id === "key");
    assert.containSubset(asked.interaction, { type: "credentials", fields: [{ secret: true }] });
    yield* controller.respond!(OWNER, {
      instanceId: ProviderInstanceId.make("omp"),
      flowId,
      interactionId: "key",
      response: { type: "credentials", values: { answer: "sk-1" } },
    });
    yield* finish();
    yield* until(({ phase }) => phase === "succeeded");
    assert.containSubset(fake.requestsOf("extension_ui_response"), [{ id: "key", value: "sk-1" }]);
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.effect.each([
  {
    name: "a prompt omp refuses",
    error: "Provider 'acme' requires secret input. Use the terminal UI to log in.",
    message: "`omp --profile work login acme`",
  },
  {
    name: "a wrong code",
    error: '400 {"error":"invalid_grant","code":"secret-code"}',
    message: "did not accept",
  },
])("explains $name without omp's own text", ({ error, message }) =>
  Effect.gen(function* () {
    const { counts, start, until } = yield* makeHarness();
    const { finish } = yield* start();
    yield* finish(error);
    const failed = yield* until(({ phase }) => phase === "failed");
    assert.include(failed.message, message);
    assert.notInclude(failed.message, error);
    assert.equal(counts.open, 0);
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.effect("stops omp when a sign-in is cancelled or runs out of time", () =>
  Effect.gen(function* () {
    const { controller, counts, fake, start, until } = yield* makeHarness();
    const { flowId } = yield* start();
    yield* fake.process().emit(ui("open", "open_url", { url: authorizeUrl(LOOPBACK) }));
    yield* until(({ phase }) => phase === "waiting");
    assert.equal((yield* controller.cancel(OWNER, flowId)).phase, "cancelled");
    assert.equal(counts.open, 0);

    yield* start();
    assert.equal(counts.open, 1);
    yield* TestClock.adjust("5 minutes");
    const expired = yield* until(({ phase }) => phase === "failed");
    assert.include(expired.message, "expired");
    assert.equal(counts.open, 0);
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.effect("removes exactly the chosen account, and nothing once its id names another", () =>
  Effect.gen(function* () {
    let stored = [
      { credentialId: 1, label: "work@acme.example", type: "oauth" },
      { credentialId: 2, label: "home@acme.example", type: "oauth" },
    ];
    const { auth, controller, counts, fake, until } = yield* makeHarness(
      ({ id, type, providerId, credentialId }) => {
        const reply = (data: unknown) => ({
          id,
          type: "response",
          command: type,
          success: true,
          data,
        });
        if (type === "get_login_providers")
          return reply({
            providers: [
              { id: "acme", name: "Acme", authenticated: true },
              { id: "acme-long", name: "Acme (1 year)", authenticated: true },
              { id: "idle", name: "Idle", authenticated: false },
            ],
          });
        // Both kinds of Acme sign-in store the same accounts.
        if (type === "get_logout_accounts")
          return reply({ accounts: String(providerId).startsWith("acme") ? stored : [] });
        if (type !== "logout") return undefined;
        stored = stored.filter((account) => account.credentialId !== credentialId);
        return reply({});
      },
    );
    yield* auth.setLogins(
      yield* readOmpLogins({
        request: ({ type, providerId }) =>
          Effect.succeed(
            type === "get_login_providers"
              ? {
                  providers: [
                    { id: "acme", name: "Acme", authenticated: true },
                    { id: "acme-long", name: "Acme (1 year)", authenticated: true },
                  ],
                }
              : { accounts: providerId === undefined ? [] : stored },
          ),
      }),
    );
    const { methods } = yield* until((state) => state.methods?.[0]?.canRemove === true);
    assert.deepEqual(
      methods!.map(({ name, canRemove }) => [name, canRemove ?? false]),
      [
        ["Acme · work@acme.example", true],
        ["Acme · home@acme.example", true],
        ["Acme", false],
        ["Acme (1 year)", false],
      ],
    );

    const after = yield* controller.removeMethod!(methods![1]!.id);
    assert.deepEqual(
      fake.requestsOf("logout").map(({ providerId, credentialId }) => [providerId, credentialId]),
      [["acme", 2]],
    );
    assert.notInclude(
      after.methods!.map(({ name }) => name),
      "Acme · home@acme.example",
    );

    stored = [{ credentialId: 1, label: "someone@acme.example", type: "oauth" }];
    const changed = yield* Effect.flip(controller.removeMethod!(methods![0]!.id));
    assert.include(changed.detail, "nothing was removed");
    assert.lengthOf(fake.requestsOf("logout"), 1);
    assert.deepEqual(counts, { open: 0, changed: 2 });

    const refused = yield* Effect.flip(
      controller.logout(Effect.die("a refused sign-out must not stop running threads")),
    );
    assert.include(refused.detail, "one at a time");
    assert.lengthOf(fake.requestsOf("logout"), 1);
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.effect("reaches providers beyond the list a client accepts by name", () =>
  Effect.gen(function* () {
    const { auth, controller, fake, logins, until } = yield* makeHarness();
    yield* auth.setLogins({
      providers: Array.from({ length: 40 }, (_, index) => ({
        id: `p${index}`,
        name: `Provider ${index}`,
        authenticated: false,
      })),
      accounts: [],
    });
    const { methods } = yield* until((state) => state.methods?.length === 32);
    const { flowId } = yield* controller.start(OWNER, undefined, methods!.at(-1)!.id);
    const { interaction } = yield* until(({ phase }) => phase === "waiting");
    const answer = (provider: string) =>
      controller.respond!(OWNER, {
        instanceId: ProviderInstanceId.make("omp"),
        flowId: flowId!,
        interactionId: interaction!.id,
        response: { type: "credentials", values: { provider } },
      });
    assert.include((yield* Effect.flip(answer("vider 3"))).detail, "Provider 3, Provider 30");
    yield* answer("provider 39");
    yield* Queue.take(logins);
    assert.containSubset(fake.requestsOf("login"), [{ providerId: "p39" }]);
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);
