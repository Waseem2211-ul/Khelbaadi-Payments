// P5. Both verified sources use this synchronous function inside BEGIN IMMEDIATE.
import { randomInt } from 'node:crypto';
import { ApiError } from './http.js';
import { getHold, slotStartMs, isSlotFreeFor } from './holds.js';
import { requestRefund } from './refunds.js';

const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newReference(db) {
  const exists = db.prepare('SELECT 1 FROM bookings WHERE ref=?');
  let ref;
  do {
    ref = 'KB-' + Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join('');
  } while (exists.get(ref));
  return ref;
}

const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
const invalid = () => new ApiError(400, 'INVALID_PAYMENT', 'Invalid sandbox payment.');

function refundReason(db, hold, amount, now) {
  if (db.prepare('SELECT 1 FROM bookings WHERE hold_id=?').get(hold.id)) return 'already_booked';
  if (hold.amount_paise !== amount) return 'amount_mismatch';
  if (['refund_pending','refunded','cancelled'].includes(hold.state)) return 'hold_closed';
  if (slotStartMs(hold.slot_id) <= now) return 'slot_started';
  if (!isSlotFreeFor(db, hold.slot_id, hold.id, now)) return 'slot_taken';
  return null;
}

export function decide(ctx, payment) {
  const { db, now } = ctx;
  if (!validId(payment?.order_id) || !validId(payment.id)) throw invalid();
  const order = db.prepare('SELECT * FROM orders WHERE id=?').get(payment.order_id);
  if (!order) return null;
  const prior = db.prepare('SELECT * FROM payments WHERE id=?').get(payment.id);
  if (prior) {
    if (prior.order_id !== order.id) throw invalid();
    return prior;
  }
  if (!Number.isSafeInteger(payment.amount) || payment.amount <= 0 ||
      (payment.currency !== undefined && payment.currency !== 'INR') ||
      !['captured', 'failed'].includes(payment.status)) throw invalid();

  const hold = getHold(db, order.hold_id);
  const failed = payment.status === 'failed';
  const reason = failed ? 'declined' : refundReason(db, hold, payment.amount, now);
  const decision = failed ? 'failed' : reason ? 'refund' : 'booked';
  const record = db.prepare(
    'INSERT INTO payments(id,order_id,amount_paise,decision,reason,decided_at) VALUES (?,?,?,?,?,?) RETURNING *'
  ).get(payment.id, order.id, payment.amount, decision, reason || 'available', now);

  if (decision === 'booked') {
    db.prepare('INSERT INTO bookings(ref,hold_id,slot_id,amount_paise,payment_id,created_at) VALUES (?,?,?,?,?,?)')
      .run(newReference(db), hold.id, hold.slot_id, payment.amount, payment.id, now);
    db.prepare("UPDATE holds SET state='booked' WHERE id=?").run(hold.id);
  } else if (decision === 'refund') {
    db.prepare("UPDATE holds SET state='refund_pending' WHERE id=? AND state IN ('held','released','expired')")
      .run(hold.id);
    requestRefund(ctx, payment.id, 'refund-' + payment.id);
  }
  return record;
}
