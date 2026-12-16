import "server-only";
import type {Address} from "viem";
import {Payment, type PaymentDoc} from "@/lib/models/Payment";
import {Client, type ClientDoc} from "@/lib/models/Client";
import {PaymentChainCursor} from "@/lib/models/PaymentChainCursor";
import {getClinicSettings, type RpcOverrides} from "@/lib/models/ClinicSettings";
import {getBookingSettings} from "@/lib/models/Availability";
import {getServerEnv} from "@/lib/env";
import {paymentPublicClient} from "@/lib/paymentChainRead";
import {erc20Abi} from "@/lib/abi";
import {ALL_CHAIN_KEYS} from "@/lib/payments/tokenRegistry";
import {matchTransfers, transferKey, type ObservedTransfer, type OpenRail} from "@/lib/payments/match";
import {markPaymentPaidFromChain, sweepExpiredPayments} from "@/lib/payments/markPaid";
import {sendPaymentPaidEmails} from "@/lib/payments/emails";
import type {PaymentChainKey} from "@/lib/chains";

/** Env var name per payment chain, for the confirmation depth and the per-iteration scan chunk
 * size - a `Record`, not a single constant, so a future second chain (plans/
 * wp4.18-roax-payments.md section 7) adds a case here rather than forcing every reader to branch
 * on chain identity again the way the old four-chain "mainnet vs. testnet class" split once did. */
const CONFIRMATIONS_ENV: Record<PaymentChainKey, keyof ReturnType<typeof getServerEnv>> = {
  roax: "CONFIRMATIONS_ROAX",
};
const CHUNK_BLOCKS_ENV: Record<PaymentChainKey, keyof ReturnType<typeof getServerEnv>> = {
  roax: "PAYMENT_ACTIVITY_CHUNK_BLOCKS_ROAX",
};

function requiredConfirmations(chainKey: PaymentChainKey): number {
  return getServerEnv()[CONFIRMATIONS_ENV[chainKey]] as number;
}

function chunkBlocksFor(chainKey: PaymentChainKey): number {
  return getServerEnv()[CHUNK_BLOCKS_ENV[chainKey]] as number;
}

/**
 * Native-asset (PLASMA) transfers emit no logs, so - unlike the ERC-20 (RUSD) branch below, which
 * is one `getContractEvents` call regardless of range - detecting them means fetching each block's
 * full transaction list and filtering by `to`. This is materially heavier per block than a log
 * query, which is exactly why it only ever runs for a chain that currently has at least one OPEN
 * native-PLASMA rail (`nativeAddresses` empty => this function is never called), and only over the
 * small range this scan iteration actually needs (`PAYMENT_ACTIVITY_CHUNK_BLOCKS_ROAX`, a smaller
 * default than the ERC-20-only chunk size the old four-chain design used, for exactly this reason).
 * It also only sees top-level transactions - a native transfer made via an internal contract call
 * (a multisig, a relayer contract) is invisible to this scan, a real limitation acceptable at the
 * invoice volumes this template targets.
 *
 * Exported (alongside `scanErc20Transfers` below) purely for `tests/unit/watcher.test.ts`, which
 * drives both against a fake `PublicClient`-shaped object - `scanChain` below is the only
 * production caller.
 */
export async function scanNativeTransfers(
  client: ReturnType<typeof paymentPublicClient>,
  fromBlock: bigint,
  toBlock: bigint,
  nativeAddresses: Set<string>,
): Promise<ObservedTransfer[]> {
  const transfers: ObservedTransfer[] = [];
  for (let b = fromBlock; b <= toBlock; b++) {
    const block = await client.getBlock({blockNumber: b, includeTransactions: true});
    for (const tx of block.transactions) {
      if (typeof tx === "string") continue; // includeTransactions:true always expands them; guard for the type
      if (!tx.to || !nativeAddresses.has(tx.to.toLowerCase())) continue;
      transfers.push({
        to: tx.to,
        tokenAddress: undefined,
        amountBase: tx.value.toString(),
        blockNumber: Number(b),
        txHash: tx.hash,
        from: tx.from,
      });
    }
  }
  return transfers;
}

/** RUSD's Transfer-log scan - the same path USDC/USDT used on the four now-removed chains, unchanged
 * apart from now running on ROAX. See `scanNativeTransfers` above for why this one is exported too. */
