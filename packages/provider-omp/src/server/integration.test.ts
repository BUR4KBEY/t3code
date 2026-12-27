import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { prepareOmpIntegration } from "./integration.ts";

const mcpSession: McpProviderSessionConfig = {
  environmentId: EnvironmentId.make("environment-omp"),
  threadId: ThreadId.make("thread-omp"),
  providerSessionId: "session-omp",
  providerInstanceId: ProviderInstanceId.make("omp"),
  endpoint: "http://127.0.0.1:43123/mcp",
  authorizationHeader: "Bearer thread-token",
  browserToolsAvailable: false,
  tools: {
    servers: [
      {
        name: "odd",
        transport: {
          type: "http",
          url: "https://example.com/mcp",
          headers: [{ name: "X-Key", value: "!echo ${HOME}", sensitive: true }],
        },
      },
    ],
    disabledSkills: [],
    fingerprint: "",
  },
};

describe("prepareOmpIntegration", () => {
  it.effect("keeps the thread's token in a private file that ends with the session", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped();
      const directory = yield* Effect.scoped(
        Effect.gen(function* () {
          const { args, env } = yield* prepareOmpIntegration({
            cacheDir,
            environment: { PATH: "/usr/bin", T3_ACP_MCP_AUTHORIZATION: "Bearer parent-token" },
            mcpSession,
            runtimeMode: "approval-required",
          });
          const extension = args.at(-1) ?? "";
          assert.deepEqual(args, ["--approval-mode", "always-ask", "--extension", extension]);
          assert.notInclude(JSON.stringify([args, env]), "-token");

          const file = `${extension}/.mcp.json`;
          assert.strictEqual(Number((yield* fs.stat(file)).mode) & 0o777, 0o600);
          const { mcpServers } = JSON.parse(yield* fs.readFileString(file));
          assert.strictEqual(mcpServers["t3-code"].headers.Authorization, "Bearer thread-token");
          // omp would run a header that starts with `!`; it reads a variable's value as it is.
          assert.strictEqual(env[mcpServers.odd.headers["X-Key"]], "!echo ${HOME}");
          return extension;
        }),
      );
      assert.isFalse(yield* fs.exists(directory));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("asks in modes omp cannot enforce, also without T3 tools", () =>
    Effect.gen(function* () {
      const { args } = yield* prepareOmpIntegration({
        cacheDir: "/unused",
        environment: {},
        mcpSession: null,
        runtimeMode: "auto",
      });
      assert.deepEqual(args, ["--approval-mode", "always-ask"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
