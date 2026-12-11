import { clusterApiUrl } from "@solana/web3.js";
import { describe, expect, it } from "vitest";

import { resolveSolanaNetwork } from "./solana-network";

describe("resolveSolanaNetwork", () => {
  it("defaults all consumers to devnet when no cluster or RPC is configured", () => {
    const rpcUrl = clusterApiUrl("devnet");
    expect(resolveSolanaNetwork()).toEqual({
      cluster: "devnet",
      rpcUrl,
      rpcWsUrl: rpcUrl.replace(/^http/, "ws"),
      privyChain: "solana:devnet",
    });
  });

  it("derives mainnet's default RPC and Privy chain together", () => {
    expect(resolveSolanaNetwork("mainnet-beta", " ")).toMatchObject({
      cluster: "mainnet-beta",
      rpcUrl: clusterApiUrl("mainnet-beta"),
      privyChain: "solana:mainnet",
    });
  });

  it("shares a custom RPC override with the WebSocket configuration", () => {
    expect(resolveSolanaNetwork("devnet", " https://rpc.example.com/?key=test ")).toMatchObject({
      rpcUrl: "https://rpc.example.com/?key=test",
      rpcWsUrl: "wss://rpc.example.com/?key=test",
    });
  });

  it.each(["", "mainnet", "testnet", "dev-net"])("rejects explicitly invalid cluster %j", (cluster) => {
    expect(() => resolveSolanaNetwork(cluster)).toThrow("NEXT_PUBLIC_SOLANA_CLUSTER");
  });
});
