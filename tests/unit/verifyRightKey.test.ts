import {describe, expect, it} from "vitest";
import {keccak256, toBytes} from "viem";
import {BN254_SCALAR_FIELD_MODULUS, verifyRightKey} from "@/lib/verifyRightKey";

const whole = (word: string) => keccak256(toBytes(word));

describe("verifyRightKey", () => {
  it("leaves a word whose keccak256 is below the field size unchanged", () => {
    expect(BigInt(whole("boarding_intake"))).toBeLessThan(BN254_SCALAR_FIELD_MODULUS);
    expect(verifyRightKey("boarding_intake")).toBe("0x0d35de973921c6fca6d7ad626fe13c4017a093733a6a21689b631b2c61b1c18d");
  });

  it("reduces a word whose keccak256 is not below the field size", () => {
    expect(BigInt(whole("boarding"))).toBeGreaterThanOrEqual(BN254_SCALAR_FIELD_MODULUS);
    const key = verifyRightKey("boarding");
    expect(key).not.toBe(whole("boarding"));
    expect(BigInt(key)).toBe(BigInt(whole("boarding")) % BN254_SCALAR_FIELD_MODULUS);
    expect(key).toBe("0x2303a8084f7334c58668fa5826b68c77cb38b341728745ff9fd82928dd060164");
  });

  it("is always below the field size and 64 hex digits", () => {
    for (const word of ["boarding", "grooming", "vet_visit", "daycare_intake", "DOG_PROFILE", "VACCINATION", "age-verification", "x"]) {
      const key = verifyRightKey(word);
      expect(key).toMatch(/^0x[0-9a-f]{64}$/);
      expect(BigInt(key)).toBeLessThan(BN254_SCALAR_FIELD_MODULUS);
    }
  });
});
