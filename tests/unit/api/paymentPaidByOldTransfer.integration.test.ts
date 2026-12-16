import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from "vitest";
import mongoose from "mongoose";
import {startEphemeralMongod, stopEphemeralMongod, type EphemeralMongod} from "../helpers/ephemeralMongod";

/**
 * Regression for "an invoice is marked paid by a payment that was made before the invoice
 * existed" (found by wave 5.1F's wallet story, step B15).
 *
 * The chain: a block is only made when there is a transaction, so the block that paid invoice A
 * stays inside the confirmation window (and is re-scanned on every tick) for a long time. The
 * moment A is paid its amount (the dust suffix) is released, so invoice B for the same price gets
 * the SAME amount, and the next tick sees A's transfer again and pays B with it.
 *
 * This test drives the production path end to end: the real `runPaymentWatcherOnce` tick, the real
 * `buildCryptoRail` that picks an invoice's amount, and the suite's own short-lived database. Only
 * the chain's client is a stand-in, one whose tip the test sets by hand (so a block number is
 * exact, whatever the code under test reads and however often).
 */
vi.mock("@/lib/paymentChainRead", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/paymentChainRead")>()),
  paymentPublicClient: vi.fn(),
}));

import {paymentPublicClient} from "@/lib/paymentChainRead";
import {connectToDatabase} from "@/lib/db";
import {runPaymentWatcherOnce} from "@/lib/payments/watcher";
import {buildCryptoRail} from "@/lib/payments/buildRail";
import {markPaymentPaidFromChain, markPaymentPaidManually} from "@/lib/payments/markPaid";
import {Payment, type CryptoRail, type PaymentDoc} from "@/lib/models/Payment";
import {PaymentChainCursor} from "@/lib/models/PaymentChainCursor";
import {AmountReservation} from "@/lib/models/AmountReservation";
import {ClinicSettings} from "@/lib/models/ClinicSettings";

let ephemeral: EphemeralMongod;
const RECEIVING = "0x" + "aa".repeat(20);
const SENDER = "0x" + "cc".repeat(20);

beforeAll(async () => {
  ephemeral = await startEphemeralMongod("dogtag-vet-paid-by-old-transfer");
  process.env.MONGODB_URI = ephemeral.uri;
  await connectToDatabase();
  expect(mongoose.connection.host).toBe("127.0.0.1");
  expect(mongoose.connection.port).toBe(ephemeral.port);
  expect(mongoose.connection.name).toBe("dogtag-vet-paid-by-old-transfer");
  await Payment.init();
}, 90_000);

afterAll(async () => {
  await mongoose.connection.close();
  await stopEphemeralMongod(ephemeral);
});

beforeEach(async () => {
  process.env.CONFIRMATIONS_ROAX = "2";
  process.env.PAYMENT_ACTIVITY_CHUNK_BLOCKS_ROAX = "200";
});

afterEach(async () => {
  await Promise.all([
    Payment.deleteMany({}),
    PaymentChainCursor.deleteMany({}),
    AmountReservation.deleteMany({}),
    ClinicSettings.deleteMany({}),
  ]);
  vi.mocked(paymentPublicClient).mockReset();
});

type Tx = {to: string; from: string; value: bigint; hash: string};

/** A chain whose tip is whatever the test says; `getBlockNumber` never moves by itself. */
function fakeChain(startTip: bigint) {
  let tip = startTip;
  const blocks = new Map<string, Tx[]>();
  vi.mocked(paymentPublicClient).mockReturnValue({
    getBlockNumber: async () => tip,
    getBlock: async ({blockNumber}: {blockNumber: bigint}) => ({
      transactions: (blocks.get(blockNumber.toString()) ?? []).map((tx) => ({...tx})),
    }),
    getContractEvents: async () => [],
  } as never);
  return {
    setTip: (n: bigint) => {
      tip = n;
    },
    putTx: (blockNumber: bigint, tx: Tx) => {
      blocks.set(blockNumber.toString(), [...(blocks.get(blockNumber.toString()) ?? []), tx]);
    },
  };
}

