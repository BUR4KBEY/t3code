import type { ProviderDriverKind, ProviderInstanceIcon } from "@t3tools/contracts/providerInstance";
import { T, useGT } from "gt-react";
import { ImageUpIcon } from "lucide-react";
import { useRef, useState } from "react";

import { providerIconFromFile } from "../../lib/providerIconFile";
import { textDirection } from "~/textDirection";
import { ProviderInstanceIcon as ProviderIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import {
  initialProjectIconDraft,
  ProjectIconPicker,
  projectIconFromDraft,
} from "./ProjectIconPickerDialog";

interface ProviderIconPickerProps {
  readonly driver: ProviderDriverKind;
  readonly name: string;
  readonly current: ProviderInstanceIcon | undefined;
  readonly onClose: () => void;
  /** Undefined brings the provider's own logo back. */
  readonly onSelect: (icon: ProviderInstanceIcon | undefined) => void;
}

export function ProviderIconPickerDialog(props: ProviderIconPickerProps) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="w-full sm:w-[32rem]">
        <ProviderIconPickerBody {...props} />
      </DialogPopup>
    </Dialog>
  );
}

function ProviderIconPickerBody({
  driver,
  name,
  current,
  onClose,
  onSelect,
}: ProviderIconPickerProps) {
  const gt = useGT();
  const glyph = current?.kind === "image" ? undefined : current;
  const [draft, setDraft] = useState(() => initialProjectIconDraft(glyph, name));
  const [image, setImage] = useState(current?.kind === "image" ? current : null);
  const [imageSelected, setImageSelected] = useState(image !== null);
  const [unreadable, setUnreadable] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const icon = imageSelected ? image : projectIconFromDraft(draft);
  const select = (next: ProviderInstanceIcon | undefined) => {
    onSelect(next);
    onClose();
  };
  const readFile = async (file: File) => {
    const next = await providerIconFromFile(file);
    setUnreadable(next?.kind !== "image");
    if (next?.kind === "image") setImage(next);
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Provider icon</T>
        </DialogTitle>
        <DialogDescription>
          <T>Shown instead of the provider's logo on all your devices.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <ProjectIconPicker
          draft={draft}
          savedIcon={glyph?.kind === "lucide" ? glyph.name : null}
          onDraftChange={setDraft}
          onEnter={() => {
            if (icon) select(icon);
          }}
          preview={
            <div className="flex items-center gap-3 rounded-xl border bg-muted/40 p-3">
              <span className="flex size-11 shrink-0 items-center justify-center rounded-lg border bg-background">
                <ProviderIcon
                  driverKind={driver}
                  displayName={name}
                  icon={icon ?? undefined}
                  iconClassName="size-7"
                />
              </span>
              <div className="min-w-0 truncate text-sm font-medium" dir={textDirection(name)}>
                {name}
              </div>
            </div>
          }
          image={{
            selected: imageSelected,
            onSelectedChange: setImageSelected,
            pane: (
              <div className="space-y-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  aria-label={gt`Choose image`}
                  className="sr-only"
                  tabIndex={-1}
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    // Picking the same file again must still fire a change.
                    event.currentTarget.value = "";
                    if (file) void readFile(file);
                  }}
                />
                <Button variant="outline" onClick={() => fileInputRef.current?.click()}>
                  <ImageUpIcon aria-hidden />
                  <T>Choose image</T>
                </Button>
                {unreadable ? (
                  <p role="alert" className="text-xs text-destructive-foreground">
                    <T>Couldn't use this image. Try another one.</T>
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    <T>PNG, JPEG or WebP. Large images are scaled down.</T>
                  </p>
                )}
              </div>
            ),
          }}
        />
      </DialogPanel>
      <DialogFooter>
        {current ? (
          <Button variant="ghost" className="sm:me-auto" onClick={() => select(undefined)}>
            <T>Use default icon</T>
          </Button>
        ) : null}
        <Button variant="outline" onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button
          disabled={!icon}
          onClick={() => {
            if (icon) select(icon);
          }}
        >
          <T>Save icon</T>
        </Button>
      </DialogFooter>
    </>
  );
}
