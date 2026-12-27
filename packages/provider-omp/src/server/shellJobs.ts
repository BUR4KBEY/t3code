import * as Schema from "effect/Schema";

/** The status line entry that carries the commands an agent started with `&`. */
export const OMP_SHELL_JOBS_STATUS_KEY = "t3-shell-jobs";

/** Entries of job id and omp's label, as one list of all that still run. */
export const decodeOmpShellJobs = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))),
);

/**
 * Part of T3's extension. omp names these commands once, in the result of the call that started them,
 * and no frame says when one ends. Its job list does, and also has those that a background job or a
 * finished subagent left behind. A build of omp without that list shows none, rather than one that
 * never ends.
 */
export const SHELL_JOBS_SOURCE = `
function watchShellJobs(pi) {
  let unwatch;
  pi.on("session_start", (_event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    const jobs = pi.pi.AgentRegistry?.global().get(ctx.agent.id)?.session?.asyncJobManager;
    let published;
    unwatch?.();
    unwatch = jobs?.onJobsChanged?.(() => {
      // Runs inside omp's own bookkeeping, which an error would break.
      try {
        const text = JSON.stringify(
          jobs
            .getRunningJobs({ ownerId: ctx.agent.id })
            .filter(({ origin }) => origin === "shellChild")
            .map(({ id, label }) => [id, label]),
        );
        if (text === published) return;
        ctx.ui.setStatus(${JSON.stringify(OMP_SHELL_JOBS_STATUS_KEY)}, text);
        published = text;
      } catch {}
    });
  });
  pi.on("session_shutdown", (_event, ctx) => {
    if (ctx.agent.kind === "main") unwatch?.();
  });
  // A subagent that finishes hands its commands on. When one is stopped, omp lets them run on out of
  // its reach, right after this event.
  pi.on("turn_end", (_event, ctx) => {
    if (ctx.agent.kind !== "sub") return;
    if (pi.pi.AgentRegistry?.global().get(ctx.agent.id)?.status !== "aborted") return;
    for (const { id } of ctx.getAsyncJobSnapshot()?.running ?? []) ctx.cancelAsyncJob(id);
  });
}
`;
