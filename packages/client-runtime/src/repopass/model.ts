import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const text = Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed("")));
const sentences = Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([])));

/** One call of GitHub's REST API that repopass makes after an approval. */
const RepopassGitHubCall = Schema.Struct({
  method: Schema.String,
  path: Schema.String,
  body: Schema.optionalKey(Schema.Unknown),
});
export type RepopassGitHubCall = typeof RepopassGitHubCall.Type;

/** A question for the owner, as `docs/api.md` of repopass describes it. */
const RepopassRequest = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/)),
  kind: Schema.Literals(["repo", "extend", "call"]),
  status: Schema.String,
  machine: text,
  holder: text,
  group: text,
  label: text,
  task: text,
  repo: text,
  title: text,
  reason: text,
  call: Schema.NullOr(RepopassGitHubCall),
  created_at: text,
  expires_at: text,
  /** repopass's own judgment. Without one, a call counts as dangerous. */
  danger: Schema.optionalKey(Schema.Boolean),
  /** Every change of a call that makes several. The title then names only the first. */
  changes: sentences,
  /** What repopass doesn't know about the call. */
  warnings: sentences,
  hash: text,
  /** How many other repositories the answer "group" would extend. */
  others: Schema.Int.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  at_limit: text,
});
export type RepopassRequest = typeof RepopassRequest.Type;

const RepopassMachine = Schema.Struct({ id: Schema.String, name: Schema.String });
export type RepopassMachine = typeof RepopassMachine.Type;

const json = <S extends Schema.ConstraintDecoder<unknown>>(schema: S) =>
  Schema.decodeUnknownOption(Schema.fromJsonString(schema));

const decodeRequest = Schema.decodeUnknownOption(RepopassRequest);
const decodeEvent = json(Schema.Unknown);
const decodeRequests = json(Schema.Struct({ requests: Schema.Array(Schema.Unknown) }));
const decodeMachines = json(Schema.Struct({ machines: Schema.Array(RepopassMachine) }));
const decodeError = json(Schema.Struct({ error: Schema.Struct({ message: Schema.String }) }));
const decodeJob = json(Schema.Struct({ job: Schema.Struct({ blocked: text }) }));

function toRequest(value: unknown): RepopassRequest | null {
  const request = Option.getOrNull(decodeRequest(value));
  // A call that can't be shown exactly must not be answered here.
  return request?.kind === "call" && request.call === null ? null : request;
}

/** Leaves out a question that this version can't show. Null when the answer isn't a list. */
export const parseRequestList = (answer: string): ReadonlyArray<RepopassRequest> | null =>
  Option.match(decodeRequests(answer), {
    onNone: () => null,
    onSome: ({ requests }) => requests.map(toRequest).filter((request) => request !== null),
  });

export const parseMachineList = (answer: string): ReadonlyArray<RepopassMachine> | null =>
  Option.getOrNull(decodeMachines(answer))?.machines ?? null;

/** What repopass says about a refused call, in plain words, or null. */
export function parseErrorMessage(answer: string): string | null {
  const message = Option.getOrNull(decodeError(answer))?.error.message;
  return message === undefined ? null : visibleText(message);
}

/** Why the owner's own stop or "no" still counts after naming a repository. */
export const parseBlocked = (answer: string): string =>
  Option.getOrNull(decodeJob(answer))?.job.blocked ?? "";

/** Reads a stream of server-sent events. Feed it each piece of text as it comes. */
export function makeEventReader(on: {
  readonly ready: () => void;
  readonly request: (request: RepopassRequest) => void;
}): (text: string) => void {
  let rest = "";
  return (text) => {
    const blocks = (rest + text).split("\n\n");
    rest = blocks.pop() ?? "";
    for (const block of blocks) {
      if (block === ": ready") on.ready();
      const lines = block.split("\n");
      if (!lines.includes("event: request")) continue;
      const data = lines.find((line) => line.startsWith("data: "));
      const request =
        data === undefined
          ? null
          : toRequest(Option.getOrNull(decodeEvent(data.slice("data: ".length))));
      if (request !== null) on.request(request);
    }
  };
}

const HIDDEN = /[^\p{L}\p{M}\p{N}\p{P}\p{S} \n]/gu;

/**
 * Shows signs that a screen would hide or that turn the direction of the text, as the page of
 * repopass does, so an agent can't make one text look like another.
 */
export const visibleText = (text: string): string =>
  text.replace(
    HIDDEN,
    (sign) => `[U+${sign.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}]`,
  );

/** The exact call as the owner has to read it. */
export const visibleCall = (call: RepopassGitHubCall): string =>
  visibleText(
    `${call.method} ${call.path}${call.body == null ? "" : `\n\n${JSON.stringify(call.body, null, 2)}`}`,
  );

export const isDangerous = (request: Pick<RepopassRequest, "kind" | "danger" | "warnings">) =>
  request.kind === "call" && (request.danger !== false || request.warnings.length > 0);

export type RepopassAnswerChoice = "deny" | "once" | "always" | "task" | "group";

