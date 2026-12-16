import "server-only";
import type {PaymentChainKey} from "@/lib/chains";
import type {RpcOverrides} from "@/lib/models/ClinicSettings";
import {paymentPublicClient} from "@/lib/paymentChainRead";

const TIP_READ_TIMEOUT_MS = 5000;

/**
 * The chain's block number right now, read through the same client the watcher uses, or `null`
 * when the node cannot be reached within a few seconds. Used to stamp an invoice's rail with the
 * block it was made at (`OpenRail.openedAtBlock`); a `null` never stops an invoice from being made
 * - the watcher stamps that rail itself on its first tick instead.
 */
export async function readChainTip(chainKey: PaymentChainKey, rpcOverrides: RpcOverrides | undefined): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const client = paymentPublicClient(chainKey, rpcOverrides);
    const tip = await Promise.race([
      client.getBlockNumber(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("chain tip read timed out")), TIP_READ_TIMEOUT_MS);
      }),
    ]);
    return Number(tip);
  } catch (err) {
    console.error(`[payments] could not read the ${chainKey} block number while making an invoice:`, err);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
