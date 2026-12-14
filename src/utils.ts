import fs from 'fs';
import path from 'path';
import axios from 'axios';
import sfMeta from '@superfluid-finance/metadata';
import {
  BaseError, ContractFunctionZeroDataError, createPublicClient, http, parseAbi,
  type Address, type PublicClient
} from 'viem';
import { recordSubgraphQuery, recordRpcCall, rpcAttempts } from './metrics';

// ERC20 ABI for balanceOf call
const ERC20_ABI = parseAbi([
  'function balanceOf(address owner) view returns (uint256)'
]);

// Types
export interface TokenHolder {
  address: string;
  balance: string;
  netFlowRate: string;
}

// Types for snapshots
export interface TokenHolderSnapshot {
  updatedAt: number;
  blockNumber: number;
  holders: TokenHolder[];
}

export interface AccountTokenSnapshot {
  id: string;
  totalNetFlowRate: string;
  balanceUntilUpdatedAt: string;
  updatedAtTimestamp: string;
  updatedAtBlockNumber: string;
  account: {
    id: string;
    poolMemberships: {
      units: string;
      pool: {
        perUnitFlowRate: string;
      };
    }[];
  };
}

// Get subgraph URL for a network
export function getSubgraphUrl(networkName: string): string {
  return `https://subgraph-endpoints.superfluid.dev/${networkName}/protocol-v1`;
}

// Get RPC URL for a network
export function getRpcUrl(networkName: string): string {
  return `https://${networkName}.rpc.x.superfluid.dev`;
}

// Create Viem Public Client for a network
export function createRpcClient(networkName: string, snapshotChainId?: number): PublicClient {
  const rpcUrl = getRpcUrl(networkName);
  
  // Create client with built-in retry logic
  return createPublicClient({
    transport: http(rpcUrl, { 
      onFetchRequest() {
        if (snapshotChainId) rpcAttempts.inc({ chain_id: snapshotChainId.toString() });
      },
      retryCount: 3,       // Viem will retry failed requests up to 3 times
      retryDelay: 1000     // Initial delay before first retry (ms)
    })
  });
}

// Query Superfluid subgraph with pagination - generic helper
export async function queryAllPages<T>(
  queryFn: (lastId: string) => string,
  toItems: (response: any) => any[],
  itemFn: (item: any) => T,
  graphqlEndpoint: string,
  chainId?: number
): Promise<T[]> {
  const startTime = Date.now();
  let success = false;
  
  try {
    let lastId = "";
    const items: T[] = [];
    const pageSize = 1000;

    while (true) {
      const response = await axios.post(graphqlEndpoint, {
        query: queryFn(lastId)
      });

      // Check for GraphQL errors in response
      if (response.data.errors) {
        throw new Error(`GraphQL errors: ${JSON.stringify(response.data.errors)}`);
      }

      // Check for malformed response structure
      if (!response.data || !response.data.data) {
        throw new Error('Malformed subgraph response: missing data field');
      }

      const newItems = toItems(response);

      // Check if toItems returned null/undefined (indicating malformed data)
      if (!Array.isArray(newItems)) {
        throw new Error(`Subgraph response data is not an array: ${typeof newItems}`);
      }

      items.push(...newItems.map(itemFn));

      if (newItems.length < pageSize) {
        break;
      } else {
        lastId = newItems[newItems.length - 1].id;
      }
      process.stdout.write(".");
    }
    console.log("");
    
    success = true;
    return items;
  } finally {
    // Record metrics if chainId is provided
    if (chainId) {
      const duration = (Date.now() - startTime) / 1000;
      recordSubgraphQuery(chainId, duration, success);
    }
  }
}

// Use the canonical deployment explicitly. The client has no chain metadata
// and viem would silently skip automatic multicall batching.
const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';

async function measureRpc<T>(chainId: number, call: () => Promise<T>): Promise<T> {
  const start = performance.now();
  let success = false;
  try {
    const result = await call();
    success = true;
    return result;
  } finally {
    recordRpcCall(chainId, (performance.now() - start) / 1000, success);
  }
}

