import { setTimeout as wait } from 'node:timers/promises';
import { ApiError } from './http.js';
import { effectiveState, getHold, inTransaction, slotStartMs } from './holds.js';
import { GatewayError, verifyReturnSignature, verifyWebhookSignature } from './gateway-client.js';
import { decide } from './decide.js';
import { requestRefund, confirmRefund, sendRefund } from './refunds.js';
import { page, escapeHtml as esc } from './pages.js';
import { normalisePhone } from './phone.js';
import { toIstIso } from './ist.js';
import { formatRupees } from '../public/format.js';

const DAY = 86_400_000;
const unavailable = () => new ApiError(502, 'GATEWAY_UNAVAILABLE', 'The sandbox is unavailable. Retry this checkout shortly.');
const missing = () => new ApiError(404, 'NO_SUCH_BOOKING', 'Check the reference and booking phone number.');
const malformed = () => new ApiError(400, 'INVALID_EVENT', 'Expected a valid Kaudi event.');

function activeHold(ctx, holdId) {
  const hold = getHold(ctx.db, holdId);
  if (!hold) throw new ApiError(404, 'NO_SUCH_HOLD', 'There is no such hold.');
  if (effectiveState(hold, ctx.now) !== 'held') {
    throw new ApiError(409, 'HOLD_NOT_ACTIVE', 'This hold is no longer active.');
  }
  return hold;
}

async function createOrder(ctx, hold) {
  const input = {
    receipt: hold.id, callbackUrl: ctx.config.publicBaseUrl + '/pay/return',
    amountPaise: hold.amount_paise, notes: { slot_id: hold.slot_id },
  };
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await ctx.gateway.createOrder(input);
    } catch (err) {
      if (!(err instanceof GatewayError)) throw err;
      if (attempt === 3 || (err.status && err.status < 500)) throw unavailable();
      await wait(45 * attempt);
    }
  }
}

export async function startCheckout(ctx, holdId) {
  const { db, config } = ctx;
  const hold = activeHold(ctx, holdId);
  const find = db.prepare('SELECT * FROM orders WHERE hold_id=?');
  let order = find.get(holdId);
  let status = 200;
  if (!order) {
    const remote = await createOrder(ctx, hold);
    if (!remote?.id || remote.amount !== hold.amount_paise || remote.receipt !== holdId ||
        remote.currency !== 'INR') throw unavailable();
    order = inTransaction(db, () => {
      activeHold(ctx, holdId);
      const saved = db.prepare(
        'INSERT INTO orders(id,hold_id,amount_paise,created_at) VALUES (?,?,?,?) ON CONFLICT(hold_id) DO NOTHING'
      ).run(remote.id, holdId, hold.amount_paise, ctx.now);
      if (saved.changes) status = 201;
      return find.get(holdId);
    });
  }
  return { status, body: {
    orderId: order.id, amountPaise: order.amount_paise,
    checkoutUrl: new URL('/checkout/' + encodeURIComponent(order.id), config.gateway.baseUrl).href,
  } };
}

// P4. Save the event and its database effects together. Only a signed capture
// changes the checkout's notification status to paid.
function applyEvent(ctx, event) {
  const { db, now } = ctx;
  const seen = db.prepare('SELECT payment_id FROM webhook_events WHERE id=?').get(event.id);
  if (seen) return seen.payment_id;
  let paymentId = null;
  if (event.type === 'payment.captured' || event.type === 'payment.failed') {
    const payment = event.payload?.payment;
    if (!payment || event.type !== 'payment.' + payment.status) throw malformed();
    const result = decide(ctx, payment);
    if (result) {
      paymentId = result.id;
      if (event.type === 'payment.captured' && result.decision !== 'failed') {
        db.prepare("UPDATE orders SET status='paid' WHERE id=? AND status!='paid'").run(result.order_id);
      }
    }
  } else if (event.type === 'refund.processed') {
    confirmRefund(ctx, event.payload?.refund);
  }
  db.prepare('INSERT INTO webhook_events(id,event_type,payment_id,received_at) VALUES (?,?,?,?)')
    .run(event.id, event.type, paymentId, now);
  return paymentId;
}

export async function handleWebhook(ctx, rawBody, headers) {
  if (!verifyWebhookSignature(rawBody, headers['x-kaudi-signature'], ctx.config.gateway.webhookSecret)) {
    throw new ApiError(401, 'BAD_SIGNATURE', 'Invalid webhook signature.');
  }
  let event;
  try { event = JSON.parse(rawBody.toString('utf8')); } catch { throw malformed(); }
  if (![event?.id, event?.type].every(v => typeof v === 'string' && v.trim())) throw malformed();
  const id = inTransaction(ctx.db, () => applyEvent(ctx, event));
  // A replay may finish an outstanding refund but can never replay the decision.
  if (id && !await sendRefund(ctx, id)) {
    throw new ApiError(500, 'REFUND_PENDING', 'Refund recorded for retry.');
  }
  return { status: 200, body: { ok: true } };
}

function result(status, heading, body, tone = 'info') {
  return { status, html: page({ title: heading, heading, body, tone }) };
}
const unverified = () => result(400, 'We could not verify this payment',
  '<p>Open the original link from Kaudi Pay to check your payment.</p>', 'error');

