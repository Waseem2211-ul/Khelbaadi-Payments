// Record the intent inside the decision transaction. Network I/O always follows commit.
import { inTransaction } from './holds.js';
import { GatewayError } from './gateway-client.js';

export function requestRefund({ db, now }, paymentId, key) {
  const result = db.prepare(
    "INSERT INTO refunds(idempotency_key,payment_id,amount_paise,requested_at) " +
    "SELECT ?, id, amount_paise, ? FROM payments WHERE id = ? AND decision != 'failed'"
  ).run(key, now, paymentId);
  if (!result.changes) throw new Error('A refund needs a captured payment.');
}

// Called in a transaction from both the API reply and the signed refund event.
export function confirmRefund({ db, now }, refund) {
  if (!refund || refund.status !== 'processed' || typeof refund.id !== 'string' || !refund.id ||
      typeof refund.payment_id !== 'string' || !Number.isSafeInteger(refund.amount) ||
      (refund.currency !== undefined && refund.currency !== 'INR')) return false;
  const result = db.prepare(
    "UPDATE refunds SET status='processed',gateway_ref=?,processed_at=? " +
    "WHERE payment_id=? AND amount_paise=? AND status='requested'"
  ).run(refund.id, now, refund.payment_id, refund.amount);
  if (result.changes) {
    db.prepare(
      "UPDATE holds SET state='refunded' WHERE state='refund_pending' AND id = " +
      "(SELECT o.hold_id FROM orders o JOIN payments p ON p.order_id=o.id WHERE p.id=?)"
    ).run(refund.payment_id);
  }
  return Boolean(result.changes);
}

const pendingByDb = new WeakMap();

// Concurrent delivery in this process shares the same request. The persistent key
// also handles separate processes and a lost reply after the sandbox has refunded.
export async function sendRefund(ctx, paymentId) {
  const { db, gateway } = ctx;
  const row = db.prepare("SELECT * FROM refunds WHERE payment_id=? AND status='requested'").get(paymentId);
  if (!row) return true;
  if (!pendingByDb.has(db)) pendingByDb.set(db, new Map());
  const pending = pendingByDb.get(db);
  if (pending.has(paymentId)) return pending.get(paymentId);
  async function submit() {
    let reply;
    try {
      reply = await gateway.refund(paymentId, {
        amountPaise: row.amount_paise, idempotencyKey: row.idempotency_key,
      });
    } catch (error) {
      if (!(error instanceof GatewayError)) throw error;
      return false;
    }
    if (reply?.payment_id !== paymentId || reply.amount !== row.amount_paise) return false;
    inTransaction(db, () => confirmRefund(ctx, reply));
    return db.prepare('SELECT status FROM refunds WHERE payment_id=?').get(paymentId).status === 'processed';
  }
  const work = submit().finally(() => pending.delete(paymentId));
  pending.set(paymentId, work);
  return work;
}