/** One invoice of 60.00 SGD at 100 SGD per PLASMA, through the real path that picks the amount. */
async function makeInvoice(invoiceNumber: string): Promise<PaymentDoc> {
  const paymentId = `pay-${invoiceNumber}`;
  const rail: CryptoRail = await buildCryptoRail({
    paymentId,
    chainKey: "roax",
    token: "PLASMA",
    fiatTotal: "60.00",
    quotedRate: "100.00",
    receivingAddress: RECEIVING,
  });
  const doc = await Payment.create({
    paymentId,
    invoiceNumber,
    lineItems: [{description: "Checkup", qty: 1, unitAmount: "60.00", amount: "60.00"}],
    currency: "SGD",
    subtotal: "60.00",
    total: "60.00",
    status: "pending",
    crypto: [rail],
  });
  return doc.toObject() as PaymentDoc;
}

async function statusOf(paymentId: string): Promise<PaymentDoc> {
  return (await Payment.findOne({paymentId}).lean<PaymentDoc>())!;
}

describe("an invoice is paid only by a transfer made after the invoice was open", () => {
  beforeEach(async () => {
    await ClinicSettings.create({_id: "singleton", receivingAddresses: [{chainKey: "roax", address: RECEIVING}]});
  });

  it("the transfer that paid invoice A, seen again inside the confirmation window, never pays invoice B of the same amount", async () => {
    const chain = fakeChain(1000n);
    const a = await makeInvoice("INV-A");
    const amount = a.crypto[0]!.amountBase;
    chain.putTx(1001n, {to: RECEIVING, from: SENDER, value: BigInt(amount), hash: "0xtxA"});

    chain.setTip(1001n);
    await runPaymentWatcherOnce(); // first sight of the chain, one confirmation only
    chain.setTip(1002n);
    await runPaymentWatcherOnce(); // two confirmations
    expect((await statusOf(a.paymentId)).status).toBe("paid");
    expect((await statusOf(a.paymentId)).paidWith?.txHash).toBe("0xtxA");

    chain.setTip(1003n);
    const b = await makeInvoice("INV-B");
    expect(b.crypto[0]!.amountBase).toBe(amount); // B gets A's amount back

    chain.setTip(1004n);
    await runPaymentWatcherOnce(); // block 1001 is seen again (the cursor sits at the confirmed tip)
    chain.setTip(1005n);
    await runPaymentWatcherOnce();

    const after = await statusOf(b.paymentId);
    expect(after.status).toBe("pending");
    expect(after.paidWith).toBeUndefined();
  });

  it("a transfer made while no invoice was open for its amount (the client paid twice) never pays an invoice made afterwards", async () => {
    const chain = fakeChain(1000n);
    const a = await makeInvoice("INV-A2");
    const amount = a.crypto[0]!.amountBase;
    await markPaymentPaidManually(a.paymentId, "paid in cash"); // nothing is open for the amount now

    chain.putTx(1003n, {to: RECEIVING, from: SENDER, value: BigInt(amount), hash: "0xtxTwice"});
    await PaymentChainCursor.create({_id: "roax", blockNumber: 1002});

    chain.setTip(1004n);
    const b = await makeInvoice("INV-B2");
    expect(b.crypto[0]!.amountBase).toBe(amount);

    chain.setTip(1006n);
    await runPaymentWatcherOnce();

    const after = await statusOf(b.paymentId);
    expect(after.status).toBe("pending");
    expect(after.paidWith).toBeUndefined();
  });

  it("control: a transfer made after the invoice was open still pays it, at the same number of confirmations", async () => {
    const chain = fakeChain(1000n);
    const a = await makeInvoice("INV-A3");
    const amount = a.crypto[0]!.amountBase;
    chain.putTx(1001n, {to: RECEIVING, from: SENDER, value: BigInt(amount), hash: "0xtxLater"});

    chain.setTip(1001n);
    await runPaymentWatcherOnce();
    expect((await statusOf(a.paymentId)).status).toBe("pending"); // one confirmation is not enough
    chain.setTip(1002n);
    await runPaymentWatcherOnce();
    expect((await statusOf(a.paymentId)).status).toBe("paid");
  });

  it("a node that could not be reached when the invoice was made: the invoice is made, the first tick stamps it, only a later block pays it", async () => {
    const chain = fakeChain(1000n);
    const a = await makeInvoice("INV-A4");
    const amount = a.crypto[0]!.amountBase;
    await markPaymentPaidManually(a.paymentId, "paid in cash");
    chain.putTx(1002n, {to: RECEIVING, from: SENDER, value: BigInt(amount), hash: "0xtxBeforeStamp"});
    chain.putTx(1008n, {to: RECEIVING, from: SENDER, value: BigInt(amount), hash: "0xtxAfterStamp"});

    vi.mocked(paymentPublicClient).mockReturnValueOnce({
      getBlockNumber: async () => {
        throw new Error("connect ECONNREFUSED");
      },
    } as never);
    const b = await makeInvoice("INV-B4");
    expect(b.crypto[0]!.amountBase).toBe(amount);
    expect(b.crypto[0]!.openedAtBlock).toBeNull();
    expect((await statusOf(b.paymentId)).crypto[0]!.openedAtBlock).toBeNull(); // stored, not dropped

    await PaymentChainCursor.create({_id: "roax", blockNumber: 1001});
    chain.setTip(1006n);
    await runPaymentWatcherOnce(); // stamps the rail with 1006; block 1002 is older
    const stamped = await statusOf(b.paymentId);
    expect(stamped.status).toBe("pending");
    expect(stamped.crypto[0]!.openedAtBlock).toBe(1006);

    chain.setTip(1010n);
    await runPaymentWatcherOnce(); // block 1008 is later than the stamp
    const paid = await statusOf(b.paymentId);
    expect(paid.status).toBe("paid");
    expect(paid.paidWith?.txHash).toBe("0xtxAfterStamp");
  });

  it("an invoice made before the rule shipped (no mark) keeps matching as before, and is never stamped", async () => {
    const chain = fakeChain(1000n);
    const a = await makeInvoice("INV-A5");
    const amount = a.crypto[0]!.amountBase;
    await Payment.collection.updateOne({paymentId: a.paymentId}, {$unset: {"crypto.0.openedAtBlock": ""}});
    chain.putTx(900n, {to: RECEIVING, from: SENDER, value: BigInt(amount), hash: "0xtxOld"});
    await PaymentChainCursor.create({_id: "roax", blockNumber: 899});
    chain.setTip(1000n);
    await runPaymentWatcherOnce();
    const doc = await statusOf(a.paymentId);
    expect(doc.status).toBe("paid");
    expect(doc.crypto[0]!.openedAtBlock).toBeUndefined();
  });

  it("one transfer never pays two invoices: the database refuses the second use of its identity", async () => {
    const mk = (n: string) =>
      Payment.create({
        invoiceNumber: n,
        lineItems: [{description: "x", qty: 1, unitAmount: "1.00", amount: "1.00"}],
        currency: "SGD",
        subtotal: "1.00",
        total: "1.00",
        status: "pending",
      });
    const p1 = await mk("INV-D1");
    const p2 = await mk("INV-D2");
    const paidWith = (txHash: string, key: string) => ({
      chainKey: "roax" as const,
      token: "PLASMA" as const,
      txHash,
      from: SENDER,
      amountBase: "1",
      blockNumber: 1,
      confirmedAt: new Date(),
      transferKey: key,
    });
    expect(await markPaymentPaidFromChain(p1.paymentId, paidWith("0xsame", "0xsame:native"))).not.toBeNull();
    expect(await markPaymentPaidFromChain(p2.paymentId, paidWith("0xsame", "0xsame:native"))).toBeNull();
    expect((await statusOf(p2.paymentId)).status).toBe("pending");
    // a second log of the same transaction is another transfer
    expect(await markPaymentPaidFromChain(p2.paymentId, paidWith("0xsame", "0xsame:3"))).not.toBeNull();
  });

  it("payments settled before the index existed (no transferKey) never collide with it", async () => {
    const mk = (n: string) =>
      Payment.collection.insertOne({
        paymentId: n,
        invoiceNumber: n,
        status: "paid",
        paidWith: {chainKey: "roax", token: "PLASMA", txHash: "0xold", from: SENDER, amountBase: "1", blockNumber: 1},
        receiptToken: n,
        viewToken: n,
      });
    await mk("legacy-1");
    await mk("legacy-2");
    expect(await Payment.countDocuments({"paidWith.txHash": "0xold"})).toBe(2);
  });
});
