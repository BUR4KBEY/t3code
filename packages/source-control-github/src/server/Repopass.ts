import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

/** The only host repopass gives access to. */
export const HOST = "github.com";
/** Agents ask for themselves, with the ID of their own thread. */
const HOLDER = "t3-server";
/** The first list after a start makes repopass look at every repository. */
const TIMEOUT = Duration.seconds(10);
const ASK_AGAIN_MS = 60_000;
/** Under the hour after which repopass ends a pass that nobody asked about, and revokes its token. */
const REFRESH_MS = 30 * 60_000;
const EXPIRY_MARGIN_MS = 5 * 60_000;
const MANUAL_REDIRECT: RequestInit = { redirect: "manual" };

const SECRET = /^[A-Za-z0-9_.-]+$/;

const oneLine = (text: string) => text.replace(/\s+/gu, " ").trim().slice(0, 300);

class RepopassUnavailableError extends Schema.TaggedError<RepopassUnavailableError>()(
  "RepopassUnavailableError",
  {
    server: Schema.String,
    problem: Schema.Literals(["unreachable", "timeout", "answer", "key"]),
    status: Schema.optionalKey(Schema.Int),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.problem) {
      case "unreachable":
      case "timeout":
        return `T3 Code can't reach repopass at ${this.server}${this.problem === "timeout" ? " (no answer in time)" : ""}, so it has no access to GitHub right now. It asks again in a minute.`;
      case "answer":
        return `repopass at ${this.server} sent an answer that T3 Code can't read (HTTP ${this.status}). Check REPOPASS_URL on the server.`;
      case "key":
        return "T3 Code can't read its repopass key. Check REPOPASS_KEY_FILE on the server.";
    }
  }

  get userFacingDetail(): string {
    return this.message;
  }
}

class RepopassRefusedError extends Schema.TaggedError<RepopassRefusedError>()(
  "RepopassRefusedError",
  { code: Schema.String, explanation: Schema.String },
) {
  override get message(): string {
    return `repopass: ${this.explanation}`;
  }

  get userFacingDetail(): string {
    return this.message;
  }
}

class RepopassApprovalRequiredError extends Schema.TaggedError<RepopassApprovalRequiredError>()(
  "RepopassApprovalRequiredError",
  { request: Schema.String, title: Schema.String },
) {
  override get message(): string {
    return `The owner has to approve this in repopass first: ${this.title} (request ${this.request}). Try again after that.`;
  }

  get userFacingDetail(): string {
    return this.message;
  }
}

class RepopassRepositoryRequiredError extends Schema.TaggedError<RepopassRepositoryRequiredError>()(
  "RepopassRepositoryRequiredError",
  { operation: Schema.String },
) {
  override get message(): string {
    return "repopass gives T3 Code access to one existing repository at a time, and this change needs more. Use `repopass request` in a terminal on the server.";
  }

  get userFacingDetail(): string {
    return this.message;
  }
}

const RepopassError = Schema.Union([
  RepopassUnavailableError,
  RepopassRefusedError,
  RepopassApprovalRequiredError,
  RepopassRepositoryRequiredError,
]);
export type RepopassError = typeof RepopassError.Type;
export const isRepopassError = Schema.is(RepopassError);

interface RepopassRead {
  readonly token: Redacted.Redacted<string>;
  /** Whose repositories the token reads. It stays the same when the token is replaced. */
  readonly scope: string;
}

/**
 * Access to github.com from repopass, one repository at a time. Null unless the server has both
 * `REPOPASS_URL` and `REPOPASS_KEY_FILE`.
 */
export const Repopass = Context.Reference<{
  /** The token that reads `owner/name`, or an owner's repositories. Null reads public data. */
  readonly read: (repository: string | null) => Effect.Effect<RepopassRead, RepopassError>;
  /** A pass to change `owner/name`. Ask for each change, because repopass may say no by then. */
  readonly write: (
    repository: string | null,
    operation: string,
  ) => Effect.Effect<Redacted.Redacted<string>, RepopassError>;
  /** GitHub refused this token, so the next read asks for another one. */
  readonly refused: (token: Redacted.Redacted<string>) => Effect.Effect<void>;
} | null>("@t3tools/source-control-github/server/Repopass", { defaultValue: () => null });

/**
 * Kept beside the token and not in the credential: callers pin and hand on credentials in many
 * places, and a token that works only at the repopass server must not go to GitHub from any of them.
 */
const issued = new WeakMap<Redacted.Redacted<string>, { readonly apiHost: string | undefined }>();

/** Whether repopass gave out this token. */
export const isPass = (token: Redacted.Redacted<string>): boolean => issued.has(token);

