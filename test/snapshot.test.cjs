const { test } = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const { decodeFunctionData, encodeFunctionResult, multicall3Abi, toHex } = require('viem');
const utils = require('../src/utils');
const { takeSnapshot, tokenHoldersCache } = require('../src/snapshot');
const { rpcAttempts, rpcCalls } = require('../src/metrics');

const address = i => toHex(i, { size: 20 });
const token = address(9000);
const network = { chainId: 534352, name: 'scroll-mainnet' };
const accounts = Array.from({ length: 201 }, (_, i) => address(i + 1));
const word = n => toHex(n, { size: 32 });
const multicall = '0xca11bde05977b3631167028862be2a173976ca11';

// Exercise viem's real encoding, batching, transport and decoding.
function mockRpc(t, respond) {
  const requests = [];
  t.mock.method(global, 'fetch', async (_, init) => {
    const { id, method, params } = JSON.parse(init.body);
    const calls = params[0].to === multicall
      ? decodeFunctionData({ abi: multicall3Abi, data: params[0].data }).args[0]
      : [];
    requests.push({ method, params, calls });
    const reply = respond?.(requests.at(-1), requests.length) ?? {
      result: encodeFunctionResult({
        abi: multicall3Abi, functionName: 'aggregate3',
        result: calls.map(({ callData }) => ({
          success: true, returnData: word(BigInt('0x' + callData.slice(-40)))
        }))
      })
    };
    return Response.json({ jsonrpc: '2.0', id, ...reply });
  });
  return requests;
}

function balances(list, size = 200) {
  const client = utils.createRpcClient(network.name, network.chainId);
  return utils.batchFetchBalances(client, token, list, size, network.chainId, 42n);
}

test('200 accounts per request, pinned block, ordered balances and per-request metrics', async t => {
  const requests = mockRpc(t);
  const result = await balances(accounts);
  assert.deepEqual(requests.map(r => r.calls.length), [200, 1]);
  for (const { method, params, calls } of requests) {
    assert.equal(method, 'eth_call');
    assert.equal(params[1], '0x2a');
    assert.ok(calls.every(c => c.target === token && c.callData.startsWith('0x70a08231')));
  }
  assert.deepEqual(result, Object.fromEntries(accounts.map((a, i) => [a, String(i + 1)])));
  assert.equal((await rpcAttempts.get()).values[0].value, 2);
  assert.equal((await rpcCalls.get()).values[0].value, 2);
});

test('empty input and invalid batch sizes issue no calls', async t => {
  const requests = mockRpc(t);
  assert.deepEqual(await balances([]), {});
  await assert.rejects(balances(accounts, 0), /RPC_BATCH_SIZE/);
  assert.equal(requests.length, 0);
});

test('retries a lagging block and reduces gas-limited batches without skipping accounts', async t => {
  const requests = mockRpc(t, (_, n) => {
    if (n === 1) return { error: { code: -32602, message: 'block not found: not accepted yet' } };
    if (n === 2) return { error: { code: -32602, message: 'out of gas' } };
  });
  const result = await balances(accounts);
  assert.deepEqual(requests.map(r => r.calls.length), [200, 200, 100, 100, 1]);
  assert.ok(requests.every(r => r.params[1] === '0x2a'));
  assert.deepEqual(Object.keys(result), accounts);
});

test('only an absent deployment triggers direct reads', async t => {
  const requests = mockRpc(t, ({ method, calls }) =>
    ({ result: calls.length || method === 'eth_getCode' ? '0x' : word(7) }));
  assert.deepEqual(await balances(accounts.slice(0, 2), 1), { [address(1)]: '7', [address(2)]: '7' });
  assert.deepEqual(requests.map(r => r.method), ['eth_call', 'eth_getCode', 'eth_call', 'eth_call']);
  assert.ok(requests.slice(2).every(r => r.params[0].to === token && r.params[1] === '0x2a'));
});

test('a provider error aborts without individual requests', async t => {
  const requests = mockRpc(t, () => ({ error: { code: -32602, message: 'invalid params' } }));
  await assert.rejects(balances(accounts));
  assert.equal(requests.length, 1);
});

test('pins pagination, preserves static balances and keeps both caches after a failed subcall', async t => {
  const row = i => ({
    id: address(i), account: { id: address(i), poolMemberships: [] },
    totalNetFlowRate: '0', balanceUntilUpdatedAt: '0'
  });
  const page = Array.from({length: 1000}, (_, i) => row(i + 1));
  page[0].balanceUntilUpdatedAt = '55';
  page[1].totalNetFlowRate = '4';
  const pool = row(1001);
  pool.account.poolMemberships.push({ units: '2', pool: { perUnitFlowRate: '3' } });
  const queries = [];
  t.mock.method(axios, 'post', async (_, { query }) => {
    queries.push(query);
    const first = queries.length % 2 === 1;
    return { data: { data: {
      _meta: { block: { number: first ? 42 : 43 } },
      accountTokenSnapshots: first ? page : [pool]
    } } };
  });
  const save = t.mock.method(utils, 'saveTokenHolders', () => {});
  const requests = mockRpc(t, (_, n) => {
    if (n === 4) return { result: encodeFunctionResult({
      abi: multicall3Abi, functionName: 'aggregate3', result: [{ success: false, returnData: '0x' }]
    }) };
  });
  await takeSnapshot(network, token, 1);
  const key = network.name + ':' + token;
  const snapshot = tokenHoldersCache[key];
  assert.match(queries[1], /block: \{ number: 42 \}/);
  assert.equal(snapshot.blockNumber, 42);
  assert.deepEqual(snapshot.holders, [
    { address: address(1001), balance: '1001', netFlowRate: '6' },
    { address: address(1), balance: '55', netFlowRate: '0' },
    { address: address(2), balance: '2', netFlowRate: '4' }
  ]);
  t.mock.method(console, 'error', () => {});
  await takeSnapshot(network, token, 1);
  assert.equal(requests.length, 4);
  assert.ok(requests.every(r => r.params[1] === '0x2a'));
  assert.equal(tokenHoldersCache[key], snapshot);
  assert.equal(save.mock.callCount(), 1);
});
