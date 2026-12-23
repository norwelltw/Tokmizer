import { describe, expect, it, vi } from "vitest";
import { sealedRules } from "../../scripts/bundle-config.mjs";

describe("rules sealed at build time", () => {
  it("seals again when the random text looks like a secret", async () => {
    const lookalike = `ab-sk-${"a1".repeat(24)}`;
    const seal = vi.fn().mockResolvedValueOnce(lookalike).mockResolvedValueOnce(lookalike).mockResolvedValue("clean");
    expect(await sealedRules(seal)).toBe("clean");
    expect(seal).toHaveBeenCalledTimes(3);
  });

  it("fails the build when every attempt looks like a secret", async () => {
    const seal = vi.fn().mockResolvedValue(`sk-${"a1".repeat(24)}`);
    await expect(sealedRules(seal)).rejects.toThrow("sealed rules");
  });
});
