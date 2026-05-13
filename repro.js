// Reproduction script for paritytech/contract-issues#278:
// "Tracer returns empty traces"
//
// Submits many EVM transfer transactions, waits for them to be mined,
// then calls debug_traceBlockByNumber and reports how many traces are
// "empty" (gas = 0, weight = 0, base_call_weight = 0).

const { ethers, JsonRpcProvider, Wallet } = require("ethers");

const RPC_URL = process.env.RPC_URL || "http://127.0.0.1:8545";
const NUM_TXS = parseInt(process.env.NUM_TXS || "1500", 10);

// Standard "Moonbeam-style" Substrate dev accounts. Alith is funded in genesis.
const ALITH_SK = "0x5fb92d6e98884f76de468fa3f6278f8807c48bebc13595d45af5bdc4da702133";
// Unique fresh address per tx so each transfer creates a new account
// (and so charges the existential deposit through the meter). Otherwise
// the second-and-onwards transfers to the same recipient do no metered
// work and gas == 0 is the *correct* value.
function recipientFor(i) {
    const hex = i.toString(16).padStart(40, "0");
    return "0x" + hex;
}

async function rpc(provider, method, params) {
    return provider.send(method, params);
}

async function main() {
    const provider = new JsonRpcProvider(RPC_URL);
    const wallet = new Wallet(ALITH_SK, provider);
    const sender = await wallet.getAddress();
    const chainId = (await provider.getNetwork()).chainId;
    const startNonce = await provider.getTransactionCount(sender, "latest");
    const blockBefore = await provider.getBlockNumber();
    const feeData = await provider.getFeeData();
    // small constant gas price; balance covers 1500 transfers comfortably.
    const gasPrice = feeData.gasPrice;

    console.log(`Sender:        ${sender}`);
    console.log(`Recipient:     unique per tx (see recipientFor)`);
    console.log(`Chain id:      ${chainId}`);
    console.log(`Start nonce:   ${startNonce}`);
    console.log(`Block before:  ${blockBefore}`);
    console.log(`Gas price:     ${gasPrice}`);
    console.log(`# of txs:      ${NUM_TXS}`);
    console.log("");

    // Pre-sign all transactions.
    console.log("Signing transactions...");
    const signed = [];
    for (let i = 0; i < NUM_TXS; i++) {
        const nonce = startNonce + i;
        const tx = {
            type: 2,
            to: recipientFor(startNonce + i),
            value: 1n, // 1 wei: cheapest possible transfer
            nonce: nonce,
            chainId: chainId,
            gasLimit: 30000000n,
            maxFeePerGas: gasPrice,
            maxPriorityFeePerGas: 0n,
            data: "0x",
        };
        signed.push(await wallet.signTransaction(tx));
    }
    console.log(`Signed ${signed.length} transactions.`);

    // Submit in normal (ascending) nonce order. With manual-seal-6000 the proposer only
    // builds a block every 6 seconds, so all txs that arrive in the meantime fill the
    // ready queue and get packed together.
    console.log("Submitting (ascending nonce order)...");
    const submitStart = Date.now();
    const hashes = new Array(signed.length);
    const CHUNK = 64;
    for (let i = 0; i < signed.length; i += CHUNK) {
        const batch = [];
        for (let j = 0; j < CHUNK && (i + j) < signed.length; j++) {
            const idx = i + j;
            batch.push(
                rpc(provider, "eth_sendRawTransaction", [signed[idx]])
                    .then((h) => { hashes[idx] = h; })
                    .catch((e) => {
                        if (idx < 5 || idx % 200 === 0) {
                            console.error(`submit ${idx} failed: ${e.message?.slice(0, 100)}`);
                        }
                    })
            );
        }
        await Promise.all(batch);
    }
    const succeeded = hashes.filter((h) => h).length;
    console.log(`Submitted ${succeeded}/${signed.length} in ${((Date.now() - submitStart) / 1000).toFixed(1)}s.`);

    // Wait for the last *submitted* tx to land in a block.
    let lastIdx = signed.length - 1;
    while (lastIdx >= 0 && !hashes[lastIdx]) lastIdx--;
    if (lastIdx < 0) {
        console.error("No transactions were accepted by the pool. Aborting.");
        process.exit(1);
    }
    console.log(`Waiting for receipt of last accepted tx (idx=${lastIdx}, hash=${hashes[lastIdx]})...`);
    const waitStart = Date.now();
    let lastReceipt = null;
    while (!lastReceipt) {
        await new Promise((r) => setTimeout(r, 500));
        lastReceipt = await provider.getTransactionReceipt(hashes[lastIdx]);
    }
    console.log(`Last tx mined in block ${lastReceipt.blockNumber} after ${((Date.now() - waitStart) / 1000).toFixed(1)}s.`);

    // Collect unique block numbers from a sampling of receipts.
    const blockNums = new Set();
    blockNums.add(lastReceipt.blockNumber);
    const sample = [0, Math.floor(succeeded / 4), Math.floor(succeeded / 2), Math.floor(3 * succeeded / 4), lastIdx];
    for (const idx of sample) {
        if (!hashes[idx]) continue;
        const r = await provider.getTransactionReceipt(hashes[idx]);
        if (r) blockNums.add(r.blockNumber);
    }
    // Fill in: walk all blocks from min..max
    const minBlock = Math.min(...blockNums);
    const maxBlock = Math.max(...blockNums);
    for (let bn = minBlock; bn <= maxBlock; bn++) blockNums.add(bn);
    const sortedBlocks = [...blockNums].sort((a, b) => a - b);

    console.log("");
    console.log(`Blocks containing transactions: ${sortedBlocks.join(", ")}`);
    console.log("");

    for (const bn of sortedBlocks) {
        const block = await provider.getBlock(bn);
        if (!block || block.transactions.length === 0) continue;
        console.log(`=== Block ${bn}: ${block.transactions.length} txs ===`);

        const hexBn = "0x" + bn.toString(16);
        let traces;
        try {
            traces = await rpc(provider, "debug_traceBlockByNumber", [hexBn, { tracer: "executionTracer" }]);
        } catch (e) {
            console.error(`  traceBlockByNumber failed: ${e.message}`);
            continue;
        }

        let empty = 0;
        let nonempty = 0;
        let firstEmpty = -1;
        for (let i = 0; i < traces.length; i++) {
            const t = traces[i];
            const r = t.trace ?? t.result ?? t;
            const gas = parseInt(r.gas ?? "0", 16) || 0;
            const wConsumedRef = r.weightConsumed?.refTime ?? r.weight_consumed?.refTime ?? 0;
            const baseCallWeightRef = r.baseCallWeight?.refTime ?? r.base_call_weight?.refTime ?? 0;
            const isEmpty = gas === 0 && Number(wConsumedRef) === 0 && Number(baseCallWeightRef) === 0;
            if (isEmpty) {
                if (firstEmpty < 0) firstEmpty = i;
                empty++;
            } else {
                nonempty++;
            }
        }

        console.log(`  Trace entries: ${traces.length}`);
        console.log(`  Non-empty:     ${nonempty}`);
        console.log(`  Empty:         ${empty}  (first empty at index ${firstEmpty})`);
        if (traces.length > 0) {
            // Dump one non-empty and one empty trace for comparison
            const showAt = (i, label) => {
                if (i < 0 || i >= traces.length) return;
                const t = traces[i];
                const r = t.trace ?? t.result ?? t;
                console.log(`  [${label} @${i}] gas=${r.gas} weightConsumed=${JSON.stringify(r.weightConsumed)} baseCallWeight=${JSON.stringify(r.baseCallWeight)} failed=${r.failed} txHash=${t.txHash ?? t.transactionHash ?? "n/a"}`);
            };
            showAt(0, "first");
            if (firstEmpty > 0) showAt(firstEmpty - 1, "last non-empty");
            if (firstEmpty >= 0) showAt(firstEmpty, "first empty");
            showAt(traces.length - 1, "last");
        }
        console.log("");
    }
}

main().catch((e) => { console.error(e); process.exit(1); });
