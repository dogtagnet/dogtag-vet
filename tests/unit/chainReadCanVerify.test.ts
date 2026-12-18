import {beforeEach, describe, expect, it, vi} from "vitest";
import type {Address} from "viem";

/** The chain's client is stood in for (as in chainReadKinds.test.ts); this one records the arguments of each read. */
const reads: {functionName: string; args: unknown[]}[] = [];

vi.mock("viem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("viem")>();
  return {
    ...actual,
    createPublicClient: () => ({
      readContract: async ({functionName, args}: {functionName: string; args: unknown[]}) => {
        reads.push({functionName, args});
        return true;
      },
    }),
  };
});

import {purposeToBytes32, readCanVerify} from "@/lib/chainRead";
import {verifyRightKey} from "@/lib/verifyRightKey";
import {startVerifySessionSchema} from "@/lib/schemas/verifySession";

const REGISTRY = "0x00000000000000000000000000000000000e9157" as Address;
const RELAYER = "0x0000000000000000000000000000000000000acc" as Address;

beforeEach(() => {
  reads.length = 0;
});

describe("readCanVerify", () => {
  it("asks the chain with the reduced key, not the whole keccak256", async () => {
    await readCanVerify(REGISTRY, "boarding", RELAYER);
    expect(reads).toHaveLength(1);
    expect(reads[0]?.functionName).toBe("canVerify");
    expect(reads[0]?.args).toEqual([verifyRightKey("boarding"), RELAYER]);
    expect(reads[0]?.args[0]).not.toBe(purposeToBytes32("boarding"));
  });

  it("keeps purposeToBytes32 as the whole keccak256 for every other caller", () => {
    expect(purposeToBytes32("boarding")).toBe("0x5367f67b30a4d4ef3eb9400ea837e4d4f36c9b89ec40b690e3ba1ebccd060165");
  });
});

describe("startVerifySessionSchema purpose", () => {
  const base = {recordType: "DOG_PROFILE", relayerAddress: RELAYER};

  it("holds the purpose trimmed, as the admin hashes it, so the phone proves the text that was granted", () => {
    const parsed = startVerifySessionSchema.parse({...base, purpose: " boarding "});
    expect(parsed.purpose).toBe("boarding");
  });

  it("refuses a purpose of only spaces", () => {
    expect(startVerifySessionSchema.safeParse({...base, purpose: "   "}).success).toBe(false);
  });
});
