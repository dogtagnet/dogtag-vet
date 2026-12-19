import {afterAll, afterEach, beforeAll, describe, expect, it, vi} from "vitest";
import mongoose from "mongoose";
import {startEphemeralMongod, stopEphemeralMongod, type EphemeralMongod} from "../helpers/ephemeralMongod";

/**
 * `sweepExpiredPayments` writes `expired` only while a payment is still `pending`: a payment marked paid between the sweep's read and its write stays paid,
 * and its count is the number it really expired. The window is made exact by wrapping the sweep's own read so the payment is marked paid right after it.
 */
import {connectToDatabase} from "@/lib/db";
import {markPaymentPaidManually, sweepExpiredPayments} from "@/lib/payments/markPaid";
import {Payment, type PaymentDoc} from "@/lib/models/Payment";
import {AmountReservation} from "@/lib/models/AmountReservation";

let ephemeral: EphemeralMongod;
beforeAll(async () => {
  ephemeral = await startEphemeralMongod("dogtag-vet-expiry-sweep");
  process.env.MONGODB_URI = ephemeral.uri;
  await connectToDatabase();
  expect(mongoose.connection.port).toBe(ephemeral.port);
  await Payment.init();
}, 90_000);
afterAll(async () => {
  await mongoose.connection.close();
  await stopEphemeralMongod(ephemeral);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all([Payment.deleteMany({}), AmountReservation.deleteMany({})]);
});

const NOW = 1_000_000;
async function overdue(n: string, status: "pending" | "paid" = "pending") {
  const doc = await Payment.create({
    invoiceNumber: n, lineItems: [{description: "x", qty: 1, unitAmount: "1.00", amount: "1.00"}], currency: "SGD", subtotal: "1.00", total: "1.00", status, dueAt: NOW - 10,
  });
  await AmountReservation.create({_id: `roax:PLASMA:0xaa:${n}`, paymentId: doc.paymentId});
  return doc.paymentId;
}
const get = (id: string) => Payment.findOne({paymentId: id}).lean<PaymentDoc>();

describe("sweepExpiredPayments", () => {
  it("expires a pending overdue payment, releases its reservations and counts it", async () => {
    const id = await overdue("INV-S1");
    expect(await sweepExpiredPayments(NOW)).toBe(1);
    expect((await get(id))!.status).toBe("expired");
    expect(await AmountReservation.countDocuments({paymentId: id})).toBe(0);
  });

  it("leaves a payment that is not overdue pending", async () => {
    const id = await overdue("INV-S2");
    expect(await sweepExpiredPayments(NOW - 100)).toBe(0);
    expect((await get(id))!.status).toBe("pending");
    expect(await AmountReservation.countDocuments({paymentId: id})).toBe(1);
  });

  it("a payment marked paid between the sweep's read and its write stays paid, is not counted, and keeps its paid state", async () => {
    const id = await overdue("INV-S3");
    const other = await overdue("INV-S4");
    const realFind = Payment.find.bind(Payment);
    vi.spyOn(Payment, "find").mockImplementation(((...args: Parameters<typeof Payment.find>) => {
      const query = realFind(...args);
      const realLean = query.lean.bind(query);
      (query as unknown as {lean: unknown}).lean = async (...a: unknown[]) => {
        const rows = await (realLean as (...x: unknown[]) => Promise<unknown>)(...a);
        await markPaymentPaidManually(id, "paid at the desk");
        return rows;
      };
      return query;
    }) as typeof Payment.find);
    const count = await sweepExpiredPayments(NOW);
    const paid = (await get(id))!;
    expect(paid.status).toBe("paid");
    expect(paid.manualPaidNote).toBe("paid at the desk");
    expect(count).toBe(1);
    expect((await get(other))!.status).toBe("expired");
    expect(await AmountReservation.countDocuments({paymentId: id})).toBe(0);
  });
});
