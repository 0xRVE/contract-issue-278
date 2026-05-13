// Reproduction script for paritytech/contract-issues#278 — contract-call variant.
//
// Submits many EVM contract calls into the same block via manual-seal, then
// inspects debug_traceBlockByNumber.

const { JsonRpcProvider, Wallet } = require("ethers");

const RPC_URL = process.env.RPC_URL || "http://127.0.0.1:8545";
const NUM_TXS = parseInt(process.env.NUM_TXS || "1500", 10);
const CONTRACT = process.env.CONTRACT; // address of deployed contract

const ALITH_SK = "0x5fb92d6e98884f76de468fa3f6278f8807c48bebc13595d45af5bdc4da702133";

async function rpc(provider, method, params) {
    return provider.send(method, params);
}

async function main() {
    if (!CONTRACT) throw new Error("Set CONTRACT to a deployed contract address");
    const provider = new JsonRpcProvider(RPC_URL);
    const wallet = new Wallet(ALITH_SK, provider);
    const sender = await wallet.getAddress();
    const chainId = (await provider.getNetwork()).chainId;
    const startNonce = await provider.getTransactionCount(sender, "latest");
    const feeData = await provider.getFeeData();
    const gasPrice = feeData.gasPrice;
    const blockBefore = await provider.getBlockNumber();

    console.log(`Sender:        ${sender}`);
    console.log(`Contract:      ${CONTRACT}`);
    console.log(`Chain id:      ${chainId}`);
    console.log(`Start nonce:   ${startNonce}`);
    console.log(`Block before:  ${blockBefore}`);
    console.log(`# of txs:      ${NUM_TXS}`);
    console.log("");

    console.log("Signing transactions...");
    const signed = [];
    for (let i = 0; i < NUM_TXS; i++) {
        const tx = {
            type: 2,
            to: CONTRACT,
            value: 0n,
            nonce: startNonce + i,
            chainId: chainId,
            gasLimit: 500000n,
            maxFeePerGas: gasPrice,
            maxPriorityFeePerGas: 0n,
            // Some calldata so CALLDATASIZE/CALLDATACOPY in our contract has data
            data: "0x" + "ab".repeat(32),
        };
        signed.push(await wallet.signTransaction(tx));
    }

    console.log("Submitting...");
    const t0 = Date.now();
    const hashes = new Array(signed.length);
    const CHUNK = 64;
    for (let i = 0; i < signed.length; i += CHUNK) {
        const batch = [];
        for (let j = 0; j < CHUNK && (i + j) < signed.length; j++) {
            const idx = i + j;
            batch.push(rpc(provider, "eth_sendRawTransaction", [signed[idx]])
                .then((h) => { hashes[idx] = h; })
                .catch((e) => { if (idx < 3) console.error(`submit ${idx} failed: ${e.message?.slice(0, 100)}`); }));
        }
        await Promise.all(batch);
    }
    const succeeded = hashes.filter((h) => h).length;
    console.log(`Submitted ${succeeded}/${signed.length} in ${((Date.now() - t0) / 1000).toFixed(1)}s.`);

    let lastIdx = signed.length - 1;
    while (lastIdx >= 0 && !hashes[lastIdx]) lastIdx--;
    if (lastIdx < 0) { console.error("No txs accepted."); process.exit(1); }
    console.log(`Waiting for receipt of idx=${lastIdx}...`);
    let lastReceipt = null;
    while (!lastReceipt) {
        await new Promise((r) => setTimeout(r, 500));
        lastReceipt = await provider.getTransactionReceipt(hashes[lastIdx]);
    }
    console.log(`Last mined in block ${lastReceipt.blockNumber}.`);

    const blockNums = new Set();
    const sample = [0, Math.floor(succeeded * 0.25), Math.floor(succeeded * 0.5), Math.floor(succeeded * 0.75), lastIdx];
    for (const idx of sample) {
        if (!hashes[idx]) continue;
        const r = await provider.getTransactionReceipt(hashes[idx]);
        if (r) blockNums.add(r.blockNumber);
    }
    const minBlock = Math.min(...blockNums);
    const maxBlock = Math.max(...blockNums);
    for (let bn = minBlock; bn <= maxBlock; bn++) blockNums.add(bn);
    const sortedBlocks = [...blockNums].sort((a, b) => a - b);

    console.log("");
    console.log(`Blocks: ${sortedBlocks.join(", ")}`);
    console.log("");

    for (const bn of sortedBlocks) {
        const block = await provider.getBlock(bn);
        if (!block || block.transactions.length === 0) continue;
        console.log(`=== Block ${bn}: ${block.transactions.length} txs ===`);
        const hexBn = "0x" + bn.toString(16);
        let traces;
        try {
            traces = await rpc(provider, "debug_traceBlockByNumber", [hexBn, { tracer: "executionTracer" }]);
        } catch (e) { console.error(`  trace failed: ${e.message?.slice(0, 200)}`); continue; }

        let nonempty = 0, empty = 0, firstEmpty = -1;
        for (let i = 0; i < traces.length; i++) {
            const r = traces[i].result;
            const gas = parseInt(r.gas ?? "0");
            const rt = Number(r.weightConsumed?.ref_time ?? 0);
            const isEmpty = gas === 0 && rt === 0;
            if (isEmpty) { if (firstEmpty < 0) firstEmpty = i; empty++; }
            else nonempty++;
        }
        console.log(`  Trace entries: ${traces.length}  Non-empty: ${nonempty}  Empty: ${empty}  (first empty at idx ${firstEmpty})`);
        const show = (i, label) => {
            if (i < 0 || i >= traces.length) return;
            const r = traces[i].result;
            console.log(`  [${label} @${i}] gas=${r.gas} weightConsumed=${JSON.stringify(r.weightConsumed)} structLogs=${r.structLogs?.length ?? 0} failed=${r.failed}`);
        };
        show(0, "first");
        show(Math.floor(traces.length / 4), "25%");
        show(Math.floor(traces.length / 2), "50%");
        show(Math.floor(3 * traces.length / 4), "75%");
        if (firstEmpty > 0) show(firstEmpty - 1, "last non-empty");
        if (firstEmpty >= 0) show(firstEmpty, "first empty");
        show(traces.length - 1, "last");
        console.log("");
    }
}

main().catch((e) => { console.error(e); process.exit(1); });
