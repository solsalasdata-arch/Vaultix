import type { Connection } from "@solana/web3.js";

import { CLUSTER, type Cluster } from "../solana-network";
import { serverConnection } from "./chain";

const GENESIS_HASH: Record<Cluster, string> = {
  devnet: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  "mainnet-beta": "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
};
const VERIFY_TTL_MS = 60_000;

export function createSigningRpcVerifier(
  connection: Pick<Connection, "getGenesisHash">,
  cluster: Cluster,
  allowMainnet?: string,
  now = Date.now,
) {
  let pending: Promise<void> | undefined;
  let validUntil = 0;

  return async function verifyRpc() {
    if (cluster === "mainnet-beta" && allowMainnet !== "true") {
      throw new Error("Mainnet signing requires SOLANA_ALLOW_MAINNET=true");
    }
    if (now() < validUntil) return;
    pending ??= (async () => {
      const hash = await connection.getGenesisHash();
      if (hash !== GENESIS_HASH[cluster]) {
        throw new Error(`Solana RPC genesis hash does not match ${cluster}`);
      }
      validUntil = now() + VERIFY_TTL_MS;
    })().finally(() => {
      pending = undefined;
    });
    await pending;
  };
}

let verifyRpc: ReturnType<typeof createSigningRpcVerifier> | undefined;

export function verifySigningRpc(): Promise<void> {
  verifyRpc ??= createSigningRpcVerifier(serverConnection(), CLUSTER, process.env.SOLANA_ALLOW_MAINNET);
  return verifyRpc();
}
