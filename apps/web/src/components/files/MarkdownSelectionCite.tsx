import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { QuoteIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useOwnerWindow } from "~/lib/ownerWindow";
import {
  observeSelectionActions,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
} from "~/lib/selectionActions";
import {
  AssistantCitationCommentEditor,
  type AssistantCitationCommentEditorHandle,
} from "../chat/AssistantCitationCommentEditor";
import { resolveAssistantCitationCommentDismissal } from "../chat/assistantCitationCommentDismissal";
import { Button } from "../ui/button";
import { Popover, PopoverPopup } from "../ui/popover";
import { usePortalContainer } from "../ui/portal-container";
import type { MarkdownPiece } from "./markdownPieces";
import { markdownSelectionLines } from "./markdownSelectionLines";

type Lines = { startLine: number; endLine: number };

/** A citation the composer holds; its comment can change until the box closes. */
export interface MarkdownCitation {
  readonly save: (comment: string) => void;
  readonly remove: () => void;
}

/** The selected text's rects in the file, without the empty start of what follows it. */
function selectionRects(range: Range, container: HTMLElement) {
  const bounds = container.getBoundingClientRect();
  return Array.from(range.getClientRects()).filter(
    (rect) =>
      rect.width > 0 &&
      rect.left < bounds.right &&
      rect.right > bounds.left &&
      rect.top < bounds.bottom &&
      rect.bottom > bounds.top,
  );
}

/**
 * Offers to cite the source lines behind a selection in rendered Markdown, then opens a comment
 * box at the quote, as citing chat text does: Cancel takes the citation back out of the composer.
 */
