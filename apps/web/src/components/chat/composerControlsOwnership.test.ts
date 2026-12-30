import { describe, expect, it } from "vite-plus/test";

import { resolveComposerControlsOwnership } from "./composerControlsOwnership";

const base = {
  matchesDefault: true,
  collapsed: false,
  showAccountBlock: false,
  measuredHiddenBlockCount: 0,
};

describe("resolveComposerControlsOwnership", () => {
  it("shows a labelled chip that owns composer.mode when the mode differs", () => {
    const result = resolveComposerControlsOwnership({ ...base, matchesDefault: false });
    expect(result).toMatchObject({
      accessDisplay: "label",
      showModeBlock: true,
      pickerOwnsModeShortcut: false,
    });
  });

  it("moves permissions into the overflow menu before the account, and keeps both reachable", () => {
    const overflow = (matchesDefault: boolean, measuredHiddenBlockCount: number) => {
      const result = resolveComposerControlsOwnership({
        ...base,
        showAccountBlock: true,
        matchesDefault,
        measuredHiddenBlockCount,
      });
      return [result.overflowShowsPermissions, result.overflowShowsAccount];
    };
    expect(overflow(false, 0)).toEqual([false, false]);
    expect(overflow(false, 1)).toEqual([true, false]);
    expect(overflow(false, 2)).toEqual([true, true]);
    // The account is alone in the row while the mode is the default.
    expect(overflow(true, 1)).toEqual([false, true]);
  });
});