// P8. A browser query is never proof of payment. Use only the server lookup.
export async function handleReturn(ctx, query) {
  const { db, config, gateway } = ctx;
  const { order_id: orderId, payment_id: id, signature } = query;
  if (!verifyReturnSignature(orderId, id, signature, config.gateway.keySecret)) return unverified();
  const order = db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
  if (!order) return unverified();
  let payment;
  try { payment = await gateway.fetchPayment(id); }
  catch {
    return result(502, 'Payment check unavailable', '<p>Refresh this page in a minute. Do not pay again.</p>');
  }
  if (payment?.id !== id || payment.order_id !== orderId) return unverified();
  // A refund completed outside this checkout must never create a new booking.
  if (payment.status === 'refunded' && !db.prepare('SELECT 1 FROM payments WHERE id=?').get(id)) {
    return result(200, 'Payment refunded', '<p>The sandbox reports this payment was already refunded.</p>');
  }
  const record = inTransaction(db, () => decide(ctx, payment));
  await sendRefund(ctx, id);
  if (record.decision === 'failed') {
    const active = effectiveState(getHold(db, order.hold_id), ctx.now) === 'held';
    const next = active
      ? '<p>Your hold is still active. <a href="/checkout/' + esc(orderId) + '">Try this order again</a>.</p>'
      : '<p>This hold is no longer active. Check your bookings before starting again.</p>';
    return result(200, 'Your payment did not go through', next, 'error');
  }
  if (record.decision === 'refund') {
    const why = record.reason === 'already_booked' ? 'Another payment already covered this slot.'
      : 'This payment could not secure the slot.';
    return result(200, 'Full refund started', '<p>' + why + ' A full refund of ' +
      esc(formatRupees(record.amount_paise)) + ' has started. Do not pay again.</p>');
  }
  const booking = db.prepare('SELECT * FROM bookings WHERE payment_id=?').get(id);
  const cancelled = booking.state === 'cancelled';
  return result(200, cancelled ? 'This booking was cancelled' : 'Your slot is booked',
    '<p class="caption">Booking reference</p><div class="ref">' + esc(booking.ref) + '</div>' +
    '<dl><dt>Slot</dt><dd>' + esc(booking.slot_id) + '</dd><dt>Start in India</dt><dd>' +
    esc(toIstIso(slotStartMs(booking.slot_id)).slice(0, 16).replace('T', ' ')) +
    ' IST</dd><dt>Amount paid</dt><dd>' + esc(formatRupees(booking.amount_paise)) + '</dd></dl>' +
    '<a class="primary-link" href="/booking.html?ref=' + esc(booking.ref) + '">' +
    (cancelled ? 'View refund status' : 'See or cancel this booking') + '</a>', cancelled ? 'info' : 'ok');
}

function bookingRow(db, ref) {
  const row = db.prepare('SELECT * FROM bookings WHERE ref=?').get(ref);
  if (!row) throw missing();
  return row;
}

export function getBooking({ db, now }, ref) {
  const row = bookingRow(db, ref);
  const start = slotStartMs(row.slot_id);
  const refund = db.prepare('SELECT amount_paise AS amountPaise,status FROM refunds WHERE payment_id=?').get(row.payment_id);
  return {
    ref, slotId: row.slot_id, amountPaise: row.amount_paise, state: row.state,
    startsAt: toIstIso(start), canCancel: row.state === 'confirmed' && start - now >= DAY,
    refund: refund ?? null,
  };
}

// Office and customer cancellation use exactly the same deadline, phone check and refund key.
export async function cancelBooking(ctx, ref, body, office = false) {
  const { db, now } = ctx;
  const paymentId = inTransaction(db, () => {
    const row = bookingRow(db, ref);
    if (normalisePhone(body?.phone) !== getHold(db, row.hold_id).phone) throw missing();
    if (office || body?.amountPaise !== undefined) {
      if (!Number.isSafeInteger(body?.amountPaise) || body.amountPaise <= 0) {
        throw new ApiError(400, 'INVALID_INPUT', 'Enter a positive amount in whole paise.');
      }
      if (body.amountPaise > row.amount_paise) {
        throw new ApiError(422, 'REFUND_TOO_LARGE', 'The refund cannot exceed the paid amount.');
      }
      if (body.amountPaise !== row.amount_paise) {
        throw new ApiError(422, 'FULL_REFUND_ONLY', 'This sandbox supports full refunds only.');
      }
    }
    if (row.state === 'cancelled') return row.payment_id;
    if (slotStartMs(row.slot_id) - now < DAY) {
      throw new ApiError(422, 'TOO_LATE_TO_CANCEL', 'Cancellation closes 24 hours before the slot.');
    }
    db.prepare("UPDATE bookings SET state='cancelled',cancelled_at=? WHERE ref=?").run(now, ref);
    db.prepare("UPDATE holds SET state='cancelled' WHERE id=?").run(row.hold_id);
    requestRefund(ctx, row.payment_id, 'cancel-' + ref);
    return row.payment_id;
  });
  await sendRefund(ctx, paymentId);
  return { status: 200, body: { booking: getBooking(ctx, ref) } };
}
