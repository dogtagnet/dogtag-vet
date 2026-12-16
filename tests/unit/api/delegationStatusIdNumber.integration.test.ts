import {afterAll, afterEach, beforeAll, describe, expect, it, vi} from "vitest";
import {randomUUID} from "node:crypto";
import mongoose from "mongoose";
import {buildMerkle, hashLeaf, hexToBytes, toHex32, TypeTag, type OpenedLeaf, type TypedScalar} from "@dogtag/standard";
import {startEphemeralMongod, stopEphemeralMongod, type EphemeralMongod} from "../helpers/ephemeralMongod";

/**
 * Order PRIV1, half A: the whole JSON answer of `GET /d/:token/status` for a second owner holds
 * neither the key path `owner.identity.docNumber` nor the first owner's ID document number (its
 * value or its salt), while the name and the country stay readable. Same isolation as
 * `delegationStatusBundle.integration.test.ts` (own ephemeral mongod, chain read mocked).
 */
vi.mock("@/lib/chainRead", async () => {
  const actual = await vi.importActual<typeof import("@/lib/chainRead")>("@/lib/chainRead");
  return {...actual, readDelegationLeaves: vi.fn()};
});

import {readDelegationLeaves} from "@/lib/chainRead";
import {connectToDatabase} from "@/lib/db";
import {DelegationSession} from "@/lib/models/DelegationSession";
import {Pet} from "@/lib/models/Pet";
import {createTagArtifact, type CreateTagArtifactInput} from "@/lib/tags/artifact";
import {TagArtifact} from "@/lib/models/TagArtifact";
import {GET as publicStatusGET} from "@/app/d/[token]/status/route";

let ephemeral: EphemeralMongod;

beforeAll(async () => {
  ephemeral = await startEphemeralMongod("dogtag-vet-delegation-id-number");
  process.env.MONGODB_URI = ephemeral.uri;
  process.env.DELEGATION_REGISTRY_ADDRESS = `0x${"5".repeat(40)}`;
  await connectToDatabase();
  expect(mongoose.connection.host).toBe("127.0.0.1");
  expect(mongoose.connection.port).toBe(ephemeral.port);
  await TagArtifact.init(); // the unique `root` index builds in the background - wait for it.
}, 90_000);

afterAll(async () => {
  await mongoose.connection.close();
  await stopEphemeralMongod(ephemeral);
  delete process.env.DELEGATION_REGISTRY_ADDRESS;
});

afterEach(async () => {
  await Promise.all([DelegationSession.deleteMany({}), Pet.deleteMany({}), TagArtifact.deleteMany({})]);
  vi.mocked(readDelegationLeaves).mockReset();
});

const ISSUER_CLONE = "0x7b9bf16f0e39adf8c38d8491f4c7e9c17e85d703";
const CLINIC_NAME = "Example Vet Clinic";

async function seedConfirmedAddSession(petId: string, dogTagIdField: string, commitment: string): Promise<string> {
  const token = randomUUID().replace(/-/g, "").slice(0, 32);
  const now = Math.floor(Date.now() / 1000);
  await DelegationSession.create({
    token,
    registrationId: randomUUID(),
    kind: "add",
    petId,
    dogTagIdField,
    clientId: randomUUID(),
    clinic: ISSUER_CLONE,
    chainId: 135,
    clinicName: CLINIC_NAME,
    maskedTargetName: "J***** R******",
    commitment: commitment.toLowerCase(),
    wallet: `0x${"1".repeat(40)}`,
    issuedAt: now - 60,
    blockNumber: 1,
    deadline: now + 600,
    status: "confirmed",
    consumed: true,
    consumedAt: now - 30,
  });
  return token;
}

function sixteenSlots(activeCommitment: `0x${string}`): `0x${string}`[] {
  const zero = `0x${"0".repeat(64)}` as const;
  const slots: `0x${string}`[] = Array.from({length: 16}, () => zero);
  slots[0] = activeCommitment;
  return slots;
}

