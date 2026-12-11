/**
 * The Solana network the web talks to, from env. One place for the cluster,
 * its RPC URLs and the chain id Privy expects ("solana:devnet" / "solana:mainnet").
 */
import { clusterApiUrl } from "@solana/web3.js";

export type Cluster = "devnet" | "mainnet-beta";

export function resolveSolanaNetwork(clusterValue?: string, rpcValue?: string): {
  cluster: Cluster;
  rpcUrl: string;
  rpcWsUrl: string;
  privyChain: "solana:mainnet" | "solana:devnet";
} {
  const cluster = clusterValue === undefined ? "devnet" : clusterValue;
  if (cluster !== "devnet" && cluster !== "mainnet-beta") {
    throw new Error("NEXT_PUBLIC_SOLANA_CLUSTER must be devnet or mainnet-beta");
  }
  const rpcUrl = rpcValue?.trim() || clusterApiUrl(cluster);
  return {
    cluster,
    rpcUrl,
    rpcWsUrl: rpcUrl.replace(/^http/, "ws"),
    privyChain: cluster === "mainnet-beta" ? "solana:mainnet" : "solana:devnet",
  };
}

export const {
  cluster: CLUSTER,
  rpcUrl: RPC_URL,
  rpcWsUrl: RPC_WS_URL,
  privyChain: PRIVY_SOLANA_CHAIN,
} = resolveSolanaNetwork(process.env.NEXT_PUBLIC_SOLANA_CLUSTER, process.env.NEXT_PUBLIC_SOLANA_RPC);
