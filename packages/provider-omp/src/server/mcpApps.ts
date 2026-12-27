import { mcpServerVariableRecord } from "@t3tools/contracts/agentTools";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import * as Adapter from "@t3tools/provider-core/server/ProviderAdapter";
import { MCP_APP_REQUEST_HEADER } from "@t3tools/provider-core/server/ProviderHost";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Sse from "effect/encoding/Sse";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { field, str } from "./rpc.ts";

const READ_TIMEOUT = "20 seconds";
/** omp gives its own MCP tool calls as long. */
const CALL_TIMEOUT = "10 minutes";
/** Room for the largest app document as base64. */
const MAX_REPLY_BYTES = 8 * 1024 * 1024;
const MAX_TOOL_PAGES = 20;

const Json = Schema.fromJsonString(Schema.Unknown);
const encode = Schema.encodeSync(Json);
const decode = Schema.decodeUnknownOption(Json);

const failure = (detail: string, cause?: unknown) =>
  new Adapter.ProviderAdapterProtocolError({
    driver: ProviderDriverKind.make("omp"),
    detail,
    ...(cause === undefined ? {} : { cause }),
  });

/**
 * MCP requests for app panels, sent past omp: its RPC shows neither a tool's app nor a way to call
 * a tool. T3's gateway puts them on the session omp uses, so only servers omp reaches through the
 * gateway can serve a panel.
 */
export const makeOmpMcpApps = Effect.fn("Omp.makeMcpApps")(function* (
  session: Pick<McpProviderSessionConfig, "endpoint" | "tools">,
) {
  const http = yield* HttpClient.HttpClient;

  const send = Effect.fnUntraced(
    function* (server: string, method: string, params: Record<string, unknown>) {
      const transport = session.tools?.servers.find(({ name }) => name === server)?.transport;
      if (transport?.type !== "http" || !transport.url.startsWith(`${session.endpoint}/up/`)) {
        return yield* failure("This MCP server is not reached through T3 Code");
      }
      // The agent numbers its own requests on this session, so an app's need ids it never uses.
      const id = `t3-app:${yield* randomUuidV4}`;
      const response = yield* http.execute(
        HttpClientRequest.post(transport.url).pipe(
          HttpClientRequest.setHeaders({
            ...mcpServerVariableRecord(transport.headers),
            accept: "application/json, text/event-stream",
            [MCP_APP_REQUEST_HEADER]: "1",
          }),
          HttpClientRequest.bodyText(
            encode({ jsonrpc: "2.0", id, method, params }),
            "application/json",
          ),
        ),
      );
      if (response.status !== 200) {
        return yield* failure(`The MCP gateway answered ${method} with ${response.status}`);
      }
      const text = response.stream.pipe(
        Stream.mapError((cause) => failure("The MCP server's reply broke off", cause)),
        Stream.limitBytes(MAX_REPLY_BYTES, () =>
          Stream.fail(failure("The MCP server's reply is too large")),
        ),
        Stream.decodeText,
      );
      const isReply = (message: unknown) => field(message, "id") === id;
      // A stream can carry the server's own messages before the reply.
      const reply = response.headers["content-type"]?.startsWith("text/event-stream")
        ? yield* text.pipe(
            Stream.pipeThroughChannel(Sse.decode()),
            Stream.map(({ data }) => Option.getOrUndefined(decode(data))),
            Stream.filter(isReply),
            Stream.runHead,
          )
        : Option.filter(decode(yield* Stream.mkString(text)), isReply);
      const message = Option.getOrUndefined(reply);
      const result = field(message, "result");
      if (!Predicate.isObject(result)) {
        return yield* failure(`The MCP server refused ${method}`, field(message, "error"));
      }
      return result;
    },
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
  );
  const request = (...input: Parameters<typeof send>) => {
    const [, method] = input;
    return send(...input).pipe(
      Effect.timeout(method === "tools/call" ? CALL_TIMEOUT : READ_TIMEOUT),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterProtocolError"
          ? cause
          : failure(`The MCP server did not answer ${method}`, cause),
      ),
    );
  };

  return {
    listTools: Effect.fn("Omp.listMcpTools")(function* ({ server }: { readonly server: string }) {
      const tools: Array<Adapter.ProviderAdapterMcpTool> = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
        const result = yield* request(server, "tools/list", cursor === undefined ? {} : { cursor });
        const listed = field(result, "tools");
        for (const tool of Array.isArray(listed) ? listed : []) {
          const name = str(tool, "name");
          if (name === undefined || !Predicate.isObject(tool)) continue;
          tools.push({ ...tool, name, inputSchema: field(tool, "inputSchema") });
        }
        cursor = str(result, "nextCursor");
        if (cursor === undefined) break;
      }
      return tools;
    }),
    callTool: Effect.fn("Omp.callMcpTool")(function* (call: {
      readonly server: string;
      readonly tool: string;
      readonly arguments: Record<string, unknown>;
    }) {
      const result = yield* request(call.server, "tools/call", {
        name: call.tool,
        arguments: call.arguments,
      });
      const { content, structuredContent, isError, _meta } = result;
      // A server can also answer with a question for the user, which no one here could be asked.
      if (!Array.isArray(content)) {
        return yield* failure("The MCP server did not return a tool result");
      }
      return {
        content,
        ...(structuredContent === undefined ? {} : { structuredContent }),
        ...(isError === true ? { isError } : {}),
        ...(_meta === undefined ? {} : { _meta }),
      };
    }),
    readResource: Effect.fn("Omp.readMcpResource")(function* ({
      server,
      uri,
    }: {
      readonly server: string;
      readonly uri: string;
    }) {
      const contents = field(yield* request(server, "resources/read", { uri }), "contents");
      if (!Array.isArray(contents)) {
        return yield* failure("The MCP server did not return the resource");
      }
      return { contents };
    }),
  } satisfies Adapter.ProviderAdapterMcpApps;
});
