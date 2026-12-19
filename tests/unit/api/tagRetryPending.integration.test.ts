import {afterAll, afterEach, beforeAll, describe, expect, it, vi} from "vitest";
import {randomUUID} from "node:crypto";
import mongoose from "mongoose";
import {startEphemeralMongod, stopEphemeralMongod, type EphemeralMongod} from "../helpers/ephemeralMongod";

/**
 * `POST /api/tags/issue/:sessionId/retry` must hand out a fresh token only when the session's first `issueTag` try cannot land any more or never left.
 * A chain that cannot be read, or a first transaction that the node still knows and has not mined, leaves the session exactly as it was
 * (a second root for the same Dog Tag ID could never be anchored once the first lands). The chain reads are stood in for; own ephemeral mongod.
 */
vi.mock("@/auth", () => ({auth: vi.fn()}));
vi.mock("@/lib/mint/preflight", () => ({preflightIssuance: vi.fn()}));
vi.mock("@/lib/chainRead", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/chainRead")>();
  return {...actual, readProfileRoot: vi.fn(), readIsValidRoot: vi.fn(), readTxReceiptStatus: vi.fn(), readTxPoolStatus: vi.fn()};
});

import {auth} from "@/auth";
import * as chainRead from "@/lib/chainRead";
import {preflightIssuance} from "@/lib/mint/preflight";
import {connectToDatabase} from "@/lib/db";
import {Staff} from "@/lib/models/Staff";
import {ClinicSettings} from "@/lib/models/ClinicSettings";
import {MintSession} from "@/lib/models/MintSession";
import {BindToken} from "@/lib/models/BindToken";
import {POST as retryPOST} from "@/app/api/tags/issue/[sessionId]/retry/route";

process.env.DOGTAG_SBT_ADDRESS = "0x00000000000000000000000000000000005b7000";
const CLONE = "0x0000000000000000000000000000000000c10be5";
const OPERATOR = "0x0000000000000000000000000000000000000ff1";
const ROOT = `0x${"ab".repeat(32)}`;
const TX = `0x${"cd".repeat(32)}`;

let ephemeral: EphemeralMongod;
beforeAll(async () => {
  ephemeral = await startEphemeralMongod("dogtag-vet-retry-pending");
  process.env.MONGODB_URI = ephemeral.uri;
  await connectToDatabase();
  expect(mongoose.connection.port).toBe(ephemeral.port);
}, 90_000);
afterAll(async () => {
  await mongoose.connection.close();
  await stopEphemeralMongod(ephemeral);
});
afterEach(async () => {
  await Promise.all([Staff.deleteMany({}), ClinicSettings.deleteMany({}), MintSession.deleteMany({}), BindToken.deleteMany({})]);
  vi.mocked(auth).mockReset();
  for (const fn of [chainRead.readProfileRoot, chainRead.readIsValidRoot, chainRead.readTxReceiptStatus, chainRead.readTxPoolStatus, preflightIssuance]) vi.mocked(fn).mockReset();
});

async function arrange(session: {root?: string; txHash?: string}) {
  const staff = await Staff.create({email: `vet-${randomUUID()}@example.com`, role: "vet", firstName: "Jane", lastName: "Tan"});
  vi.mocked(auth).mockResolvedValue({user: {staffId: staff.staffId}} as never);
  await ClinicSettings.create({_id: "singleton", cloneAddress: CLONE, businessProfile: {name: "Clinic"}});
  vi.mocked(preflightIssuance).mockResolvedValue({ok: true, cloneAddress: CLONE, entityAccount: OPERATOR} as never);
  vi.mocked(chainRead.readProfileRoot).mockResolvedValue(`0x${"00".repeat(32)}`);
  vi.mocked(chainRead.readIsValidRoot).mockResolvedValue(false);
  const created = await MintSession.create({
    dogTagIdDec: "42", dogTagIdField: "42", petName: "Rex", status: "error", errorStage: "interrupted", errorReason: "x", tokenExp: 1,
    boundLeaves: [{keyPath: "a"}], reservedLeafHashes: ["0x1"], ...session,
  });
  return created.sessionId;
}
const retry = (sessionId: string) =>
  retryPOST(new Request("http://localhost/retry", {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({operatorAddress: OPERATOR})}), {params: Promise.resolve({sessionId})});

async function untouched(sessionId: string) {
  const s = (await MintSession.findOne({sessionId}).lean())!;
  expect(s.status).toBe("error");
  expect(s.root).toBe(ROOT);
  expect(s.txHash).toBe(TX);
  expect(s.boundLeaves).toEqual([{keyPath: "a"}]);
  expect(await BindToken.countDocuments({sessionId})).toBe(0);
}