/** The host that answers this token like GitHub Enterprise, or undefined for GitHub itself. */
export const apiHostOf = (token: Redacted.Redacted<string>): string | undefined =>
  issued.get(token)?.apiHost;

const Token = Schema.String.check(Schema.isPattern(SECRET));
const ApiHost = Schema.optionalKey(
  Schema.String.check(Schema.isPattern(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/i)),
);
const Via = Schema.Literals(["github", "server"]);

const json = <S extends Schema.ConstraintDecoder<unknown>>(schema: S) =>
  Schema.decodeUnknownOption(Schema.fromJsonString(schema));
const decodeList = json(
  Schema.Struct({
    tokens: Schema.Array(
      Schema.Struct({
        owner: Schema.String,
        repos: Schema.Array(Schema.String),
        token: Token,
        token_expires_at: Schema.String,
        via: Via,
        api_host: ApiHost,
      }),
    ),
  }),
);
const decodePublic = json(Schema.Struct({ token: Token, token_expires_at: Schema.String }));
const decodePass = json(Schema.Struct({ token: Token, via: Via, api_host: ApiHost }));
const decodeWaiting = json(
  Schema.Struct({ request: Schema.Struct({ id: Schema.String, title: Schema.String }) }),
);
const decodeError = json(
  Schema.Struct({ error: Schema.Struct({ code: Schema.String, message: Schema.String }) }),
);

interface HeldToken extends RepopassRead {
  readonly owner: string;
  readonly repositories: ReadonlyArray<string>;
  /** Zero once GitHub refused it. */
  readonly expiresAt: number;
}

interface Held {
  readonly askedAt: number;
  readonly afterRefusal: boolean;
  readonly tokens: ReadonlyArray<HeldToken>;
  readonly error: RepopassError | null;
}

/** Keeps the tokens of one call, and the ones it had when repopass can't be reached. */
const makeHeldTokens = Effect.fnUntraced(function* (
  ask: Effect.Effect<ReadonlyArray<HeldToken>, RepopassError>,
) {
  const gate = yield* Semaphore.make(1);
  let held: Held = { askedAt: -Infinity, afterRefusal: false, tokens: [], error: null };
  return {
    /** Asks at most once a minute for whatever reason. Only a first refused token doesn't wait. */
    get: (lacks: (tokens: ReadonlyArray<HeldToken>) => boolean) =>
      gate.withPermit(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const age = now - held.askedAt;
          const refused = held.tokens.some(({ expiresAt }) => expiresAt === 0);
          const due =
            (refused && !held.afterRefusal) ||
            (age >= ASK_AGAIN_MS &&
              (held.error !== null ||
                age >= REFRESH_MS ||
                held.tokens.some(({ expiresAt }) => expiresAt - now < EXPIRY_MARGIN_MS) ||
                lacks(held.tokens)));
          if (due) {
            const answer = yield* Effect.result(ask);
            held = {
              askedAt: now,
              afterRefusal: refused,
              tokens: Result.isSuccess(answer) ? answer.success : held.tokens,
              error: Result.isSuccess(answer) ? null : answer.failure,
            };
          }
          return { ...held, now };
        }),
      ),
    refused: (token: Redacted.Redacted<string>) =>
      Effect.sync(() => {
        held = {
          ...held,
          tokens: held.tokens.map((own) => (own.token === token ? { ...own, expiresAt: 0 } : own)),
        };
      }),
  };
});

