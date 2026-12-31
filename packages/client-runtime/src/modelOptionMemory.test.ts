import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  createModelCapabilities,
  createModelSelection,
  getModelSelectionStringOptionValue,
} from "@t3tools/shared/model";
import { describe, expect, it } from "vite-plus/test";

import { switchThreadModel, type ThreadAccountMemory } from "./modelOptionMemory.ts";

const omp = ProviderInstanceId.make("omp");
const ompWork = ProviderInstanceId.make("omp_work");
const servedBy = (...accounts: ReadonlyArray<string>) =>
  createModelCapabilities({
    optionDescriptors: [
      {
        id: "hubAccount",
        label: "Account",
        type: "select",
        options: ["default", ...accounts].map((id) => ({ id, label: id })),
      },
    ],
  });
const models = {
  opus: servedBy("claude-1", "claude-2"),
  sonnet: servedBy("claude-1"),
  gpt: servedBy("codex-1", "codex-2"),
  native: null,
};

function threads() {
  let memory: ThreadAccountMemory = {};
  return (threadKey: string, start: keyof typeof models) => {
    let model = start;
    let selection: ModelSelection = createModelSelection(omp, start);
    return {
      pick: (account: string) => {
        selection = createModelSelection(omp, model, [{ id: "hubAccount", value: account }]);
      },
      change: (next: keyof typeof models, instanceId = omp, saved?: string) => {
        const switched = switchThreadModel({
          memory,
          threadKey,
          from: selection,
          fromCapabilities: models[model],
          to: createModelSelection(
            instanceId,
            next,
            saved ? [{ id: "hubAccount", value: saved }] : undefined,
          ),
          toCapabilities: models[next],
        });
        ({ memory, selection } = switched);
        model = next;
        return getModelSelectionStringOptionValue(selection, "hubAccount");
      },
    };
  };
}

describe("switchThreadModel", () => {
  it("returns to the account a thread last used on each provider", () => {
    const open = threads();
    const thread = open("env:a", "opus");
    thread.pick("claude-2");
    expect(thread.change("gpt")).toBeUndefined();
    thread.pick("codex-1");
    expect(thread.change("opus")).toBe("claude-2");
    expect(thread.change("gpt")).toBe("codex-1");
    expect(thread.change("native")).toBeUndefined();
    expect(thread.change("sonnet")).toBeUndefined();
    expect(thread.change("opus")).toBe("claude-2");

    expect(open("env:b", "gpt").change("opus")).toBeUndefined();
  });

  it("keeps the shown account on a second provider with the same model", () => {
    const thread = threads()("env:a", "opus");
    thread.pick("claude-2");
    expect(thread.change("opus", ompWork)).toBe("claude-2");
    expect(thread.change("opus", omp, "claude-1")).toBe("claude-2");
    thread.pick("default");
    expect(thread.change("opus", ompWork, "claude-1")).toBeUndefined();

    expect(threads()("env:a", "gpt").change("opus", omp, "claude-1")).toBe("claude-1");
  });

  it("returns to the default account when that was the last choice", () => {
    const thread = threads()("env:a", "opus");
    thread.pick("claude-1");
    expect(thread.change("sonnet")).toBe("claude-1");
    thread.change("gpt");
    thread.change("opus");
    thread.pick("default");
    thread.change("gpt");
    expect(thread.change("opus")).toBeUndefined();
  });
});
