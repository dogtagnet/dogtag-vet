import {keccak256, toBytes} from "viem";

/** The BN254 scalar field modulus: every public input of a proof is a number strictly below it. */
export const BN254_SCALAR_FIELD_MODULUS =
  21888242871839275222246405745257275088548364400416034343698204186575808495617n;

/**
 * The key of the right to verify for a purpose word: the keccak256 of the word's UTF-8 bytes,
 * REDUCED modulo the BN254 field size, as a 0x word of 64 hex digits.
 *
 * Why reduced: the zero-knowledge proof carries the purpose as a public input, and a public
 * input is a field element (below the field size). The chain accepts a proof only when the
 * sender holds `canVerify(bytes32(pub[P_PURPOSE]), sender)`, so the right is checked under the
 * value the proof can carry. The whole keccak256 is the same only for about one word in five.
 * The word is hashed exactly as given: the start route stores it trimmed and the phone proves
 * that text, and the admin portal grants the trimmed label under this same key.
 */
export function verifyRightKey(purposeWord: string): `0x${string}` {
  const reduced = BigInt(keccak256(toBytes(purposeWord))) % BN254_SCALAR_FIELD_MODULUS;
  return `0x${reduced.toString(16).padStart(64, "0")}`;
}
