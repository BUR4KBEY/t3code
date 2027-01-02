import { useAtomValue } from "@effect/atom-react";
import type { RepopassNotice } from "@t3tools/client-runtime/repopass/controller";
import { repopassAnswerLabel, repopassNoticeText } from "@t3tools/client-runtime/repopass/copy";
import {
  answersOf,
  environmentsOfMachine,
  isDangerous,
  type RepopassAnswerChoice,
  type RepopassRequest,
  visibleCall,
  visibleText,
} from "@t3tools/client-runtime/repopass/model";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useThreadShell } from "~/state/entities";
import { repopass } from "~/state/repopass";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";

/** The agent that asks: its thread if this app knows it, or else the name that it gave. */
function Asker({ request }: { readonly request: RepopassRequest }) {
  const state = useAtomValue(repopass.stateAtom);
  const navigate = useNavigate();
  const environmentId = environmentsOfMachine(state, request.machine)[0];
  const ref =
    environmentId === undefined || request.holder === ""
      ? null
      : scopeThreadRef(EnvironmentId.make(environmentId), ThreadId.make(request.holder));
  const thread = useThreadShell(ref);
  return ref !== null && thread !== null ? (
    <InlineButton
      onClick={() =>
        void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) })
      }
    >
      {thread.title}
    </InlineButton>
  ) : (
    // Its own thread isn't here, for example because a linked environment runs it.
    <span className="wrap-anywhere">
      <T>
        An agent of <Var>{visibleText(request.label || request.holder)}</Var>
      </T>
    </span>
  );
}

/** One question of repopass. Everything in it that an agent wrote is plain text. */
export function RepopassCard({ request }: { readonly request: RepopassRequest }) {
  const gt = useGT();
  const m = useMessages();
  const { link } = useAtomValue(repopass.stateAtom);
  const [reviewing, setReviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<RepopassNotice | null>(null);
  const dangerous = isDangerous(request);
  const answer = useStableCallback(async (choice: RepopassAnswerChoice) => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    setFailure(await repopass.answer(request, choice));
    setBusy(false);
  });
  const disabled = busy || link !== "live";
  const title = visibleText(request.title);
  return (
    <section
      aria-label={gt`Question from ${{ name: "repopass" }}: ${{ title }}`}
      className={cn(
        "flex flex-col gap-2 rounded-lg border bg-background p-3 text-xs",
        dangerous ? "border-destructive" : "border-border",
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <p className="text-sm font-medium wrap-anywhere">{title}</p>
        {dangerous ? (
          <Badge variant="error">
            <T>Dangerous</T>
          </Badge>
        ) : null}
      </div>
      <p className="text-muted-foreground wrap-anywhere">
        <T>
          <Var>
            <Asker request={request} />
          </Var>{" "}
          asks on <Var>{visibleText(request.machine)}</Var>
        </T>
        {request.repo === "" ? null : <> · {visibleText(request.repo)}</>}
      </p>
      {request.changes.length > 0 ? (
        <ul className="list-disc space-y-1 pl-4">
          {request.changes.map((change) => (
            <li key={change} className="wrap-anywhere">
              {visibleText(change)}
            </li>
          ))}
        </ul>
      ) : null}
      {request.warnings.map((warning) => (
        <p key={warning} className="text-destructive-foreground wrap-anywhere">
          {visibleText(warning)}
        </p>
      ))}
      {request.call ? (
        <pre
          dir="ltr"
          className="max-h-60 overflow-auto rounded-md border bg-muted/40 px-3 py-2 font-mono text-xs whitespace-pre-wrap wrap-anywhere"
        >
          {visibleCall(request.call)}
        </pre>
      ) : null}
      {request.reason === "" ? null : (
        <figure className="rounded-md border border-dashed px-3 py-2">
          <figcaption className="text-muted-foreground">
            <T>The agent says</T>
          </figcaption>
          <blockquote className="max-h-32 overflow-auto whitespace-pre-wrap wrap-anywhere">
            {visibleText(request.reason)}
          </blockquote>
        </figure>
      )}
      {request.at_limit === "" ? null : (
        <p className="text-muted-foreground">{visibleText(request.at_limit)}</p>
      )}
      <div className="flex flex-wrap gap-2">
        {dangerous && !reviewing ? (
          <>
            <Button size="xs" variant="outline" onClick={() => setReviewing(true)}>
              <T>I read the exact call…</T>
            </Button>
            <Button size="xs" variant="outline" disabled={busy} onClick={() => void answer("deny")}>
              {m(repopassAnswerLabel("deny", request))}
            </Button>
          </>
        ) : (
          <>
            {dangerous ? (
              <Button size="xs" variant="outline" onClick={() => setReviewing(false)}>
                <T>Back</T>
              </Button>
            ) : null}
            {answersOf(request)
              .filter((choice) => !dangerous || choice !== "deny")
              .map((choice) => (
                <Button
                  key={choice}
                  size="xs"
                  // Far from the button of the step before, so a double click can't approve.
                  className={dangerous ? "ml-auto" : undefined}
                  variant={choice !== "once" ? "outline" : dangerous ? "destructive" : "default"}
                  disabled={disabled}
                  onClick={() => void answer(choice)}
                >
                  {m(repopassAnswerLabel(choice, request))}
                </Button>
              ))}
          </>
        )}
      </div>
      {failure !== null || link !== "live" ? (
        <p role="alert" className="text-destructive-foreground">
          {m(repopassNoticeText(failure ?? { kind: "unreachable" }))}
        </p>
      ) : null}
    </section>
  );
}
