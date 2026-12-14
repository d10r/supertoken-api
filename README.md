# Super Token API

A simple REST API for retrieving Super Token holder information, including balances calculated based on all four primitives (transfer to one, transfer to many, stream to one, stream to many).

## Overview

This API provides access to token holder data for Super Tokens across multiple EVM chains. It periodically takes snapshots of token holder balances by querying the Superfluid subgraph and calculating accurate balances that include streaming and pool memberships, which conventional ERC20 tools often miss. For accuracy, it also verifies balances using RPC calls.

## Features

- REST API for querying Super Token holders with filtering and pagination
- Support for multiple chains and tokens
- Periodic background jobs to update token holder data
- Calculation of correct token balances including streaming rates
- RPC verification of token balances for improved accuracy
- In-memory caching with JSON file persistence

## API Endpoints

### Get Token Holders

```
GET /v0/tokens/{tokenAddressOrSymbol}/holders?chainId={chainId}&limit={limit}&offset={offset}&minBalanceWei={minBalanceWei}
```

**Path Parameters:**
- `tokenAddressOrSymbol` (required): Either the contract address of the Super Token (e.g., `0xa69f80524381275a7ffdb3ae01c54150644c8792`) or the token symbol (e.g., `COWx`, `HNYx`)

**Query Parameters:**
- `chainId` (required): The EVM chain ID where the token exists (e.g., `1` for Ethereum Mainnet)
- `limit` (optional): Maximum number of holders to return per request (default: 100, max: 1000000)
- `offset` (optional): Number of records to skip for pagination (default: 0)
- `minBalanceWei` (optional): Filter holders with a minimum token balance (in wei, default: 0)

**Example Response:**
```json
{
  "tokenAddress": "0xa69f80524381275a7ffdb3ae01c54150644c8792",
  "tokenSymbol": "COWx",
  "chainId": 1,
  "blockNumber": 17000000,
  "limit": 10,
  "offset": 0,
  "total": 5,
  "holders": [
    {
      "address": "0x1234...",
      "balance": "100000000000000000000",
      "netFlowRate": "1000000000"
    },
    // ...more holders
  ]
}
```

## Setup

### Prerequisites

- Node.js 20 or higher
- npm or yarn

### Installation

1. Clone the repository
```bash
git clone https://github.com/your-username/supertoken-api.git
cd supertoken-api
```

2. Install dependencies
```bash
npm install
```

3. Create and configure .env file
```bash
cp .env.example .env
```
Edit the `.env` file with your configuration.

4. Build the application
```bash
npm run build
```

5. Start the server
```bash
npm start
```

### Configuration

Configure the application by setting the following environment variables in the `.env` file:

- `CHAINS`: Comma-separated list of supported chains (network names from @superfluid-finance/metadata)
- `UPDATE_INTERVAL`: Snapshot update interval in seconds (default: 3600 = every hour)
- `PORT`: Port for the API server (default: 3000)
- `RPC_BATCH_SIZE`: Maximum accounts per Multicall3 request (default 100). The job reduces this limit for the rest of the token snapshot if the provider reports an out-of-gas error.

## How It Works

1. The first page of account token snapshots supplies the indexed block number. Subsequent pages and balance reads use that same block.
2. Accounts with zero net flow and no connected pool memberships use the subgraph balance. Other accounts use `balanceOf` through Multicall3.
3. If the canonical Multicall3 address has no code at that block, the job uses individual reads. An unrecovered RPC or subcall failure leaves the previous token snapshot in place.
4. The API serves completed snapshots from memory and stores them in JSON files.

### Snapshot RPC metrics

Use `snapshot_rpc_attempts_total` for HTTP request volume including transport retries. The `rpc_calls_total` counter and `rpc_call_duration_seconds` histogram now measure individual RPC operations instead of whole token refreshes. A failed operation followed by a smaller batch contributes to the failure count even when the snapshot succeeds.

## Development

Run `npm test` for offline regression tests and `npm run build` for TypeScript checks and compilation.

### Running in Development Mode

```bash
npm run dev
```

### Project Structure

- `src/index.ts` - Application entry point
- `src/api.ts` - API endpoints
- `src/snapshot.ts` - Token holder snapshot logic
- `src/utils.ts` - Helper functions
- `data/` - Directory for JSON files with token holder data 