import {keccak256, toBytes} from "viem";

export const BN254_SCALAR_FIELD_MODULUS =
  21888242871839275222246405745257275088548364400416034343698204186575808495617n;

/** Stub of the pre-cure behaviour (the whole keccak256); replaced by the cure. */
export function verifyRightKey(purposeWord: string): `0x${string}` {
  return keccak256(toBytes(purposeWord));
}
