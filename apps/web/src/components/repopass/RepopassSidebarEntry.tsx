import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, useGT } from "gt-react";
import { KeyRoundIcon } from "lucide-react";

import { useEnvironmentIdentities } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { canUseRepopass, repopass, repopassWaiting } from "~/state/repopass";
import { Button } from "../ui/button";

const useLabel = () => {
  const gt = useGT();
  return (count: number) =>
    gt`${plural({ count }, { one: "1 question waits for you", other: part`${{ count }} questions wait for you` })}`;
};

function DesktopEntry() {
  const { requests } = useAtomValue(repopass.stateAtom);
  const navigate = useNavigate();
  const label = useLabel();
  return requests.length === 0 ? null : (
    <Button
      size="sm"
      variant="outline"
      className="w-full justify-start"
      onClick={() => void navigate({ to: "/settings/source-control", hash: "repopass" })}
    >
      <KeyRoundIcon />
      {label(requests.length)}
    </Button>
  );
}

function WebEntry({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const { data } = useEnvironmentQuery(repopassWaiting({ environmentId, input: {} }));
  const label = useLabel();
  const [first] = data ?? [];
  return first === undefined ? null : (
    <Button
      size="sm"
      variant="outline"
      className="w-full justify-start"
      render={<a href={new URL("/", first.url).href} target="_blank" rel="noreferrer" />}
    >
      <KeyRoundIcon />
      {label(data?.length ?? 0)}
    </Button>
  );
}

/** Says that questions of repopass wait: the apps open their list, the web version its page. */
export function RepopassSidebarEntry() {
  const environments = useEnvironmentIdentities();
  if (canUseRepopass) return <DesktopEntry />;
  return environments.map(({ environmentId }) => (
    <WebEntry key={environmentId} environmentId={environmentId} />
  ));
}