export async function scanErc20Transfers(
  client: ReturnType<typeof paymentPublicClient>,
  fromBlock: bigint,
  toBlock: bigint,
  tokenAddresses: string[],
  receivingAddresses: string[],
): Promise<ObservedTransfer[]> {
  if (tokenAddresses.length === 0) return [];
  const logs = await client.getContractEvents({
    address: tokenAddresses as Address[],
    abi: erc20Abi,
    eventName: "Transfer",
    args: {to: receivingAddresses as Address[]},
    fromBlock,
    toBlock,
  });
  return logs.map((log) => {
    const args = log.args as {from?: Address; to?: Address; value?: bigint};
    return {
      to: (args.to ?? "").toString(),
      tokenAddress: log.address,
      amountBase: (args.value ?? 0n).toString(),
      blockNumber: Number(log.blockNumber),
      txHash: log.transactionHash!,
      from: (args.from ?? "").toString(),
      logIndex: log.logIndex === null || log.logIndex === undefined ? undefined : Number(log.logIndex),
    };
  });
}

async function scanChain(chainKey: PaymentChainKey, rails: OpenRail[], rpcOverrides: RpcOverrides): Promise<void> {
  const client = paymentPublicClient(chainKey, rpcOverrides);
  const latest = await client.getBlockNumber();
  const confirmations = requiredConfirmations(chainKey);

  // A rail made while the node was unreachable (`openedAtBlock === null`) is stamped with this
  // tick's tip: from now on only a transfer in a LATER block can pay it. A real payment made
  // between the invoice and this tick is not matched (staff mark it paid by hand), the price of
  // never letting an unmarked rail be paid by an older transfer. `$type: "null"` matches only an
  // explicit null, never a rail made before the rule shipped (whose field is absent).
  const unstamped = rails.filter((r) => r.openedAtBlock === null);
  if (unstamped.length > 0) {
    for (const rail of unstamped) {
      await Payment.updateOne(
        {paymentId: rail.paymentId, status: "pending"},
        {$set: {"crypto.$[r].openedAtBlock": Number(latest)}},
        {arrayFilters: [{"r.chainKey": chainKey, "r.openedAtBlock": {$type: "null"}}]},
      );
      rail.openedAtBlock = Number(latest);
    }
  }

  const cursorDoc = await PaymentChainCursor.findById(chainKey).lean<{blockNumber: number}>();
  // First-ever observation of this chain skips straight to the tip rather than scanning history -
  // this cursor is independent of `ClinicSettings.activityCursorBlock` (the identity-chain event
  // follower's own cursor, which DOES scan from genesis - see src/worker/index.ts's doc comment),
  // even though both now watch the same underlying ROAX chain: a brand-new payment watcher has no
  // reason to retroactively rescan invoices that predate it. Any payment created before the
  // watcher first ran simply relies on staff being able to manually mark it paid instead.
  const isFirstObservation = !cursorDoc;
  const fromBlock = cursorDoc ? BigInt(cursorDoc.blockNumber) + 1n : latest;
  const safeTip = latest > BigInt(confirmations) ? latest - BigInt(confirmations) : 0n;
  if (fromBlock > latest) {
    await PaymentChainCursor.updateOne({_id: chainKey}, {$set: {blockNumber: Number(safeTip)}}, {upsert: true});
    return;
  }

  const chunk = BigInt(chunkBlocksFor(chainKey));
  const toBlock = fromBlock + chunk - 1n > latest ? latest : fromBlock + chunk - 1n;

  const erc20Rails = rails.filter((r) => r.tokenAddress !== undefined);
  const nativeRails = rails.filter((r) => r.tokenAddress === undefined);
  const tokenAddresses = Array.from(new Set(erc20Rails.map((r) => r.tokenAddress!)));
  const erc20ReceivingAddresses = Array.from(new Set(erc20Rails.map((r) => r.receivingAddress)));
  const nativeAddresses = new Set(nativeRails.map((r) => r.receivingAddress.toLowerCase()));

  const [erc20Transfers, nativeTransfers] = await Promise.all([
    scanErc20Transfers(client, fromBlock, toBlock, tokenAddresses, erc20ReceivingAddresses),
    nativeAddresses.size > 0 ? scanNativeTransfers(client, fromBlock, toBlock, nativeAddresses) : Promise.resolve([]),
  ]);

  const matches = matchTransfers([...erc20Transfers, ...nativeTransfers], rails, Number(latest), confirmations);

  for (const match of matches) {
    const updated = await markPaymentPaidFromChain(match.paymentId, {
      chainKey: match.chainKey,
      token: match.token,
      txHash: match.transfer.txHash,
      from: match.transfer.from,
      amountBase: match.transfer.amountBase,
      blockNumber: match.transfer.blockNumber,
      confirmedAt: new Date(),
      transferKey: transferKey(match.transfer),
    });
    if (!updated) continue; // already settled by a concurrent path (manual mark-paid, another tick)
    const [settings, bookingSettings, clientDoc] = await Promise.all([
      getClinicSettings(),
      getBookingSettings(),
      updated.clientId ? Client.findOne({clientId: updated.clientId}).lean<ClientDoc>() : Promise.resolve(null),
    ]);
    // Best-effort, same reasoning as the manual mark-paid route: the payment is already durably
    // paid on chain, so a notification failure must never abort this scan iteration - that would
    // leave the cursor unadvanced and later matches in this same range unprocessed until the next
    // tick re-derives them, for no benefit (the paid status itself is not at risk).
    try {
      await sendPaymentPaidEmails(
        updated,
        settings.businessProfile,
        clientDoc ? {name: clientDoc.name, email: clientDoc.email} : undefined,
        bookingSettings.timezone,
      );
    } catch (err) {
      console.error(`[watcher] payment ${updated.paymentId} marked paid but notification email failed:`, err);
    }
  }

  // Only advance the persisted cursor to the safe (confirmed) tip, never past it - a block within
  // the confirmation window is deliberately re-scanned on the next tick until it matures, per
  // match.ts's doc comment on why the matcher itself, not cursor placement, is what enforces the
  // confirmation threshold.
  //
  // Bug fixed by this wave's own e2e spec (roax-payment.spec.ts), the first thing to ever drive
  // this function through more than one real tick: `newCursor >= fromBlock - 1n` is the right
  // no-regression guard on every LATER tick (there, fromBlock IS cursorDoc.blockNumber + 1, so the
  // check is exactly "don't write a value less than the cursor already on disk") - but on the
  // FIRST-EVER tick, fromBlock is redefined to `latest` (no real cursor exists yet to regress
  // from), and `newCursor = safeTip = latest - confirmations` is ALWAYS less than `fromBlock - 1 =
  // latest - 1` whenever confirmations >= 2 - the shipped default for every confirmations env
  // value this app has ever had (CONFIRMATIONS_ROAX included). The guard failed on every single
  // first-ever tick, so the cursor was NEVER durably written, so every subsequent tick ALSO ran in
  // first-ever mode forever (always rescanning only the CURRENT tip, one block, never returning to
  // an already-passed block) - a transfer that had already landed by the first tick could never be
  // rediscovered on any later tick, no matter how many ran. `isFirstObservation` bypasses the
  // regression guard exactly once, for exactly the case where there is nothing to regress from.
  const newCursor = toBlock < safeTip ? toBlock : safeTip;
  if (isFirstObservation || newCursor >= fromBlock - 1n) {
    await PaymentChainCursor.updateOne({_id: chainKey}, {$set: {blockNumber: Number(newCursor)}}, {upsert: true});
  }
}

