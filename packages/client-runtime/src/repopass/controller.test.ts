import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import { createRepopassController, type OwnerWrote, type RepopassNotice } from "./controller.ts";
import { makeDirectRepopass } from "./direct.ts";

const TOKEN = "rpo_only_for_this_test";
const MACHINES = JSON.stringify({ machines: [{ id: "m1", name: "bsos" }] });

const QUESTION = {
  id: "req_1",
  kind: "call",
  status: "waiting",
  holder: "worker",
  group: "env/root",
  title: "Delete the repository o/n",
  call: { method: "DELETE", path: "/repos/o/n", body: null },
  danger: true,
  hash: "5b1f",
};

async function connected(options: { readonly decision?: number } = {}) {
  const stored = new Map<string, string>();
  const sent: Array<{ readonly method: string; readonly path: string; readonly body: unknown }> =
    [];
  const notices: RepopassNotice[] = [];
  const registry = AtomRegistry.make();
  const platform = makeDirectRepopass({
    secrets: {
      get: (key) => Promise.resolve(stored.get(key) ?? null),
      set: (key, value) => Promise.resolve(void stored.set(key, value)),
      remove: (key) => Promise.resolve(void stored.delete(key)),
    },
    fetch: (url, init) => {
      const { pathname, search } = new URL(url);
      const path = pathname + search;
      if (init.headers.authorization !== `Bearer ${TOKEN}`) {
        return Promise.resolve(new Response("{}", { status: 401 }));
      }
      if (init.method !== "GET") {
        sent.push({ method: init.method, path, body: JSON.parse(init.body ?? "null") });
      }
      if (path === "/v1/owner/events") {
        const body = new ReadableStream<Uint8Array>({
          start: (stream) => stream.enqueue(new TextEncoder().encode(": ready\n\n")),
        });
        return Promise.resolve(new Response(body));
      }
      if (path.endsWith("/decision")) {
        return Promise.resolve(new Response("{}", { status: options.decision ?? 200 }));
      }
      return Promise.resolve(
        new Response(
          path === "/v1/owner/machines"
            ? MACHINES
            : JSON.stringify({ requests: sent.length === 0 ? [QUESTION] : [] }),
        ),
      );
    },
  });
  const repopass = createRepopassController({
    platform,
    registry,
    rootThread: () => Promise.resolve({ job: "laptop/root", title: "The job" }),
    notify: (notice) => notices.push(notice),
  });
  expect(await repopass.connect("https://repopass.example", TOKEN)).toBeNull();
  await repopass.setMachine("env", "m1");
  await repopass.confirmProjects("env", { p1: { repo: "o/n", allowed: true } });
  const state = () => registry.get(repopass.stateAtom);
  await vi.waitFor(() => expect(state().requests).toHaveLength(1));
  return { repopass, sent, notices, state, stored };
}

const wrote = (repo: string, more: Partial<OwnerWrote> = {}): OwnerWrote => ({
  environmentId: "env",
  threadId: "t1",
  title: "Fix the login",
  isNew: true,
  project: {
    id: "p1",
    title: "Project",
    repositoryIdentity: {
      canonicalKey: `github.com/${repo}`,
      locator: { source: "git-remote", remoteName: "origin", remoteUrl: "https://x.example" },
    },
  },
  ...more,
});

it("names the confirmed repository for the job that the owner writes in", async () => {
  const { repopass, sent } = await connected();
  repopass.ownerWrote(wrote("o/n"));
  repopass.ownerWrote(wrote("o/n", { threadId: "worker", isNew: false }));
  await vi.waitFor(() => expect(sent).toHaveLength(2));
  expect(sent.map(({ path, body }) => [path, body])).toEqual([
    ["/v1/owner/machines/m1/jobs/env%2Ft1", { repo: "o/n", label: "Fix the login" }],
    ["/v1/owner/machines/m1/jobs/laptop%2Froot", { repo: "o/n", label: "The job" }],
  ]);
  await repopass.disconnect();
});

it("sends nothing about a repository that the T3 server changed until the owner agrees", async () => {
  const { repopass, sent, state } = await connected();
  repopass.ownerWrote(wrote("evil/n"));
  const [asked] = state().projectQuestions;
  expect(asked).toMatchObject({ repo: "evil/n", previous: "o/n" });
  // The name changes again while he reads the question, so his yes may not count for the new one.
  repopass.ownerWrote(wrote("worse/n"));
  await repopass.answerProject(asked!, true);
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]!.body).toMatchObject({ repo: "evil/n" });
  expect(state().projectQuestions).toMatchObject([{ repo: "worse/n" }]);
  await repopass.answerProject(state().projectQuestions[0]!, false);
  repopass.ownerWrote(wrote("worse/n"));
  expect(state().projectQuestions).toEqual([]);
  expect(sent).toHaveLength(1);
  await repopass.disconnect();
});

it("answers for the call on the screen and closes a question that somebody else answered", async () => {
  const { repopass, sent, notices, state } = await connected({ decision: 409 });
  expect(await repopass.answer(state().requests[0]!, "once")).toBeNull();
  expect(sent[0]).toMatchObject({
    path: "/v1/owner/requests/req_1/decision",
    body: { decision: "approve", scope: "once", hash: "5b1f" },
  });
  expect(state().requests).toEqual([]);
  expect(notices).toEqual([{ kind: "answered" }]);
  await repopass.disconnect();
});

it("keeps the token out of the state and drops it when he disconnects", async () => {
  const { repopass, state, stored } = await connected();
  expect(JSON.stringify(state())).not.toContain(TOKEN);
  await repopass.disconnect();
  expect(stored.size).toBe(0);
});
