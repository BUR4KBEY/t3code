// oxlint-disable effecttsgo/global-timers -- The apps run this outside an Effect runtime.
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { RepopassPlatform } from "./direct.ts";
import {
  decisionOf,
  gitHubRepositoryOf,
  isSameRepository,
  jobOf,
  makeEventReader,
  parseBlocked,
  parseErrorMessage,
  parseMachineList,
  parseRecord,
  parseRequestList,
  parseThreads,
  type RepopassAnswerChoice,
  type RepopassMachine,
  type RepopassRecord,
  type RepopassRequest,
} from "./model.ts";

/** Something the owner has to know, for the app to put into words. */
export type RepopassNotice =
  | {
      readonly kind:
        | "unreachable"
        | "unauthorized"
        | "no-storage"
        | "no-root"
        | "answered"
        | "call-failed";
    }
  | { readonly kind: "refused"; readonly message: string | null }
  | { readonly kind: "blocked"; readonly by: "stopped" | "denied"; readonly repo: string };

/** The owner wrote in a thread or started one, himself and in this app. */
export interface OwnerWrote {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
  /** The thread starts with this message, so it is the root of its job. */
  readonly isNew: boolean;
  readonly project: {
    readonly id: string;
    readonly title: string;
    readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
  };
}

/** A project or a thread whose repository isn't the one that this device remembers. */
export interface ProjectQuestion {
  readonly environmentId: string;
  readonly projectId: string;
  readonly projectTitle: string;
  /**
   * The thread that the question is about, or null when it is about the whole project. An agent can
   * move its thread into a project that the owner confirmed, and would get that repository.
   */
  readonly thread: { readonly id: string; readonly title: string } | null;
  readonly repo: string;
  /** Null for a new project, and for a thread that had no repository on GitHub. */
  readonly previous: string | null;
  /** The messages that wait for the answer. They went out already, only repopass doesn't know. */
  readonly wrote: ReadonlyArray<OwnerWrote>;
}

export interface RepopassState {
  readonly status: "loading" | "off" | "on";
  readonly address: string | null;
  readonly link: "connecting" | "live" | "unreachable" | "unauthorized";
  readonly machines: ReadonlyArray<RepopassMachine>;
  /** The questions that wait, oldest first. */
  readonly requests: ReadonlyArray<RepopassRequest>;
  readonly record: RepopassRecord;
  readonly projectQuestions: ReadonlyArray<ProjectQuestion>;
}

const OFF: RepopassState = {
  status: "off",
  address: null,
  link: "connecting",
  machines: [],
  requests: [],
  record: {},
  projectQuestions: [],
};

const RETRY_MS: ReadonlyArray<number> = [2_000, 10_000, 30_000, 60_000];
const RECONNECT_MAX_MS = 60_000;
const MAX_THREADS = 500;

// The IDs come from the T3 server, so a name such as "constructor" must not find anything.
const own = <A>(values: Readonly<Record<string, A>>, key: string): A | undefined =>
  Object.hasOwn(values, key) ? values[key] : undefined;

/**
 * What the app does with repopass: it shows the questions, sends the owner's answers, and names
 * the own repository of a job. Without a platform, as in the web version, it stays off.
 *
 * `ownerWrote` is the only way to name a repository. Call it from the code that runs when the
 * owner presses send, and never because something came from a T3 server.
 */
