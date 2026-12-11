import { describe, expect, it, vi } from "vitest";

import { createSigningRpcVerifier } from "./signing-rpc";

const DEVNET_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const MAINNET_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

describe("createSigningRpcVerifier", () => {
  it.each([undefined, "", "false", "1"])("requires an explicit mainnet opt-in, not %j", async (flag) => {
    const getGenesisHash = vi.fn(async () => MAINNET_HASH);
    const verify = createSigningRpcVerifier({ getGenesisHash }, "mainnet-beta", flag);
    await expect(verify()).rejects.toThrow("SOLANA_ALLOW_MAINNET=true");
    expect(getGenesisHash).not.toHaveBeenCalled();
  });

  it("accepts an opted-in RPC on mainnet but rejects devnet for that same config", async () => {
    const getGenesisHash = vi.fn().mockResolvedValueOnce(DEVNET_HASH).mockResolvedValueOnce(MAINNET_HASH);
    const verify = createSigningRpcVerifier({ getGenesisHash }, "mainnet-beta", "true");
    await expect(verify()).rejects.toThrow("genesis hash does not match mainnet-beta");
    await expect(verify()).resolves.toBeUndefined();
  });

  it("rejects a mainnet RPC under devnet regardless of the opt-in", async () => {
    const verify = createSigningRpcVerifier({ getGenesisHash: async () => MAINNET_HASH }, "devnet", "true");
    await expect(verify()).rejects.toThrow("genesis hash does not match devnet");
  });

  it("shares a pending verification and caches the successful result until it expires", async () => {
    let now = 0;
    const getGenesisHash = vi.fn().mockResolvedValueOnce(DEVNET_HASH).mockResolvedValueOnce(MAINNET_HASH);
    const verify = createSigningRpcVerifier({ getGenesisHash }, "devnet", undefined, () => now);
    await Promise.all([verify(), verify()]);
    now = 59_999;
    await verify();
    expect(getGenesisHash).toHaveBeenCalledTimes(1);
    now = 60_000;
    await expect(verify()).rejects.toThrow("genesis hash does not match devnet");
    expect(getGenesisHash).toHaveBeenCalledTimes(2);
  });

  it("fails closed and permits a later recheck if the RPC is unavailable", async () => {
    const getGenesisHash = vi.fn().mockRejectedValueOnce(new Error("RPC unavailable")).mockResolvedValueOnce(DEVNET_HASH);
    const verify = createSigningRpcVerifier({ getGenesisHash }, "devnet");
    await expect(verify()).rejects.toThrow("RPC unavailable");
    await expect(verify()).resolves.toBeUndefined();
  });
});
