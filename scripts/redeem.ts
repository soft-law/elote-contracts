// Redeems a holder's shares of a pool for the asset at the current NAV: the exit of a position.
// It first simulates the redemption and prints what it would pay; that amount becomes the
// redemption's floor (`min_assets_out`), so a NAV that moved in between refuses it.
//
//   npx tsx scripts/redeem.ts --cluster local|devnet --pool <address>
//        (--holder-keypair <path> | --holder <address> --dry-run) [--shares <n>|all] [--dry-run] [--yes]
//
// --shares     shares to redeem, up to 6 decimals; all (the default) redeems the whole balance
// --dry-run    simulates and prints; sends nothing and needs no key, only the holder's address
// --yes        send without asking when the cluster is not this machine
//
// The program pays at most what the vault holds: a redemption above it fails (InsufficientLiquidity)
// and the holder redeems less. A paused pool refuses. ELOTE_RPC overrides the cluster's RPC URL.
// Keys are never printed, only addresses.
//
// Demo on Solana devnet with test assets. Not an offer of securities.
import {
  type Address,
  type TransactionSigner,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS, getCreateAssociatedTokenIdempotentInstructionAsync } from "@solana-program/token";
import { getRedeemInstructionAsync } from "../clients/js/src/index.ts";
import { DISCLAIMER, arg, checkFlags, cluster, confirmCluster, explorer, fail, flag, fmt, loadSigner, parseAmount, required, sendOrFail } from "./lib/cli.ts";
import { ataOf, loadPool } from "./lib/pool.ts";

checkFlags(["cluster", "pool", "holder-keypair", "holder", "shares", "dry-run", "yes"]);
const c = cluster();
const dryRun = flag("dry-run");
const poolAddress = address(required("pool"));
const keyFile = arg("holder-keypair");
if (keyFile === undefined && !dryRun) fail("--holder-keypair is required to send; --holder <address> works with --dry-run only");
if (keyFile !== undefined && arg("holder") !== undefined) fail("give --holder-keypair or --holder, not both");
const holder: TransactionSigner = keyFile !== undefined ? await loadSigner("holder", keyFile) : createNoopSigner(address(required("holder")));

const pool = await loadPool(c, poolAddress);
if (pool.paused) fail("the pool is paused: redemptions are blocked until the council resumes it");
const shareAccount = await ataOf(holder.address, pool.shareMint);
const assetAccount = await ataOf(holder.address, pool.assetMint);

const balanceOf = async (account: Address): Promise<bigint> => {
  const { value } = await c.rpc.getAccountInfo(account, { encoding: "base64", commitment: "confirmed" }).send();
  return value === null ? 0n : Buffer.from(value.data[0], "base64").readBigUInt64LE(64);
};
const held = await balanceOf(shareAccount);
if (held === 0n) fail(`${holder.address} holds no shares of this pool`);
const sharesArg = arg("shares") ?? "all";
const shares = sharesArg === "all" ? held : parseAmount("shares", sharesArg);
if (shares > held) fail(`the holder has ${fmt(held)} shares`);
const [assetBefore, vault] = [await balanceOf(assetAccount), await balanceOf(pool.vault)];

const instructions = async (minAssetsOut: bigint) => [
  await getCreateAssociatedTokenIdempotentInstructionAsync({ payer: holder, owner: holder.address, mint: pool.assetMint }),
  await getRedeemInstructionAsync({
    holder,
    pool: poolAddress,
    assetMint: pool.assetMint,
    shareMint: pool.shareMint,
    vault: pool.vault,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
    shareTokenProgram: TOKEN_PROGRAM_ADDRESS,
    holderShareAccount: shareAccount,
    holderAssetAccount: assetAccount,
    shares,
    minAssetsOut,
  }),
];

// What the redemption pays now, from a simulation: the holder's asset balance after it.
const { value: blockhash } = await c.rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
const message = pipe(
  createTransactionMessage({ version: 0 }),
  (m) => setTransactionMessageFeePayerSigner(holder, m),
  (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
  async (m) => appendTransactionMessageInstructions(await instructions(0n), m)
);
const wire = getBase64EncodedWireTransaction(compileTransaction(await message));
const { value: sim } = await c.rpc
  .simulateTransaction(wire, {
    encoding: "base64",
    sigVerify: false,
    replaceRecentBlockhash: true,
    commitment: "confirmed",
    accounts: { encoding: "base64", addresses: [assetAccount] },
  })
  .send();
if (sim.err) {
  const reason = (sim.logs ?? []).find((l) => l.includes("Error Code:")) ?? JSON.stringify(sim.err, (_, v) => (typeof v === "bigint" ? v.toString() : v));
  fail(`the redemption would fail: ${reason}\n       the vault holds ${fmt(vault)}; redeem fewer shares if it is short`);
}
const assetAfter = Buffer.from(sim.accounts![0]!.data[0], "base64").readBigUInt64LE(64);
const assets = assetAfter - assetBefore;

console.log(
  [
    `pool         ${poolAddress}`,
    `holder       ${holder.address}`,
    `shares       ${fmt(shares)} of ${fmt(held)} held`,
    `pays now     ${fmt(assets)} of the asset (${pool.assetMint}); the vault holds ${fmt(vault)}`,
  ].join("\n")
);
if (dryRun) {
  console.log(`\ndry run: nothing was sent\n\n${DISCLAIMER}`);
  process.exit(0);
}

await confirmCluster(c, "redeem");
const signature = await sendOrFail(c, `redeem ${fmt(shares)} shares for at least ${fmt(assets)}`, holder as Awaited<ReturnType<typeof loadSigner>>, await instructions(assets));
console.log(
  [
    `shares left  ${fmt(await balanceOf(shareAccount))}`,
    `asset now    ${fmt(await balanceOf(assetAccount))}`,
    `signature    ${signature}`,
    `explorer     ${explorer(c, signature)}`,
  ].join("\n")
);
console.log(`\n${DISCLAIMER}`);
