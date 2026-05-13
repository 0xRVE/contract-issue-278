# Repro for contract-issues#278

Reproduces [paritytech/contract-issues#278](https://github.com/paritytech/contract-issues/issues/278):
> "Tracer returns empty traces" — the execution tracer reports zero gas/weight
> for transactions whose destination has no contract code (plain transfers).

## Root cause

[`substrate/frame/revive/src/exec.rs`](../polkadot-sdk/substrate/frame/revive/src/exec.rs)
— `Stack::run_call`'s no-code branch passed `Default::default()` to
`exit_child_span` for both `gas_used` and `weight_consumed`. Contract calls,
deploys, and calls into precompiles take a different branch and trace
correctly, which is why the bug only shows up for plain transfers (and why
the original issue's "first ~150 are fine, rest aren't" pattern is the user
mixing tx types — the contract ops trace, the EOA transfers don't).

The fix snapshots the transaction meter before `transfer_from_origin` and
forwards the consumption delta to `exit_child_span`.

## Layout

- `repro.js` — submits N EVM transfers from alith to unique fresh recipients,
  waits for them to mine, then calls `debug_traceBlockByNumber` on each
  resulting block and counts how many traces report zero gas/weight.
- `repro-contract.js` — same idea but each tx calls a deployed contract
  instead of a plain transfer. Used to demonstrate that the contract code
  path was never broken (good control case).
- `data/` — dev-node chain database.
- `package.json` / `node_modules/` — local `ethers` dep.

## Prerequisites

1. `polkadot-sdk` repo at `/Users/robert/code/polkadot-sdk` with
   `revive-dev-node` and `pallet-revive-eth-rpc` built in release mode:

   ```bash
   cd /Users/robert/code/polkadot-sdk
   cargo build -p revive-dev-node -p pallet-revive-eth-rpc --release
   ```

2. `node` (any recent version) with `ethers` installed locally — already
   set up in this directory:

   ```bash
   cd /Users/robert/code/repro278
   npm install   # only needed on first checkout
   ```

## Run

Three terminals (or `&` and check logs).

**Terminal 1 — dev node** (manual seal, 6s blocks):

```bash
rm -rf /Users/robert/code/repro278/data/*
RUST_LOG=info /Users/robert/code/polkadot-sdk/target/release/revive-dev-node \
  --dev \
  --consensus=manual-seal-6000 \
  --base-path=/Users/robert/code/repro278/data \
  --rpc-port=9944 \
  --pool-limit=10000 \
  --pool-kbytes=102400 \
  --state-pruning=archive
```

**Terminal 2 — eth-rpc** (wipe its sqlite whenever the dev-node chain is
purged, otherwise it panics with `ChainMismatch`):

```bash
rm -rf "$HOME/Library/Application Support/eth-rpc/"   # macOS path
RUST_LOG=info /Users/robert/code/polkadot-sdk/target/release/eth-rpc \
  --node-rpc-url=ws://127.0.0.1:9944 \
  --rpc-port=8545
```

**Terminal 3 — reproduction**:

```bash
cd /Users/robert/code/repro278
NUM_TXS=1500 node repro.js
```

Knobs: `NUM_TXS` (count of txs), `RPC_URL` (defaults to
`http://127.0.0.1:8545`).

## Expected output

Each block prints `Non-empty: X  Empty: Y` over its trace entries. With 1500
plain transfers spread across ~15 blocks of ~103 txs each:

| State of revive | Plain-EOA transfers | Precompile-range nonces (1-10, 256) |
|--|--|--|
| Bug present (Default::default in `Stack::run_call`'s no-code branch) | `gas=0` | `gas` non-zero |
| Bug fixed (delta from transaction meter) | `gas=200000` | `gas` non-zero |

`baseCallWeight` is always ~`917ms` regardless — it's set in
`dispatch_result` from the eth_call extrinsic itself, not from
`exit_child_span`. `weightConsumed.ref_time` stays at 0 in both states for
this scenario because the transfer charges the meter via storage deposit,
not via a weight token (`total_consumed_gas` does count it).

## Related artifacts

- Unit-test regression: `tests::pvm::execution_tracing_records_consumption_for_plain_transfer`
  in [`substrate/frame/revive/src/tests/pvm.rs`](../polkadot-sdk/substrate/frame/revive/src/tests/pvm.rs).
- Fix: edit to `Stack::run_call`'s no-code branch in
  [`substrate/frame/revive/src/exec.rs`](../polkadot-sdk/substrate/frame/revive/src/exec.rs).
