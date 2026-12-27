import { Networks } from "@stellar/stellar-sdk";
import type { EnvConfig } from "./env";

export type StellarNetwork = "testnet" | "mainnet" | "futurenet";

export const NETWORK_PASSPHRASES: Record<StellarNetwork, string> = {
  testnet: Networks.TESTNET,
  mainnet: Networks.PUBLIC,
  futurenet: Networks.FUTURENET,
};

export const DEFAULT_RPC_URLS: Record<StellarNetwork, string[]> = {
  testnet: ["https://soroban-testnet.stellar.org"],
  mainnet: ["https://soroban.stellar.org"],
  futurenet: ["https://rpc-futurenet.stellar.org"],
};

export function getRpcUrlsForNetwork(network: StellarNetwork, config: EnvConfig): string[] {
  const configured =
    network === "testnet"
      ? config.RPC_TESTNET_URLS
      : network === "mainnet"
        ? config.RPC_MAINNET_URLS
        : config.RPC_FUTURENET_URLS;
  return configured.length > 0 ? configured : DEFAULT_RPC_URLS[network];
}