function buildFixture(): {leaves: OpenedLeaf[]; reservedLeafHashes: string[]; root: string} {
  const salt = (n: number) => new Uint8Array(16).fill(n);
  const saltHexOf = (n: number) => ("0x" + Array.from(salt(n)).map((b) => b.toString(16).padStart(2, "0")).join("")) as `0x${string}`;
  const leaves: OpenedLeaf[] = [
    {keyPath: "credentialSubject.name", saltHex: saltHexOf(12), tag: TypeTag.String, value: "Blaze"},
    {keyPath: "owner.identity.fullName", saltHex: saltHexOf(21), tag: TypeTag.String, value: "Jordan Alvarez"},
    {keyPath: "owner.identity.country", saltHex: saltHexOf(22), tag: TypeTag.String, value: "Singapore"},
    {keyPath: "owner.identity.docNumber", saltHex: saltHexOf(23), tag: TypeTag.String, value: "S2468135M"},
  ];
  const reservedLeafHashes = [
    toHex32(hashLeaf("owner.address", salt(201), {tag: TypeTag.Bytes, value: new Uint8Array([1])} as TypedScalar)),
    toHex32(hashLeaf("owner.consentKey", salt(202), {tag: TypeTag.Bytes, value: new Uint8Array([2])} as TypedScalar)),
    toHex32(hashLeaf("owner.secret", salt(203), {tag: TypeTag.Bytes, value: new Uint8Array([3])} as TypedScalar)),
  ];
  const fields = [
    ...reservedLeafHashes.map((h) => BigInt(h)),
    ...leaves.map((l) => hashLeaf(l.keyPath, hexToBytes(l.saltHex), {tag: l.tag, value: l.value} as TypedScalar)),
  ];
  return {leaves, reservedLeafHashes, root: toHex32(buildMerkle(fields).root)};
}

describe("GET /d/:token/status - the first owner's ID document number never reaches a second owner", () => {
  it("the whole JSON answer holds neither the key path nor the number's value nor its salt; the name and country stay", async () => {
    const petId = randomUUID();
    const dogTagIdField = "737373";
    const commitment = `0x${"ab".repeat(32)}` as `0x${string}`;
    await Pet.create({petId, name: "Blaze", ownerClientIds: [], searchKey: "blaze"});
    const fixture = buildFixture();
    const created = await createTagArtifact({
      petId,
      dogTagIdDec: dogTagIdField,
      dogTagIdField,
      root: fixture.root,
      protocolVersion: "dogtag-v2/1",
      schemaId: "https://dogtag.io/schemas/dog-profile/v1",
      leaves: fixture.leaves,
      reservedLeafHashes: fixture.reservedLeafHashes,
      expectedIdentityLeaves: fixture.leaves.filter((l) => l.keyPath.startsWith("owner.identity.")),
      source: "issued_here",
      issuerClone: ISSUER_CLONE,
      now: Math.floor(Date.now() / 1000),
    } satisfies CreateTagArtifactInput);
    expect(created.ok).toBe(true);
    vi.mocked(readDelegationLeaves).mockResolvedValue(sixteenSlots(commitment));

    const token = await seedConfirmedAddSession(petId, dogTagIdField, commitment);
    const res = await publicStatusGET(new Request(`https://vet.example.com/d/${token}/status`), {params: Promise.resolve({token})});
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text).status).toBe("added");
    expect(text).not.toContain("owner.identity.docNumber");
    expect(text).not.toContain("S2468135M");
    expect(text).not.toContain(fixture.leaves[3]!.saltHex);
    expect(text).toContain("Jordan Alvarez");
    expect(text).toContain("Singapore");
    const bundle = JSON.parse(text).bundle as {disclosed: unknown[]; obfuscatedLeafHashes: string[]};
    expect(bundle.disclosed).toHaveLength(3);
    expect(bundle.obfuscatedLeafHashes).toHaveLength(1);
  });
});