/** The answers that `docs/api.md` allows for a request, the yes for this job first. */
export function answersOf(
  request: Pick<RepopassRequest, "kind" | "task" | "others">,
): ReadonlyArray<RepopassAnswerChoice> {
  if (request.kind === "repo") {
    return request.task === "" ? ["once", "always", "deny"] : ["once", "task", "always", "deny"];
  }
  return request.kind === "extend" && request.others > 0
    ? ["once", "group", "deny"]
    : ["once", "deny"];
}

/** The hash stands for the call on the screen, so repopass runs no other one. */
export const decisionOf = (choice: RepopassAnswerChoice, { hash }: Pick<RepopassRequest, "hash">) =>
  choice === "deny"
    ? { decision: "deny", scope: "once", hash }
    : { decision: "approve", scope: choice, hash };

/** The name of a job, as the T3 server gives it to its agents. */
export const jobOf = (ref: { readonly environmentId: string; readonly threadId: string }) =>
  `${ref.environmentId}/${ref.threadId}`;

/** Whether a question belongs to a thread: its own agent asks, or a worker of its job. */
export const isQuestionOfThread = (
  request: Pick<RepopassRequest, "holder" | "group">,
  ref: { readonly environmentId: string; readonly threadId: string },
) => request.holder === ref.threadId || request.group === jobOf(ref);

const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}\/[A-Za-z0-9._-]{1,100}$/;
const GITHUB = "github.com/";

/**
 * The repository on github.com that a project's agents push to, or null. In a fork that is
 * `origin` and not `upstream`, which T3 Code otherwise names first.
 */
export function gitHubRepositoryOf(
  identity: Pick<RepositoryIdentity, "canonicalKey" | "displayName" | "origin"> | null | undefined,
): string | null {
  const own = identity?.origin ?? identity;
  if (!own || !own.canonicalKey.toLowerCase().startsWith(GITHUB)) return null;
  const path = own.canonicalKey.slice(GITHUB.length);
  // The key has no capitals. The name for people has them, but only the key counts.
  const shown = own.displayName?.toLowerCase() === path.toLowerCase() ? own.displayName : path;
  return REPOSITORY.test(shown) ? shown : null;
}

export const isSameRepository = (left: string, right: string) =>
  left.toLowerCase() === right.toLowerCase();

/** The machine with the name of the environment, for the owner to confirm. */
export function suggestMachine(
  machines: ReadonlyArray<RepopassMachine>,
  environmentLabel: string,
): RepopassMachine | null {
  const wanted = environmentLabel.trim().toLowerCase();
  const same = machines.filter((machine) => machine.name.trim().toLowerCase() === wanted);
  return same.length === 1 ? same[0]! : null;
}

/** A project's repository as the owner saw it last, and whether its threads may work in it. */
const ConfirmedRepository = Schema.Struct({ repo: Schema.String, allowed: Schema.Boolean });

/** What the owner confirmed on this device, by environment and then by project. */
const RepopassRecord = Schema.Record(
  Schema.String,
  Schema.Struct({
    machineId: Schema.String,
    projects: Schema.Record(Schema.String, ConfirmedRepository),
  }),
);
export type RepopassRecord = typeof RepopassRecord.Type;

/** A record that can't be read counts as empty, so the app asks again. */
export const parseRecord = (stored: string | null): RepopassRecord =>
  stored === null ? {} : Option.getOrElse(json(RepopassRecord)(stored), () => ({}));

const ThreadRepositories = Schema.Array(Schema.Tuple([Schema.String, Schema.String]));

/** The repository of each thread that the owner wrote in, by `jobOf`, latest last. "" is none. */
export const parseThreads = (stored: string | null): Map<string, string> =>
  new Map(stored === null ? [] : Option.getOrElse(json(ThreadRepositories)(stored), () => []));

/** The T3 environments that the owner said are this machine. */
export const environmentsOfMachine = (
  state: { readonly record: RepopassRecord; readonly machines: ReadonlyArray<RepopassMachine> },
  machineName: string,
): ReadonlyArray<string> =>
  Object.keys(state.record).filter((environmentId) =>
    state.machines.some(
      ({ id, name }) => id === state.record[environmentId]!.machineId && name === machineName,
    ),
  );

export interface ProjectRow {
  readonly projectId: string;
  readonly title: string;
  readonly repo: string;
  /** The name that he confirmed before, if it was another one. */
  readonly previous: string | null;
  readonly confirmed: boolean;
  readonly allowed: boolean;
}

/** The list that the owner confirms. Only a name that he never saw under another one starts as a yes. */
export function projectRowsOf(
  environment: RepopassRecord[string],
  projects: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
  }>,
): ReadonlyArray<ProjectRow> {
  return projects.flatMap(({ id, title, repositoryIdentity }) => {
    const repo = gitHubRepositoryOf(repositoryIdentity);
    if (repo === null) return [];
    const known = Object.hasOwn(environment.projects, id) ? environment.projects[id] : undefined;
    const confirmed = known !== undefined && isSameRepository(known.repo, repo);
    return [
      {
        projectId: id,
        title,
        repo,
        previous: known && !confirmed ? known.repo : null,
        confirmed,
        allowed: confirmed ? known.allowed : known === undefined,
      },
    ];
  });
}
