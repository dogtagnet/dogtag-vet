import type {Address} from "viem";
import {readIsValidRoot, readRootIssuer} from "@/lib/chainRead";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/**
 * Whether a record root is valid in the clone that ISSUED it, found from the root through the issuer factory's `rootIssuer`, as
 * `VerificationRegistryConsent` does on chain (`rootIndex.rootIssuer(root)` then `isValid(root)`) and as `POST /v/:token/complete` does.
 * A root with no issuer is not valid. A chain that cannot be read throws (the caller answers 503), never a guessed answer.
 */
export async function readRootValidInIssuingClone(factoryAddress: Address, root: string): Promise<boolean> {
  const issuer = await readRootIssuer(factoryAddress, root);
  if (!issuer || issuer.toLowerCase() === ZERO_ADDRESS) return false;
  return readIsValidRoot(issuer, root);
}