export async function batchFetchBalances(
  client: PublicClient,
  tokenAddress: string,
  accounts: string[],
  batchSize: number,
  chainId: number,
  blockNumber: bigint
): Promise<Record<string, string>> {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new Error('RPC_BATCH_SIZE must be a positive integer');
  }

  const balances: Record<string, string> = {};
  let useMulticall = true;
  let waitedForBlock = false;
  for (let i = 0; i < accounts.length;) {
    const batch = accounts.slice(i, i + batchSize);
    const contracts = batch.map(account => ({
      address: tokenAddress as Address,
      abi: ERC20_ABI,
      functionName: 'balanceOf',
      args: [account as Address]
    } as const));

    let results: readonly bigint[];
    if (useMulticall) {
      try {
        results = await measureRpc(chainId, () => client.multicall({
          contracts,
          blockNumber,
          multicallAddress: MULTICALL3,
          batchSize: 0, // Already split by account count above.
          allowFailure: false
        }));
      } catch (error) {
        if (!(error instanceof BaseError)) throw error;

        // A subgraph can briefly lead the RPC node, especially on Avalanche.
        if (!waitedForBlock && /not accepted yet|header not found|block not found/i.test(error.details ?? '')) {
          waitedForBlock = true;
          await new Promise(resolve => setTimeout(resolve, 1500));
          continue;
        }

        // Some providers cap eth_call gas. Retry the same offset and keep
        // the smaller size for the remainder of this token.
        if (batch.length > 1 && /out of gas|gas required exceeds allowance/i.test(error.details ?? '')) {
          batchSize = Math.ceil(batch.length / 2);
          console.warn(`Reducing Multicall3 batch size to ${batchSize} on chain ${chainId}`);
          continue;
        }

        // Confirm an absent deployment before falling back to individual calls.
        const emptyData = error.walk(e => e instanceof ContractFunctionZeroDataError);
        if (!emptyData) throw error;
        const code = await measureRpc(chainId, () => client.getCode({ address: MULTICALL3, blockNumber }));
        if (code) throw error;
        console.warn(`Multicall3 unavailable on chain ${chainId}, using direct reads`);
        useMulticall = false;
        continue;
      }
    } else {
      results = await Promise.all(contracts.map(contract =>
        measureRpc(chainId, () => client.readContract({ ...contract, blockNumber }))
      ));
    }
    results.forEach((value, index) => {
      balances[batch[index]] = value.toString();
    });
    i += batch.length;
  }
  return balances;
}

// Calculate net flow rate from an account token snapshot
export function getNetFlowRate(snapshot: AccountTokenSnapshot): string {
  let netFlowRate = BigInt(snapshot.totalNetFlowRate);
  for (const poolMembership of snapshot.account.poolMemberships) {
    // potential inaccuracy here, the pool data may be more recent than the snapshot
    netFlowRate += BigInt(poolMembership.pool.perUnitFlowRate) * BigInt(poolMembership.units);
  }
  return netFlowRate.toString();
}

// Ensure data directory exists
export function ensureDataDirectory(): void {
  const dataDir = path.join(process.cwd(), 'data');
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir);
  }
}

// Save token holders to JSON file
export function saveTokenHolders(chainName: string, tokenAddress: string, holders: TokenHolder[], blockNumber: number): void {
  ensureDataDirectory();
  const filePath = path.join(process.cwd(), 'data', `${chainName}_${tokenAddress.toLowerCase()}.json`);
  fs.writeFileSync(filePath, JSON.stringify({
    updatedAt: Date.now(),
    blockNumber,
    holders
  }, null, 2));
}

// Load token holders from JSON file (or return empty array if file doesn't exist)
export function loadTokenHolders(chainName: string, tokenAddress: string): TokenHolderSnapshot {
  ensureDataDirectory();
  const filePath = path.join(process.cwd(), 'data', `${chainName}_${tokenAddress.toLowerCase()}.json`);
  
  if (fs.existsSync(filePath)) {
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      // Handle both old and new format
      return {
        updatedAt: data.updatedAt || 0,
        blockNumber: data.blockNumber || 0,
        holders: data.holders || []
      };
    } catch (error) {
      console.error(`Error loading token holders for ${chainName}:${tokenAddress}:`, error);
    }
  }
  
  return { updatedAt: 0, blockNumber: 0, holders: [] };
}

// Get network by name
export function getNetwork(networkName: string): any {
  return sfMeta.getNetworkByName(networkName);
} 