/** One tick of the payment watcher: expiry sweep, then a scan of every payment chain that
 * currently has at least one open (`pending`) crypto rail. Called on its own `setInterval` in
 * `src/worker/index.ts`, independent of that file's pre-existing chain-activity follower loop. */
export async function runPaymentWatcherOnce(): Promise<void> {
  await sweepExpiredPayments(Math.floor(Date.now() / 1000));

  const openPayments = await Payment.find({status: "pending"}).lean<PaymentDoc[]>();
  if (openPayments.length === 0) return;

  const settings = await getClinicSettings();
  const openRails: OpenRail[] = openPayments.flatMap((p) =>
    p.crypto.map((c) => ({
      paymentId: p.paymentId,
      chainKey: c.chainKey,
      token: c.token,
      tokenAddress: c.tokenAddress,
      receivingAddress: c.receivingAddress,
      amountBase: c.amountBase,
      openedAtBlock: c.openedAtBlock,
    })),
  );

  for (const chainKey of ALL_CHAIN_KEYS) {
    const rails = openRails.filter((r) => r.chainKey === chainKey);
    if (rails.length === 0) continue;
    try {
      await scanChain(chainKey, rails, settings.rpcOverrides);
    } catch (err) {
      console.error(`[payment-watcher] scan failed for ${chainKey}`, err);
    }
  }
}
