import { useAtomValue } from "@effect/atom-react";
import {
  REPOPASS_THREAD_QUESTION,
  repopassThreadQuestionText,
} from "@t3tools/client-runtime/repopass/copy";
import { visibleText } from "@t3tools/client-runtime/repopass/model";
import { T, useMessages, Var } from "gt-react";
import { useEffect } from "react";

import { repopass } from "~/state/repopass";
import { DialogWindow } from "../DialogWindow";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";

/** Starts repopass, and asks before it hears about a new, changed or moved repository. */
export function RepopassHost() {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the connection to repopass once the window runs
  useEffect(() => void repopass.start(), []);
  const m = useMessages();
  const question = useAtomValue(repopass.stateAtom).projectQuestions[0];
  const thread = question?.thread ?? null;
  const open = question !== undefined;
  const answer = (allowed: boolean) => {
    // The name on the screen, not the one that the server has by now.
    if (question !== undefined) void repopass.answerProject(question, allowed);
  };
  return (
    <DialogWindow open={open} onWindowClosed={() => answer(false)}>
      <AlertDialog open={open}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {thread === null ? (
                <T>Is this the repository of your project?</T>
              ) : (
                m(REPOPASS_THREAD_QUESTION)
              )}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {question && thread ? (
                m(repopassThreadQuestionText({ ...question, thread }))
              ) : question?.previous ? (
                <T>
                  The environment now names another repository for{" "}
                  <Var>{visibleText(question.projectTitle)}</Var>. Before, it was{" "}
                  <Var>{visibleText(question.previous)}</Var>. With a yes, agents in the threads
                  that you write in can read and change the new one without a question.
                </T>
              ) : (
                <T>
                  <Var>{visibleText(question?.projectTitle ?? "")}</Var> is new on this device. With
                  a yes, agents in the threads that you write in can read and change its repository
                  without a question.
                </T>
              )}
            </AlertDialogDescription>
            <pre
              dir="ltr"
              className="rounded-md border bg-muted/40 px-3 py-2 text-left font-mono text-sm whitespace-pre-wrap wrap-anywhere"
            >
              {question?.repo}
            </pre>
          </AlertDialogHeader>
          {/* New buttons for each question: a press begun on one cannot answer the next. */}
          <AlertDialogFooter
            key={question && `${thread?.id}:${question.projectId}:${question.repo}`}
          >
            <Button variant="outline" onClick={() => answer(false)}>
              {thread === null ? <T>No, ask me for each job</T> : <T>No</T>}
            </Button>
            <Button onClick={() => answer(true)}>
              <T>Yes, this is it</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </DialogWindow>
  );
}
