// oxlint-disable effecttsgo/global-timers -- The apps run this outside an Effect runtime.
/**
 * The owner's calls to repopass, made by an app that holds its own code and its own token. The
 * phone apps use it as it is, and the desktop's main process runs it for its window, so the token
 * never reaches a page. Nothing here may run in the web version or on a T3 server.
 */

/** A place on the device where an app keeps something for itself. */
export interface RepopassStorage {
  readonly get: (key: string) => Promise<string | null>;
  readonly set: (key: string, value: string) => Promise<void>;
  readonly remove: (key: string) => Promise<void>;
}

export interface RepopassCall {
  readonly method: "GET" | "POST" | "PUT";
  readonly path: string;
  readonly body?: Readonly<Record<string, string>> | undefined;
}

/** `status` is 0 when repopass gave no answer. */
export interface RepopassAnswer {
  readonly status: number;
  readonly text: string;
}

/** What the apps need from their platform. The desktop's window reaches it through IPC. */
export interface RepopassPlatform {
  /** The address the device is connected to, or null. */
  readonly address: () => Promise<string | null>;
  /** Checks the token with repopass and keeps both only when it is right. */
  readonly connect: (address: string, token: string) => Promise<RepopassAnswer>;
  readonly disconnect: () => Promise<void>;
  /** What the owner confirmed on this device. */
  readonly readRecord: () => Promise<string | null>;
  readonly writeRecord: (record: string) => Promise<void>;
  /** The repository of each thread that the owner wrote in. */
  readonly readThreads: () => Promise<string | null>;
  readonly writeThreads: (threads: string) => Promise<void>;
  readonly call: (call: RepopassCall) => Promise<RepopassAnswer>;
  /** Passes on the text of the event stream until it ends or `stop` is called. */
  readonly events: (onText: (text: string) => void) => {
    readonly ended: Promise<number>;
    readonly stop: () => void;
  };
}

const REPOPASS_TOKEN_PATTERN = /^rpo_[A-Za-z0-9_-]{8,200}$/;
const CONNECTION_KEY = "t3code.repopass.connection.v1";
const RECORD_KEY = "t3code.repopass.record.v1";
const THREADS_KEY = "t3code.repopass.threads.v1";
const TIMEOUT_MS = 15_000;
/** repopass sends a beat every 25 seconds. */
const SILENCE_MS = 65_000;

/** The calls these apps make. The token can do more, so nothing else goes out. */
const ALLOWED: ReadonlyArray<readonly [RepopassCall["method"], RegExp]> = [
  ["GET", /^\/v1\/owner\/machines$/],
  ["GET", /^\/v1\/owner\/requests\?status=waiting$/],
  ["POST", /^\/v1\/owner\/requests\/[A-Za-z0-9_-]+\/decision$/],
  ["PUT", /^\/v1\/owner\/machines\/[A-Za-z0-9_-]+\/jobs\/[A-Za-z0-9_.!~*'()%-]+$/],
];

/** The origin of an address the token may go to, or null. Plain http only works on this device. */
function repopassOrigin(address: string): string | null {
  const typed = address.trim();
  const url = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`);
  if (url === null || url.username !== "" || url.password !== "") return null;
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") return null;
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  return url.protocol === "https:" || (url.protocol === "http:" && local) ? url.origin : null;
}

interface Connection {
  readonly address: string;
  readonly token: string;
}

function readConnection(text: string | null): Connection | null {
  if (text === null) return null;
  try {
    const { address, token } = JSON.parse(text) as Partial<Connection>;
    return typeof address === "string" &&
      repopassOrigin(address) === address &&
      typeof token === "string" &&
      REPOPASS_TOKEN_PATTERN.test(token)
      ? { address, token }
      : null;
  } catch {
    return null;
  }
}

const NO_ANSWER: RepopassAnswer = { status: 0, text: "" };

type Fetch = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body?: string;
    readonly redirect: "error";
    readonly cache: "no-store";
    readonly credentials: "omit";
    readonly signal: AbortSignal;
  },
) => Promise<Pick<Response, "status" | "text" | "body">>;

export function makeDirectRepopass(options: {
  /** The secure storage of the system. */
  readonly secrets: RepopassStorage;
  /** For the long list of threads, which is no secret. A phone's secure storage is for small values. */
  readonly files: RepopassStorage;
  readonly fetch: Fetch;
}): RepopassPlatform {
  const { secrets, files } = options;
  const connection = async () => readConnection(await secrets.get(CONNECTION_KEY));

  // Errors stay here without their text: a platform may put the request into it, and with it the token.
  const send = (to: Connection, call: RepopassCall, signal: AbortSignal) =>
    options.fetch(`${to.address}${call.path}`, {
      method: call.method,
      headers: {
        authorization: `Bearer ${to.token}`,
        ...(call.body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
      // The token is for this address only.
      redirect: "error",
      cache: "no-store",
      credentials: "omit",
      signal,
    });

  const answer = async (to: Connection, call: RepopassCall): Promise<RepopassAnswer> => {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
    try {
      const response = await send(to, call, abort.signal);
      return { status: response.status, text: await response.text() };
    } catch {
      return NO_ANSWER;
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    address: async () => (await connection())?.address ?? null,
    connect: async (address, token) => {
      const origin = repopassOrigin(address);
      const trimmed = token.trim();
      if (origin === null) return NO_ANSWER;
      if (!REPOPASS_TOKEN_PATTERN.test(trimmed)) return { status: 401, text: "" };
      const next = { address: origin, token: trimmed };
      const result = await answer(next, { method: "GET", path: "/v1/owner/machines" });
      if (result.status !== 200) return result;
      try {
        await secrets.set(CONNECTION_KEY, JSON.stringify(next));
      } catch {
        // The system has no secure storage, so the device stays as it was.
        return { status: 507, text: "" };
      }
      return result;
    },
    disconnect: async () => {
      await secrets.remove(CONNECTION_KEY);
      await secrets.remove(RECORD_KEY);
      await files.remove(THREADS_KEY);
    },
    readRecord: () => secrets.get(RECORD_KEY),
    writeRecord: (record) => secrets.set(RECORD_KEY, record),
    readThreads: () => files.get(THREADS_KEY),
    writeThreads: (threads) => files.set(THREADS_KEY, threads),
    call: async (call) => {
      if (!ALLOWED.some(([method, path]) => method === call.method && path.test(call.path))) {
        return { status: 400, text: "" };
      }
      const to = await connection();
      return to === null ? NO_ANSWER : answer(to, call);
    },
    events: (onText) => {
      const abort = new AbortController();
      const run = async (): Promise<number> => {
        const to = await connection();
        if (to === null || abort.signal.aborted) return 0;
        let silence = setTimeout(() => abort.abort(), SILENCE_MS);
        try {
          const response = await send(
            to,
            { method: "GET", path: "/v1/owner/events" },
            abort.signal,
          );
          if (response.status !== 200 || response.body === null) return response.status;
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          for (;;) {
            const { done, value } = await reader.read();
            if (done || abort.signal.aborted) return 200;
            clearTimeout(silence);
            silence = setTimeout(() => abort.abort(), SILENCE_MS);
            onText(decoder.decode(value, { stream: true }));
          }
        } catch {
          return 0;
        } finally {
          clearTimeout(silence);
        }
      };
      return { ended: run(), stop: () => abort.abort() };
    },
  };
}
