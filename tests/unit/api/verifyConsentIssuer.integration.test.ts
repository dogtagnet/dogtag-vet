import {afterAll, afterEach, beforeAll, describe, expect, it, vi} from "vitest";
import mongoose from "mongoose";
import {startEphemeralMongod, stopEphemeralMongod, type EphemeralMongod} from "../helpers/ephemeralMongod";

/**
 * `POST /v1/verify/consent`: the Dog Tag's root is checked as valid by the clone that ISSUED it (found from the root, as the contract
 * `VerificationRegistryConsent` and the records route do), not by this clinic's own clone. The chain reads are stood in for; own ephemeral mongod.
 */
vi.mock("@/lib/chainRead", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/chainRead")>();
  return {...actual, readNullifierConsumed: vi.fn(), readProfileRoot: vi.fn(), readRootIssuer: vi.fn(), readIsValidRoot: vi.fn()};
});

import * as chainRead from "@/lib/chainRead";
import {connectToDatabase} from "@/lib/db";
import {ClinicSettings} from "@/lib/models/ClinicSettings";
import {VerifySession} from "@/lib/models/VerifySession";
import {POST} from "@/app/v1/verify/consent/route";

process.env.VERIFICATION_REGISTRY_ADDRESS = "0x00000000000000000000000000000000000ee601";
process.env.DOGTAG_SBT_ADDRESS = "0x00000000000000000000000000000000005b7000";
process.env.VET_ISSUER_FACTORY_ADDRESS = "0x0000000000000000000000000000000000fac10e";
const OUR_CLONE = "0x0000000000000000000000000000000000c10be5";
const OTHER_CLONE = "0x0000000000000000000000000000000000c10be6";
const ZERO = "0x0000000000000000000000000000000000000000";
const RELAYER = "0x0000000000000000000000000000000000000acc";
const ROOT = `0x${"ab".repeat(32)}`;

let ephemeral: EphemeralMongod;
beforeAll(async () => {
  ephemeral = await startEphemeralMongod("dogtag-vet-consent-issuer");
  process.env.MONGODB_URI = ephemeral.uri;
  await connectToDatabase();
  expect(mongoose.connection.port).toBe(ephemeral.port);
}, 90_000);
afterAll(async () => {
  await mongoose.connection.close();
  await stopEphemeralMongod(ephemeral);
});
afterEach(async () => {
  await Promise.all([VerifySession.deleteMany({}), ClinicSettings.deleteMany({})]);
  vi.mocked(chainRead.readNullifierConsumed).mockReset();
  vi.mocked(chainRead.readProfileRoot).mockReset();
  vi.mocked(chainRead.readRootIssuer).mockReset();
  vi.mocked(chainRead.readIsValidRoot).mockReset();
});

/** A session and a clinic with its own clone; the chain says the tag's root is `ROOT`, issued by `issuer`, and each clone answers from `validAt`. */
async function arrange(issuer: string, validAt: Record<string, boolean>) {
  await ClinicSettings.create({_id: "singleton", cloneAddress: OUR_CLONE, businessProfile: {name: "Clinic B"}});
  const now = Math.floor(Date.now() / 1000);
  const session = await VerifySession.create({
    token: "a".repeat(32), relayerAddress: RELAYER, purpose: "boarding", recordType: "DOG_PROFILE",
    challenge: {dogTagId: "424242", deadline: now + 600, consentNonce: "n"}, status: "pending", disclosedKeyPaths: [],
  });
  vi.mocked(chainRead.readNullifierConsumed).mockResolvedValue(false);
  vi.mocked(chainRead.readProfileRoot).mockResolvedValue(ROOT);
  vi.mocked(chainRead.readRootIssuer).mockResolvedValue(issuer as `0x${string}`);
  vi.mocked(chainRead.readIsValidRoot).mockImplementation(async (clone) => validAt[clone as string] ?? false);
  return {session, now};
}

function consent(now: number) {
  const pubSignals = ["424242", "1", BigInt(RELAYER).toString(), "99", "5", "6", String(now + 600)];
  const proof = {a: ["1", "2"], b: [["1", "2"], ["3", "4"]], c: ["1", "2"], pubSignals};
  return POST(new Request("http://localhost/v1/verify/consent", {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({exportToken: "a".repeat(32), proof})}));
}

describe("POST /v1/verify/consent: tag validity is asked of the issuing clone", () => {
  it("accepts a Dog Tag whose root ANOTHER clinic's clone issued and holds as valid", async () => {
    const {now} = await arrange(OTHER_CLONE, {[OTHER_CLONE]: true});
    const res = await consent(now);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({verified: true});
    expect(chainRead.readIsValidRoot).toHaveBeenCalledWith(OTHER_CLONE, ROOT);
  });

  it("refuses with tag_not_active a root that its issuing clone revoked", async () => {
    const {now} = await arrange(OTHER_CLONE, {[OTHER_CLONE]: false, [OUR_CLONE]: true});
    const res = await consent(now);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({error: {code: "tag_not_active"}});
  });

  it("refuses with tag_not_active a root that has no issuer", async () => {
    const {now} = await arrange(ZERO, {[OUR_CLONE]: true});
    const res = await consent(now);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({error: {code: "tag_not_active"}});
  });

  it("this clinic's own Dog Tag behaves as before: valid is accepted, revoked is refused", async () => {
    const {now} = await arrange(OUR_CLONE, {[OUR_CLONE]: true});
    expect((await consent(now)).status).toBe(200);
    await VerifySession.deleteMany({});
    await ClinicSettings.deleteMany({});
    const again = await arrange(OUR_CLONE, {[OUR_CLONE]: false});
    const res = await consent(again.now);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({error: {code: "tag_not_active"}});
  });

  it("answers chain_unreadable (503) when the issuer cannot be read", async () => {
    const {now} = await arrange(OTHER_CLONE, {[OTHER_CLONE]: true});
    vi.mocked(chainRead.readRootIssuer).mockRejectedValue(new Error("rpc down"));
    const res = await consent(now);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({error: {code: "chain_unreadable"}});
  });
});
