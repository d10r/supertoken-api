import {
  getSubgraphUrl,
  queryAllPages,
  saveTokenHolders,
  getNetFlowRate,
  createRpcClient,
  batchFetchBalances,
  TokenHolder,
  TokenHolderSnapshot,
  AccountTokenSnapshot
} from './utils';
import { updateDataTimestamp } from './metrics';
import type { NetworkMetaData } from '@superfluid-finance/metadata/module/networks/list';

// In-memory cache of token holders
export const tokenHoldersCache: Record<string, TokenHolderSnapshot> = {};

// Take a snapshot of token holders for a specific token on a specific chain
export async function takeSnapshot(
  network: NetworkMetaData,
  tokenAddress: string,
  rpcBatchSize: number = 100
): Promise<void> {
  console.log(`--- Taking snapshot: ${network.name}: ${tokenAddress} ---`);
  
  try {
    const chainId = network.chainId;
    const chainName = network.name;
    const subgraphUrl = getSubgraphUrl(chainName);
    
    // The first page and its metadata share a block. Pin later pages and RPC reads to it.
    let blockNumber = 0;
    process.stdout.write(`Querying subgraph for account token snapshots`);
    const snapshots = await queryAllPages<AccountTokenSnapshot>(
      // Query function with pagination
      (lastId) => `{
        _meta { block { number } }
        accountTokenSnapshots(
          ${blockNumber ? `block: { number: ${blockNumber} }` : ''}
          first: 1000,
          where: {token: "${tokenAddress.toLowerCase()}", id_gt: "${lastId}"},
          orderBy: id,
          orderDirection: asc
        ) {
          id
          totalNetFlowRate
          balanceUntilUpdatedAt
          account {
            id
            poolMemberships(first: 256 where: {isConnected: true pool_: {token: "${tokenAddress.toLowerCase()}"}}) {
              units
              pool {
                perUnitFlowRate
              }
            }
          }
        }
      }`,
      // Extract items from response
      (response) => {
        const data = response.data.data;
        if (!blockNumber) {
          blockNumber = data._meta?.block?.number;
          if (!Number.isSafeInteger(blockNumber) || blockNumber <= 0) {
            throw new Error('Missing or invalid subgraph block number');
          }
        }
        return data.accountTokenSnapshots;
      },
      // Return the item as is
      (item) => item,
      subgraphUrl,
      chainId
    );
    
    console.log(`Found ${snapshots.length} account token snapshots`);
    
    // Create flow rate map - we only need flow rates from the subgraph data
    const flowRateMap: Record<string, string> = {};
    const accountsWithNonZeroFlowRate = snapshots.filter(snapshot => 
      snapshot.totalNetFlowRate !== "0"
    ).length;
    
    snapshots.forEach(snapshot => {
      flowRateMap[snapshot.account.id] = getNetFlowRate(snapshot);
    });
    
    // Count accounts with and without pool memberships
    const accountsWithPools = snapshots.filter(s => 
      s.account.poolMemberships && s.account.poolMemberships.length > 0
    ).length;
    const accountsWithoutPools = snapshots.length - accountsWithPools;
    
    console.log(`Accounts: ${snapshots.length} total (${accountsWithPools} with pools, ${accountsWithoutPools} without, ${accountsWithNonZeroFlowRate} with non-zero flow rate)`);
    
    const accountsNeedingRpc = snapshots
      .filter(s => s.totalNetFlowRate !== "0" || s.account.poolMemberships.length > 0)
      .map(s => s.account.id);
    console.log(`Fetching ${accountsNeedingRpc.length} balances via RPC at block ${blockNumber}`);

    // Any failed batch aborts this token before either cache is updated.
    const rpcBalances = await batchFetchBalances(
      createRpcClient(chainName, chainId),
      tokenAddress,
      accountsNeedingRpc,
      rpcBatchSize,
      chainId,
      BigInt(blockNumber)
    );

    // Create holder objects with balances from both sources and flow rates from the subgraph
    const holders: TokenHolder[] = snapshots.map(snapshot => {
      const address = snapshot.account.id;
      const balance = rpcBalances[address] ?? snapshot.balanceUntilUpdatedAt;
      return {
        address,
        balance,
        netFlowRate: flowRateMap[address] || "0"
      };
    });
    
    // Remove accounts with zero balance
    const nonZeroHolders = holders.filter(h => h.balance !== "0");
    console.log(`Results: ${nonZeroHolders.length} holders with non-zero balance (${holders.length - nonZeroHolders.length} removed)`);
    
    // Sort holders by balance descending
    nonZeroHolders.sort((a, b) => {
      const balanceA = BigInt(a.balance);
      const balanceB = BigInt(b.balance);
      if (balanceB > balanceA) return 1;
      if (balanceB < balanceA) return -1;
      return 0;
    });
    
    // Create snapshot data
    const snapshot: TokenHolderSnapshot = {
      updatedAt: Date.now(),
      blockNumber,
      holders: nonZeroHolders
    };
    
    // Update cache
    const key = `${chainName}:${tokenAddress.toLowerCase()}`;
    tokenHoldersCache[key] = snapshot;
    
    // Save to file
    saveTokenHolders(chainName, tokenAddress, nonZeroHolders, blockNumber);
    
    // Update data timestamp metrics - record when snapshot was completed
    console.log(`Updating data timestamp metrics for chainId: ${chainId}, token: ${tokenAddress}`);
    // Get token symbol from config
    const config = require('./config').config;
    const tokenInfo = Object.values(config).find((chainConfig: any) => 
      (chainConfig as any)?.tokens?.some((token: any) => token.address === tokenAddress.toLowerCase())
    ) as any;
    const tokenSymbol = tokenInfo?.tokens?.find((token: any) => token.address === tokenAddress.toLowerCase())?.symbol || 'unknown';
    
    console.log(`Found token symbol: ${tokenSymbol}`);
    // Record the timestamp when this snapshot was completed
    updateDataTimestamp(chainId, tokenSymbol, Math.floor(Date.now() / 1000));
    console.log('Data timestamp metrics updated');
    
    console.log(`Snapshot completed and saved.`);
  } catch (error) {
    console.error(`Error taking snapshot: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// Get token holders from cache or file (used by API)
export function getTokenHolders(
  chainName: string,
  tokenAddress: string,
  limit: number = 100,
  offset: number = 0,
  minBalanceWei: string = '1'
): TokenHolderSnapshot {
  const key = `${chainName}:${tokenAddress.toLowerCase()}`;
  const cached = tokenHoldersCache[key];
  
  if (cached) {
    const filteredHolders = cached.holders
      .filter(holder => BigInt(holder.balance) >= BigInt(minBalanceWei))
      .slice(offset, offset + limit);
      
    return {
      updatedAt: cached.updatedAt,
      blockNumber: cached.blockNumber,
      holders: filteredHolders
    };
  }
  
  return {
    updatedAt: 0,
    blockNumber: 0,
    holders: []
  };
}

// Update the token holders cache with new data
export function updateTokenHoldersCache(
  chainName: string,
  tokenAddress: string,
  data: TokenHolderSnapshot
): void {
  const key = `${chainName}:${tokenAddress.toLowerCase()}`;
  tokenHoldersCache[key] = data;
  // Only log detailed cache update if DEBUG_LOGS env var is set
  if (process.env.DEBUG_LOGS) {
    console.log(`Updated cache: ${chainName}:${tokenAddress}`);
  }
} 