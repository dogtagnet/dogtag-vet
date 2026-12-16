import type {PaymentChainKey} from "@/lib/chains";
import type {PaymentToken} from "@/lib/models/Payment";

/** One observed on-chain transfer, already decoded to a chain-agnostic shape - an ERC-20
 * `Transfer` log or a native-asset transaction, normalized by the caller before this function ever
 * sees it. `tokenAddress` is `undefined` for a native transfer, matching `OpenRail.tokenAddress`'s
 * same convention so equality comparison needs no special-casing. */
export interface ObservedTransfer {
  to: string;
  tokenAddress?: string;
  amountBase: string;
  blockNumber: number;
  txHash: string;
  from: string;
  /** The transfer's place among its block's logs (an ERC-20 `Transfer` log); absent for a native
   * transfer, which emits none. Together with `txHash` it is the transfer's identity. */
  logIndex?: number;
}

/** The identity of one on-chain transfer: its transaction and, for a token transfer, its place
 * among the logs (one transaction may hold two real payments). A native transfer is the
 * transaction itself. Stored on `paidWith.transferKey`, where a partial unique index holds
 * "one transfer pays one invoice". */
export function transferKey(transfer: Pick<ObservedTransfer, "txHash" | "logIndex">): string {
  return `${transfer.txHash.toLowerCase()}:${transfer.logIndex === undefined ? "native" : transfer.logIndex}`;
}

/** One open payment's crypto rail, reduced to just what matching needs. */
export interface OpenRail {
  paymentId: string;
  chainKey: PaymentChainKey;
  token: PaymentToken;
  tokenAddress?: string;
  receivingAddress: string;
  amountBase: string;
  /**
   * The chain's block number when the invoice was made (read through the watcher's own client).
   * A transfer in a block at or before it can never pay this rail: the payer could not have
   * known an invoice that did not exist yet. Three states:
   * - a number: the mark;
   * - `null`: the node could not be reached when the invoice was made, so the watcher stamps the
   *   rail with its first tick's tip (`runPaymentWatcherOnce`); until then nothing matches it;
   * - `undefined`: an invoice made before this rule shipped, which has no mark and behaves as it
   *   always did until it is settled.
   */
  openedAtBlock?: number | null;
}

export interface PaymentMatch {
  paymentId: string;
  chainKey: PaymentChainKey;
  token: PaymentToken;
  transfer: ObservedTransfer;
  confirmations: number;
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** THE RULE: a transfer can pay a rail only if the rail was already open when the transfer's block
 * was made. Compared in the chain's own measure (block numbers), never by a clock or a block
 * timestamp. */
function rangeOpenFor(rail: OpenRail, transfer: ObservedTransfer): boolean {
  if (rail.openedAtBlock === undefined) return true; // made before the rule shipped: as before
  if (rail.openedAtBlock === null) return false; // not stamped yet
  return transfer.blockNumber > rail.openedAtBlock;
}

/**
 * The exact `(to, token, amountBase)` matcher wp4-vet.md's watcher section specifies, WITH the
 * confirmation-depth gate applied inline - this is deliberately the single function both the
 * production watcher and the unit tests call, so a passing test is proof the production code path
 * enforces confirmations, not a parallel check the watcher could bypass. `currentBlock` is the
 * chain tip the caller observed when it fetched `transfers`; a transfer included in the current tip
 * block itself has 1 confirmation, per `currentBlock - blockNumber + 1`.
 *
 * A wrong-amount transfer to the right address (or a right-amount transfer to an unrelated
 * address, or the right pair on the wrong token) is silently ignored - there is no "close enough"
 * fallback, by design: `amountBase`'s dust suffix exists precisely so only an exact match is ever
 * meaningful.
 */
export function matchTransfers(
  transfers: ObservedTransfer[],
  openRails: OpenRail[],
  currentBlock: number,
  requiredConfirmations: number,
): PaymentMatch[] {
  const matches: PaymentMatch[] = [];

  for (const transfer of transfers) {
    const confirmations = currentBlock - transfer.blockNumber + 1;
    if (confirmations < requiredConfirmations) continue;

    const rail = openRails.find(
      (r) =>
        sameAddress(r.receivingAddress, transfer.to) &&
        r.amountBase === transfer.amountBase &&
        rangeOpenFor(r, transfer) &&
        ((r.tokenAddress === undefined && transfer.tokenAddress === undefined) ||
          (r.tokenAddress !== undefined &&
            transfer.tokenAddress !== undefined &&
            sameAddress(r.tokenAddress, transfer.tokenAddress))),
    );
    if (!rail) continue;

    matches.push({paymentId: rail.paymentId, chainKey: rail.chainKey, token: rail.token, transfer, confirmations});
  }

  return matches;
}