export function MarkdownSelectionCite(props: {
  readonly container: HTMLElement | null;
  readonly text: string;
  readonly pieces: readonly MarkdownPiece[];
  readonly environmentId: EnvironmentId;
  readonly ownerKey: string;
  readonly onCite: (lines: Lines) => MarkdownCitation;
}) {
  const { container, text, pieces } = props;
  const [selection, setSelection] = useState<{
    lines: Lines;
    range: Range;
    placement: Pick<
      Parameters<typeof resolveSelectionToolbarPosition>[0],
      "bounds" | "selection" | "anchorLeft"
    >;
  } | null>(null);
  const [commenting, setCommenting] = useState<{
    lines: Lines;
    range: Range;
    citation: MarkdownCitation;
  } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const draftRef = useRef<string | null>(null);
  const editorRef = useRef<AssistantCitationCommentEditorHandle>(null);
  const commentInputRef = useRef<HTMLTextAreaElement>(null);
  const [voiceSetupOpen, setVoiceSetupOpen] = useState(false);
  const gt = useGT();
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the button DOM node and places it beside the selection before paint
  useLayoutEffect(() => {
    const button = buttonRef.current;
    if (!button || !selection) return;
    const viewport = { width: view.innerWidth, height: view.innerHeight };
    button.style.maxWidth = `${resolveSelectionToolbarMaxWidth({ bounds: selection.placement.bounds, viewport })}px`;
    const position = resolveSelectionToolbarPosition({
      ...selection.placement,
      size: { width: button.offsetWidth, height: button.offsetHeight },
      viewport,
    });
    button.style.left = `${position.x}px`;
    button.style.top = `${position.y}px`;
  }, [selection, view]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange to track text selections in the rendered file
  useEffect(() => {
    if (!container) return;
    const clear = () => setSelection(null);
    const actions = observeSelectionActions({
      element: container,
      getActionElement: () => buttonRef.current,
      immediateMultiClick: true,
      onSelection: () => {
        const native = view.getSelection();
        const range = native && native.rangeCount > 0 ? native.getRangeAt(0) : null;
        const lines =
          range &&
          !range.collapsed &&
          (container.contains(range.startContainer) || container.contains(range.endContainer))
            ? markdownSelectionLines(range, text, pieces)
            : null;
        if (!range || !lines) {
          clear();
          return;
        }
        const selectionRect = range.getBoundingClientRect();
        setSelection({
          lines,
          range,
          placement: {
            bounds: container.getBoundingClientRect(),
            selection: selectionRect,
            // The selection's own edge, so the button stays put while the selection keeps its lines.
            anchorLeft: selectionRect.left,
          },
        });
      },
      onDismiss: clear,
    });
    actionsRef.current = actions;
    view.document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      view.document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
      actionsRef.current = null;
    };
  }, [container, text, pieces, view]);

  const closeComment = () => {
    draftRef.current = null;
    setCommenting(null);
  };
  // Clicking away keeps the citation and any typed comment; only Escape and Cancel discard.
  const settleDraft = (reason: string): boolean => {
    const dismissal = resolveAssistantCitationCommentDismissal({
      reason,
      draft: draftRef.current,
      savedComment: undefined,
    });
    if (dismissal.kind === "keep-open") return false;
    if (dismissal.kind === "commit") commenting?.citation.save(dismissal.comment);
    return true;
  };
  const settleDraftOnClose = (reason: string): boolean => {
    if (reason === "escape-key") {
      if (editorRef.current?.confirmDiscard()) return false;
      editorRef.current?.cancelDictation();
      return settleDraft(reason);
    }
    const finishing = editorRef.current?.finish((comment) => {
      draftRef.current = comment;
      if (settleDraft(reason)) closeComment();
    });
    return !finishing && settleDraft(reason);
  };

  const commentBox =
    commenting && container ? (
      <Popover
        open={!voiceSetupOpen}
        onOpenChange={(open, eventDetails) => {
          if (open) return;
          // Closing unmounts the editor, which would discard its dictation, so it stays open until that lands.
          if (!settleDraftOnClose(eventDetails.reason)) {
            eventDetails.cancel();
            return;
          }
          closeComment();
        }}
      >
        <PopoverPopup
          keepMounted
          side="bottom"
          align="end"
          anchor={{
            contextElement: container,
            getBoundingClientRect: () =>
              selectionRects(commenting.range, container).at(-1) ??
              commenting.range.getBoundingClientRect(),
          }}
          initialFocus={() => {
            commentInputRef.current?.focus({ preventScroll: true });
            return false;
          }}
          aria-label={gt`Edit citation comment`}
          width="md"
          padding="compact"
        >
          <AssistantCitationCommentEditor
            inputRef={commentInputRef}
            initialComment={undefined}
            environmentId={props.environmentId}
            ownerKey={JSON.stringify([
              props.ownerKey,
              commenting.lines.startLine,
              commenting.lines.endLine,
            ])}
            editorRef={editorRef}
            onVoiceSetupOpenChange={setVoiceSetupOpen}
            onDraftChange={(comment) => {
              draftRef.current = comment;
            }}
            onSubmit={(comment) => {
              commenting.citation.save(comment);
              closeComment();
              return true;
            }}
            onCancel={() => {
              commenting.citation.remove();
              closeComment();
            }}
          />
        </PopoverPopup>
      </Popover>
    ) : null;

  if (!selection) return commentBox;
  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
  };
  return createPortal(
    <Button
      ref={buttonRef}
      type="button"
      size="xs"
      variant="glass"
      aria-label={gt`Cite selection in composer`}
      className="fixed z-50"
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => {
        // A citation still being commented keeps what was typed, as clicking away does.
        settleDraft("outside-press");
        setCommenting({
          lines: selection.lines,
          range: selection.range,
          citation: props.onCite(selection.lines),
        });
        draftRef.current = null;
        view.getSelection()?.removeAllRanges();
        dismiss();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      <QuoteIcon aria-hidden="true" className="size-3.5" />
      {gt({ context: "verb, button that quotes the selected text" })`Cite`}
    </Button>,
    portalContainer ?? view.document.body,
  );
}