const make = Effect.gen(function* () {
  const environment = yield* HostProcess.Environment;
  const url = environment.REPOPASS_URL?.trim();
  const keyFile = environment.REPOPASS_KEY_FILE?.trim();
  if (!url || !keyFile) return null;
  const fileSystem = yield* FileSystem.FileSystem;
  const httpClient = yield* HttpClient.HttpClient;
  const server = URL.parse(url)?.host || "REPOPASS_URL";

  const call = Effect.fn("Repopass.call")(function* <A>(
    path: string,
    body: Readonly<Record<string, string>>,
    decode: (text: string) => Option.Option<A>,
  ) {
    yield* Effect.annotateCurrentSpan({ "url.path": path });
    // Read each time, so that a new key needs no restart.
    const key = yield* fileSystem.readFileString(keyFile).pipe(
      Effect.map((text) => text.trim()),
      Effect.mapError((cause) => new RepopassUnavailableError({ server, problem: "key", cause })),
    );
    if (!SECRET.test(key)) return yield* new RepopassUnavailableError({ server, problem: "key" });
    const { status, text } = yield* httpClient
      .execute(
        HttpClientRequest.post(`${url.replace(/\/+$/, "")}${path}`).pipe(
          HttpClientRequest.bearerToken(key),
          HttpClientRequest.bodyJsonUnsafe({ holder: HOLDER, ...body }),
        ),
      )
      .pipe(
        Effect.flatMap((response) =>
          Effect.map(response.text, (text) => ({ status: response.status, text })),
        ),
        Effect.provideService(FetchHttpClient.RequestInit, MANUAL_REDIRECT),
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        Effect.mapError(
          ({ reason }) =>
            new RepopassUnavailableError({
              server,
              problem: "unreachable",
              // The error around it holds the request, and with it the key.
              ...(reason.cause === undefined ? {} : { cause: reason.cause }),
            }),
        ),
        Effect.timeoutOrElse({
          duration: TIMEOUT,
          orElse: () => Effect.fail(new RepopassUnavailableError({ server, problem: "timeout" })),
        }),
      );
    if (status === 202) {
      const waiting = decodeWaiting(text);
      if (Option.isSome(waiting)) {
        const { id, title } = waiting.value.request;
        return yield* new RepopassApprovalRequiredError({
          request: oneLine(id),
          title: oneLine(title),
        });
      }
    }
    if (status === 200) {
      const answer = decode(text);
      if (Option.isSome(answer)) return answer.value;
    }
    const refusal = status >= 400 ? decodeError(text) : Option.none();
    if (Option.isSome(refusal)) {
      const { code, message } = refusal.value.error;
      return yield* new RepopassRefusedError({
        code: oneLine(code),
        explanation: oneLine(message),
      });
    }
    // Without a cause: what didn't decode can hold a token. A proxy answers 5xx for a server that is gone.
    return yield* new RepopassUnavailableError({
      server,
      problem: status >= 500 ? "unreachable" : "answer",
      status,
    });
  });

  const issue = (answer: {
    readonly token: string;
    readonly via?: typeof Via.Type;
    readonly api_host?: string;
  }) => {
    const token = Redacted.make(answer.token, { label: "repopass" });
    issued.set(token, {
      apiHost: answer.via === "server" ? (answer.api_host ?? server) : undefined,
    });
    return token;
  };

  const listed = yield* makeHeldTokens(
    call("/v1/passes/list", { reason: "T3 Code: lists and pages" }, decodeList).pipe(
      Effect.map(({ tokens }) =>
        tokens.map((answer): HeldToken => {
          const owner = answer.owner.toLowerCase();
          const repositories = answer.repos.map((name) => name.toLowerCase());
          return {
            token: issue(answer),
            scope: answer.via === "server" ? repositories.join(",") : owner,
            owner,
            repositories,
            expiresAt: Date.parse(answer.token_expires_at),
          };
        }),
      ),
    ),
  );
  const open = yield* makeHeldTokens(
    call("/v1/passes/public", { reason: "T3 Code: public data" }, decodePublic).pipe(
      Effect.map((answer): ReadonlyArray<HeldToken> => [
        {
          token: issue(answer),
          scope: "",
          owner: "",
          repositories: [],
          expiresAt: Date.parse(answer.token_expires_at),
        },
      ]),
    ),
  );

  return {
    read: Effect.fn("Repopass.read")(function* (repository: string | null) {
      if (repository !== null) {
        const wanted = repository.trim().toLowerCase();
        const [owner] = wanted.split("/");
        const reads = (token: HeldToken) => token.repositories.includes(wanted);
        const { tokens, error, now } = yield* listed.get(
          (tokens) => wanted !== owner && !tokens.some(reads),
        );
        const found =
          tokens.find(reads) ??
          tokens.find((token) => token.owner === owner && apiHostOf(token.token) === undefined);
        if (found !== undefined && (error === null || found.expiresAt > now)) return found;
        // A repository that was never on the list can still be public.
        if (error !== null && (found !== undefined || tokens.length === 0)) return yield* error;
      }
      const { tokens, error, now } = yield* open.get(() => false);
      const [token] = tokens;
      if (token !== undefined && (error === null || token.expiresAt > now)) return token;
      return yield* error ?? new RepopassUnavailableError({ server, problem: "unreachable" });
    }),
    write: Effect.fn("Repopass.write")(function* (repository: string | null, operation: string) {
      if (repository === null || !repository.includes("/")) {
        return yield* new RepopassRepositoryRequiredError({ operation });
      }
      const body = { repo: repository.trim(), access: "write", reason: `T3 Code: ${operation}` };
      return issue(yield* call("/v1/passes", body, decodePass));
    }),
    refused: (token: Redacted.Redacted<string>) =>
      Effect.andThen(listed.refused(token), open.refused(token)),
  };
});

export const layer = Layer.effect(Repopass, make);