export function createRepopassController(options: {
  readonly platform: RepopassPlatform | null;
  readonly registry: AtomRegistry.AtomRegistry;
  /** Asks the T3 server for the job of a thread. Null when it gives no answer. */
  readonly rootThread: (ref: {
    readonly environmentId: string;
    readonly threadId: string;
  }) => Promise<{ readonly job: string; readonly title: string } | null>;
  readonly notify: (notice: RepopassNotice) => void;
  readonly retryMs?: ReadonlyArray<number>;
}) {
  const { platform, registry } = options;
  const stateAtom = Atom.make<RepopassState>(
    platform === null ? OFF : { ...OFF, status: "loading" },
  ).pipe(Atom.keepAlive, Atom.withLabel("repopass"));
  const read = () => registry.get(stateAtom);
  const update = (patch: Partial<RepopassState>) =>
    registry.set(stateAtom, { ...read(), ...patch });

  let active = true;
  /** Counts up when the stream must end, so that an old loop stops by itself. */
  let session = 0;
  let stopStream = () => {};
  let wake = () => {};
  let failureShown = false;
  const naming = new Set<string>();
  let threads = new Map<string, string>();
  let savingThreads = Promise.resolve();

  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  const unauthorized = () => {
    session += 1;
    stopStream();
    update({ link: "unauthorized", requests: [] });
  };

  const follow = async (repopass: RepopassPlatform) => {
    session += 1;
    const mine = session;
    stopStream();
    wake();
    let wait = 1_000;
    while (mine === session) {
      // The list may still hold a question whose answer came over the stream before it.
      const answered = new Set<string>();
      const refresh = async () => {
        const [machines, requests] = await Promise.all([
          repopass.call({ method: "GET", path: "/v1/owner/machines" }),
          repopass.call({ method: "GET", path: "/v1/owner/requests?status=waiting" }),
        ]);
        if (mine !== session) return;
        const waiting = requests.status === 200 ? parseRequestList(requests.text) : null;
        if (waiting === null) return stopStream();
        wait = 1_000;
        const known = machines.status === 200 ? parseMachineList(machines.text) : null;
        update({
          link: "live",
          ...(known === null ? {} : { machines: known }),
          requests: waiting
            .filter((request) => request.status === "waiting" && !answered.has(request.id))
            // `filter` returned a new array; Hermes has no `toSorted`.
            .sort((left, right) => left.created_at.localeCompare(right.created_at)),
        });
      };
      const stream = repopass.events(
        makeEventReader({
          ready: () => void refresh(),
          request: (request) => {
            if (mine !== session) return;
            const others = read().requests.filter(({ id }) => id !== request.id);
            if (request.status !== "waiting") answered.add(request.id);
            update({ requests: request.status === "waiting" ? [...others, request] : others });
          },
        }),
      );
      stopStream = stream.stop;
      const status = await stream.ended;
      if (mine !== session) return;
      if (status === 401) return unauthorized();
      update({ link: "unreachable" });
      await pause(wait);
      wait = Math.min(wait * 2, RECONNECT_MAX_MS);
    }
  };

  const save = async (record: RepopassRecord) => {
    update({ record });
    await platform?.writeRecord(JSON.stringify(record));
  };

  const failed = (notice: RepopassNotice) => {
    if (failureShown) return;
    failureShown = true;
    options.notify(notice);
  };

  const nameRepository = async (repopass: RepopassPlatform, wrote: OwnerWrote, repo: string) => {
    const key = JSON.stringify([wrote.environmentId, wrote.threadId, repo.toLowerCase()]);
    if (naming.has(key)) return;
    naming.add(key);
    try {
      for (const delay of [0, ...(options.retryMs ?? RETRY_MS)]) {
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
        // He may have taken it back in the meantime.
        const environment = own(read().record, wrote.environmentId);
        const known = environment && own(environment.projects, wrote.project.id);
        if (!environment || !known?.allowed || !isSameRepository(known.repo, repo)) return;
        const root = wrote.isNew
          ? { job: jobOf(wrote), title: wrote.title }
          : await options.rootThread(wrote);
        if (root === null) {
          failed({ kind: "no-root" });
          continue;
        }
        const label = Array.from(root.title).slice(0, 200).join("");
        const answer = await repopass.call({
          method: "PUT",
          path: `/v1/owner/machines/${environment.machineId}/jobs/${encodeURIComponent(root.job)}`,
          body: { repo, label },
        });
        if (answer.status === 200) {
          failureShown = false;
          const by = parseBlocked(answer.text);
          if (by === "stopped" || by === "denied") options.notify({ kind: "blocked", by, repo });
          return;
        }
        if (answer.status === 401) {
          unauthorized();
          return failed({ kind: "unauthorized" });
        }
        if (answer.status !== 0 && answer.status < 500) {
          return failed({ kind: "refused", message: parseErrorMessage(answer.text) });
        }
        failed({ kind: "unreachable" });
      }
    } finally {
      naming.delete(key);
    }
  };

  const rememberThread = (wrote: OwnerWrote, repo: string) => {
    const key = jobOf(wrote);
    // Last in the order of the map, so that the first is always the one he left longest ago.
    threads.delete(key);
    threads.set(key, repo);
    for (const oldest of threads.keys()) {
      if (threads.size <= MAX_THREADS) break;
      threads.delete(oldest);
    }
    const all = JSON.stringify([...threads]);
    // One after the other, so that an older list can't win. This run knows the thread either way.
    savingThreads = savingThreads.then(() => platform?.writeThreads(all)).catch(() => {});
  };

  const isSameSubject = (left: ProjectQuestion, right: ProjectQuestion) =>
    left.environmentId === right.environmentId &&
    left.thread?.id === right.thread?.id &&
    (left.thread !== null || left.projectId === right.projectId);

  const ask = (wrote: OwnerWrote, about: Pick<ProjectQuestion, "thread" | "repo" | "previous">) => {
    const { projectQuestions } = read();
    const question: ProjectQuestion = {
      environmentId: wrote.environmentId,
      projectId: wrote.project.id,
      projectTitle: wrote.project.title,
      ...about,
      wrote: [wrote],
    };
    const open = projectQuestions.find((other) => isSameSubject(other, question));
    update({
      projectQuestions: [
        ...projectQuestions.filter((other) => other !== open),
        // A yes counts for the name on the screen, so another name starts a new question.
        open && isSameRepository(open.repo, question.repo)
          ? { ...open, wrote: [...open.wrote, wrote] }
          : question,
      ],
    });
  };

  /** The owner confirmed the project's repository. The thread may still come from another one. */
  const nameForThread = (repopass: RepopassPlatform, wrote: OwnerWrote, repo: string) => {
    const before = threads.get(jobOf(wrote)) ?? repo;
    if (!isSameRepository(before, repo)) {
      const thread = { id: wrote.threadId, title: wrote.title };
      return ask(wrote, { thread, repo, previous: before || null });
    }
    rememberThread(wrote, repo);
    void nameRepository(repopass, wrote, repo);
  };

  return {
    stateAtom,

    /** Reads what the device knows and connects. */
    start: async () => {
      if (platform === null) return;
      const [address, record, known] = await Promise.all([
        platform.address(),
        platform.readRecord(),
        platform.readThreads(),
      ]);
      if (address === null) return update({ status: "off" });
      threads = parseThreads(known);
      update({ status: "on", address, record: parseRecord(record) });
      if (active) void follow(platform);
    },

    /** The phone stops the stream of an app in the background. */
    setActive: (next: boolean) => {
      if (active === next) return;
      active = next;
      if (platform === null || read().status !== "on" || read().link === "unauthorized") return;
      if (next) return void follow(platform);
      session += 1;
      stopStream();
      wake();
    },

    /** Null when it worked. */
    connect: async (address: string, token: string): Promise<RepopassNotice | null> => {
      if (platform === null) return { kind: "unreachable" };
      const before = read().address;
      const answer = await platform.connect(address, token);
      if (answer.status === 401) return { kind: "unauthorized" };
      if (answer.status === 507) return { kind: "no-storage" };
      if (answer.status === 0 || answer.status >= 500) return { kind: "unreachable" };
      if (answer.status !== 200) {
        return { kind: "refused", message: parseErrorMessage(answer.text) };
      }
      const connected = await platform.address();
      failureShown = false;
      update({
        status: "on",
        address: connected,
        link: "connecting",
        machines: parseMachineList(answer.text) ?? [],
      });
      // Another server has other machines, so nothing that he confirmed counts there.
      if (before !== connected) await save({});
      void follow(platform);
      return null;
    },

    disconnect: async () => {
      session += 1;
      stopStream();
      wake();
      registry.set(stateAtom, OFF);
      threads.clear();
      await savingThreads;
      await platform?.disconnect();
    },

    setMachine: (environmentId: string, machineId: string | null) => {
      const { [environmentId]: before, ...others } = read().record;
      return save(
        machineId === null
          ? others
          : { ...others, [environmentId]: { machineId, projects: before?.projects ?? {} } },
      );
    },

    /** Keeps exactly the names that the owner saw when he confirmed them. */
    confirmProjects: (
      environmentId: string,
      projects: RepopassRecord[string]["projects"],
    ): Promise<void> => {
      const { record } = read();
      const environment = own(record, environmentId);
      if (!environment) return Promise.resolve();
      return save({
        ...record,
        [environmentId]: { ...environment, projects: { ...environment.projects, ...projects } },
      });
    },

    ownerWrote: (wrote: OwnerWrote): void => {
      const { status, record } = read();
      const environment = own(record, wrote.environmentId);
      const repo = gitHubRepositoryOf(wrote.project.repositoryIdentity);
      if (platform === null || status !== "on" || !environment) return;
      // Also without a repository, or a confirmed one: the thread could move to one that has it.
      if (!threads.has(jobOf(wrote))) rememberThread(wrote, repo ?? "");
      if (repo === null) return;
      const known = own(environment.projects, wrote.project.id);
      if (!known || !isSameRepository(known.repo, repo)) {
        return ask(wrote, { thread: null, repo, previous: known?.repo ?? null });
      }
      if (known.allowed) nameForThread(platform, wrote, repo);
    },

    /** A no to a question about a thread changes nothing, so his next message asks again. */
    answerProject: async (question: ProjectQuestion, allowed: boolean): Promise<void> => {
      const { record, projectQuestions } = read();
      const environment = own(record, question.environmentId);
      update({ projectQuestions: projectQuestions.filter((other) => other !== question) });
      if (platform === null || !environment) return;
      if (question.thread !== null) {
        if (!allowed) return;
        for (const wrote of question.wrote) {
          rememberThread(wrote, question.repo);
          void nameRepository(platform, wrote, question.repo);
        }
        return;
      }
      await save({
        ...record,
        [question.environmentId]: {
          ...environment,
          projects: {
            ...environment.projects,
            [question.projectId]: { repo: question.repo, allowed },
          },
        },
      });
      if (!allowed) return;
      for (const wrote of question.wrote) {
        // His yes covers a thread that had the repository the question named as the one before.
        const before = threads.get(jobOf(wrote));
        if (before && question.previous !== null && isSameRepository(before, question.previous)) {
          rememberThread(wrote, question.repo);
        }
        nameForThread(platform, wrote, question.repo);
      }
    },

    /** Null when the question is closed, also when somebody else answered it. */
    answer: async (
      request: RepopassRequest,
      choice: RepopassAnswerChoice,
    ): Promise<RepopassNotice | null> => {
      if (platform === null) return { kind: "unreachable" };
      const answer = await platform.call({
        method: "POST",
        path: `/v1/owner/requests/${request.id}/decision`,
        body: decisionOf(choice, request),
      });
      if (answer.status === 401) {
        unauthorized();
        return { kind: "unauthorized" };
      }
      const gone = answer.status === 409 || answer.status === 404;
      if (answer.status !== 200 && !gone) {
        return answer.status === 0 || answer.status >= 500
          ? { kind: "unreachable" }
          : { kind: "refused", message: parseErrorMessage(answer.text) };
      }
      update({ requests: read().requests.filter(({ id }) => id !== request.id) });
      if (gone) {
        options.notify({ kind: "answered" });
        // repopass also refuses when the call isn't the one on the screen. Then it waits again.
        void follow(platform);
      }
      if (answer.text.includes('"status":"failed"')) options.notify({ kind: "call-failed" });
      return null;
    },
  };
}
