import { useAtomValue } from "@effect/atom-react";
import { isQuestionOfThread } from "@t3tools/client-runtime/repopass/model";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, Var } from "gt-react";

import { useEnvironmentQuery } from "~/state/query";
import { canUseRepopass, repopass, repopassWaiting } from "~/state/repopass";
import { RepopassCard } from "./RepopassCard";

function DesktopCards({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const { requests } = useAtomValue(repopass.stateAtom);
  const mine = requests.filter((request) => isQuestionOfThread(request, threadRef));
  return mine.length === 0 ? null : (
    <div className="mb-2 flex max-h-96 flex-col gap-2 overflow-auto">
      {mine.map((request) => (
        <RepopassCard key={request.id} request={request} />
      ))}
    </div>
  );
}

/** The web version comes from a server that an agent could change, so it only links. */
function WebLinks({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const { data } = useEnvironmentQuery(
    repopassWaiting({ environmentId: threadRef.environmentId, input: {} }),
  );
  const mine = (data ?? []).filter((question) => isQuestionOfThread(question, threadRef));
  return mine.length === 0 ? null : (
    <div className="mb-2 flex max-h-60 flex-col gap-2 overflow-auto">
      {mine.map((question) => (
        <p
          key={question.id}
          className="rounded-lg border border-border bg-background p-3 text-xs wrap-anywhere"
        >
          <T>
            A question waits for you:{" "}
            <Var>
              <a
                href={question.url}
                target="_blank"
                rel="noreferrer"
                className="font-medium underline underline-offset-2"
              >
                {question.title}
              </a>
            </Var>
          </T>
        </p>
      ))}
    </div>
  );
}

/** The questions of a thread and, in the root thread, those of its workers. */
export function RepopassThreadCards({ threadRef }: { readonly threadRef: ScopedThreadRef | null }) {
  if (threadRef === null) return null;
  return canUseRepopass ? (
    <DesktopCards threadRef={threadRef} />
  ) : (
    <WebLinks threadRef={threadRef} />
  );
}