describe("retry of a session in error", () => {
  it("first transaction still pending in the node: 409 issue_pending, session untouched", async () => {
    const id = await arrange({root: ROOT, txHash: TX});
    vi.mocked(chainRead.readTxReceiptStatus).mockResolvedValue("pending");
    vi.mocked(chainRead.readTxPoolStatus).mockResolvedValue("pending");
    const res = await retry(id);
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("issue_pending");
    await untouched(id);
  });

  it("chain cannot be read: 503 chain_unreachable, session untouched", async () => {
    const id = await arrange({root: ROOT, txHash: TX});
    vi.mocked(chainRead.readTxReceiptStatus).mockRejectedValue(new Error("rpc down"));
    const res = await retry(id);
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe("chain_unreachable");
    await untouched(id);
  });

  it("the question to the node itself fails: 503 chain_unreachable, session untouched", async () => {
    const id = await arrange({root: ROOT, txHash: TX});
    vi.mocked(chainRead.readTxReceiptStatus).mockResolvedValue("pending");
    vi.mocked(chainRead.readTxPoolStatus).mockRejectedValue(new Error("rpc down"));
    const res = await retry(id);
    expect(res.status).toBe(503);
    await untouched(id);
  });

  it("transaction the node does not know: a fresh token, as before", async () => {
    const id = await arrange({root: ROOT, txHash: TX});
    vi.mocked(chainRead.readTxReceiptStatus).mockResolvedValue("pending");
    vi.mocked(chainRead.readTxPoolStatus).mockResolvedValue("unknown");
    const res = await retry(id);
    expect(res.status).toBe(200);
    expect((await res.json()).token).toMatch(/^[0-9a-f]{32}$/);
    const s = (await MintSession.findOne({sessionId: id}).lean())!;
    expect(s.status).toBe("pending");
    expect(s.root).toBeUndefined();
  });

  it("the first transaction is mined BETWEEN the two reads and anchored the root: the session becomes bound, no fresh token", async () => {
    const id = await arrange({root: ROOT, txHash: TX});
    vi.mocked(chainRead.readTxReceiptStatus).mockResolvedValueOnce("pending").mockResolvedValue("success");
    vi.mocked(chainRead.readProfileRoot).mockResolvedValueOnce(`0x${"00".repeat(32)}`).mockResolvedValue(ROOT);
    vi.mocked(chainRead.readIsValidRoot).mockResolvedValueOnce(false).mockResolvedValue(true);
    vi.mocked(chainRead.readTxPoolStatus).mockResolvedValue("mined");
    const res = await retry(id);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({status: "bound", root: ROOT});
    expect((await MintSession.findOne({sessionId: id}).lean())!.status).toBe("bound");
    expect(await BindToken.countDocuments({sessionId: id})).toBe(0);
  });

  it("mined between the two reads and the second reconcile cannot read the chain: 503, session untouched", async () => {
    const id = await arrange({root: ROOT, txHash: TX});
    vi.mocked(chainRead.readTxReceiptStatus).mockResolvedValueOnce("pending").mockRejectedValue(new Error("rpc down"));
    vi.mocked(chainRead.readTxPoolStatus).mockResolvedValue("mined");
    const res = await retry(id);
    expect(res.status).toBe(503);
    await untouched(id);
  });

  it("mined, did not revert and did not anchor this root: a fresh token", async () => {
    const id = await arrange({root: ROOT, txHash: TX});
    vi.mocked(chainRead.readTxReceiptStatus).mockResolvedValueOnce("pending").mockResolvedValue("success");
    vi.mocked(chainRead.readTxPoolStatus).mockResolvedValue("mined");
    const res = await retry(id);
    expect(res.status).toBe(200);
    expect((await res.json()).token).toBeDefined();
  });

  it("no transaction hash was ever recorded: a fresh token, as before", async () => {
    const id = await arrange({root: ROOT});
    const res = await retry(id);
    expect(res.status).toBe(200);
    expect((await res.json()).token).toBeDefined();
    expect(chainRead.readTxPoolStatus).not.toHaveBeenCalled();
  });

  it("no root (the owner never confirmed): a fresh token, as before", async () => {
    const id = await arrange({});
    expect((await retry(id)).status).toBe(200);
  });

  it("a reverted first transaction: back to ready, as before", async () => {
    const id = await arrange({root: ROOT, txHash: TX});
    vi.mocked(chainRead.readTxReceiptStatus).mockResolvedValue("reverted");
    const res = await retry(id);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({status: "ready", root: ROOT});
  });

  it("an anchored first transaction: bound, as before", async () => {
    const id = await arrange({root: ROOT, txHash: TX});
    vi.mocked(chainRead.readTxReceiptStatus).mockResolvedValue("success");
    vi.mocked(chainRead.readProfileRoot).mockResolvedValue(ROOT);
    vi.mocked(chainRead.readIsValidRoot).mockResolvedValue(true);
    const res = await retry(id);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({status: "bound", root: ROOT});
  });
});
