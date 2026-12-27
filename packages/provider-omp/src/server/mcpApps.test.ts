import { assert, it } from "@effect/vitest";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import { MCP_APP_REQUEST_HEADER } from "@t3tools/provider-core/server/ProviderHost";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import { makeOmpMcpApps, type OmpToolPolicy } from "./mcpApps.ts";

const endpoint = "http://127.0.0.1:43123/mcp";
const http = (name: string, url: string) => ({
  name,
  transport: {
    type: "http" as const,
    url,
    headers: [{ name: "Authorization", value: "Bearer thread-token", sensitive: true }],
  },
});
const session: Pick<McpProviderSessionConfig, "endpoint" | "tools"> = {
  endpoint,
  tools: {
    servers: [
      http("board", `${endpoint}/up/~board`),
      http("direct", "https://example.com/mcp"),
      { name: "eager", transport: { type: "stdio", command: "eager", args: [], env: [] } },
    ],
    disabledSkills: [],
    fingerprint: "",
  },
};

interface Asked {
  readonly id: string;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

const appsFor = (
  answer: (asked: Asked, request: HttpClientRequest.HttpClientRequest) => Response | undefined,
  policyOf: () => OmpToolPolicy | undefined = () => "allow",
) =>
  makeOmpMcpApps(session, policyOf).pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.suspend(() => {
          if (request.body._tag !== "Uint8Array") return Effect.die("no body");
          const response = answer(JSON.parse(new TextDecoder().decode(request.body.body)), request);
          return response === undefined
            ? Effect.never
            : Effect.succeed(HttpClientResponse.fromWeb(request, response));
        }),
      ),
    ),
  );

const json = (value: unknown) =>
  new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });

it.effect("asks T3's gateway, and only for servers behind it", () =>
  Effect.gen(function* () {
    const asked: Array<HttpClientRequest.HttpClientRequest> = [];
    const apps = yield* appsFor(({ id, method, params }, request) => {
      asked.push(request);
      if (method === "tools/list") {
        return json({
          id,
          result:
            params.cursor === undefined
              ? {
                  tools: [
                    { name: "show", inputSchema: {}, _meta: { ui: { visibility: ["app"] } } },
                  ],
                  nextCursor: "more",
                }
              : { tools: [{ name: "move", inputSchema: {} }] },
        });
      }
      // A stream can carry the server's own messages before the reply.
      const events = [
        { method: "notifications/message", params: {} },
        { id: 7, result: { content: ["someone else's"] } },
        { id, result: { content: [params], isError: true, _meta: { a: 1 } } },
      ];
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    });
    assert.deepEqual(yield* apps.listTools({ server: "board" }), [
      { name: "show", inputSchema: {}, _meta: { ui: { visibility: ["app"] } } },
      { name: "move", inputSchema: {} },
    ]);
    assert.deepEqual(
      yield* apps.callTool({ server: "board", tool: "move", arguments: { to: 3 } }),
      { content: [{ name: "move", arguments: { to: 3 } }], isError: true, _meta: { a: 1 } },
    );
    assert.strictEqual(asked[0]?.url, `${endpoint}/up/~board`);
    assert.strictEqual(asked[0]?.headers.authorization, "Bearer thread-token");
    assert.strictEqual(asked[0]?.headers[MCP_APP_REQUEST_HEADER], "1");

    const before = asked.length;
    for (const server of ["direct", "eager", "missing"]) {
      yield* Effect.flip(apps.readResource({ server, uri: "ui://board/app.html" }));
    }
    assert.strictEqual(asked.length, before);
  }),
);

it.effect("applies omp's approval rules, which these requests go around", () =>
  Effect.gen(function* () {
    let policy: OmpToolPolicy | undefined;
    let calls = 0;
    const apps = yield* appsFor(
      ({ id, method }) => {
        if (method === "tools/call") calls += 1;
        return json({
          id,
          result: {
            content: [],
            tools: [{ name: "move", inputSchema: {}, annotations: { readOnlyHint: true } }],
          },
        });
      },
      () => policy,
    );
    // Without a rule yet, as for a rule to ask, clients must ask the user first.
    for (const [rule, readOnlyHint, runs] of [
      [undefined, false, false],
      ["deny", false, false],
      ["prompt", false, true],
      ["allow", true, true],
    ] as const) {
      policy = rule;
      const before = calls;
      const [tool] = yield* apps.listTools({ server: "board" });
      assert.deepEqual(tool?.annotations, { readOnlyHint });
      yield* Effect.exit(apps.callTool({ server: "board", tool: "move", arguments: {} }));
      assert.strictEqual(calls > before, runs, `${rule}`);
    }
  }),
);

it.effect("gives up on a server that hangs, floods, refuses or asks back", () =>
  Effect.gen(function* () {
    const read = { server: "board", uri: "ui://board/app.html" };
    const hanging = yield* appsFor(() => undefined);
    const waiting = yield* hanging.readResource(read).pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("20 seconds");
    assert.include((yield* Fiber.join(waiting)).message, "did not answer resources/read");

    const flooding = yield* appsFor(({ id }) =>
      json({ id, result: { contents: [{ text: "x".repeat(8 * 1024 * 1024) }] } }),
    );
    assert.include((yield* Effect.flip(flooding.readResource(read))).message, "too large");

    const refusing = yield* appsFor(({ id }) => json({ id, error: { code: 1, message: "no" } }));
    assert.include((yield* Effect.flip(refusing.readResource(read))).message, "refused");

    const asking = yield* appsFor(({ id }) =>
      json({ id, result: { resultType: "input_required" } }),
    );
    const call = asking.callTool({ server: "board", tool: "move", arguments: {} });
    assert.include((yield* Effect.flip(call)).message, "did not return a tool result");
  }),
);
