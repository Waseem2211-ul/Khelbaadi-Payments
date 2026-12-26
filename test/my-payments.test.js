import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { startShop } from './helpers.js';
import { cancelBooking, handleWebhook, startCheckout } from '../src/payments.js';
import { GatewayError } from '../src/gateway-client.js';
import { reconcile } from '../src/recon/reconcile.js';

const phone = '9000000113';
const slotId = 'VN-C1-2026-12-19-18';
const now = Date.parse('2026-12-17T10:00:00+05:30');
const find = (shop, query) => shop.db.prepare(query).get();
const ledger = shop => find(shop, 'SELECT * FROM payment_register');
const count = (shop, table) => find(shop, 'SELECT count(*) AS n FROM ' + table).n;
async function setup(t) {
  const shop = await startShop();
  t.after(() => shop.close());
  return shop;
}
async function holdSlot(shop, slot = slotId) {
  const result = await shop.post('/api/holds', { phone, name: 'Demo player', slotId: slot });
  assert.equal(result.status, 201);
  return result.body;
}
async function checkout(shop, slot) {
  const { holdId } = await holdSlot(shop, slot);
  const result = await shop.post('/api/holds/' + holdId + '/checkout');
  assert.equal(result.status, 201);
  return { ...result.body, holdId };
}
async function paid(shop) {
  const order = await checkout(shop);
  const { payment, event } = shop.sim.pay(order.orderId);
  assert.equal((await shop.sim.deliver(event.id)).status, 200);
  const ref = ledger(shop).booking_ref;
  assert.match(ref, /^KB-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
  return { payment, event, ref, url: '/api/bookings/' + ref };
}

test('P4 paid — only a signed webhook changes started to paid, even after a verified return', async t => {
  const shop = await setup(t);
  shop.sim.setWebhookUrl(shop.base + '/webhook');
  const order = await checkout(shop);
  assert.equal(ledger(shop).status, 'started');
  const page = await shop.get('/checkout/' + order.orderId);
  assert.match(page.text, /Pay now/);
  assert.ok(page.text.includes(order.checkoutUrl + '/pay'));
  const reply = await fetch(order.checkoutUrl + '/pay', {
    method: 'POST', body: new URLSearchParams({ outcome: 'success' }), redirect: 'manual',
  });
  assert.equal(reply.status, 303);
  const back = await shop.visit(reply.headers.get('location'));
  assert.match(back.text, /Your slot is booked/);
  const before = ledger(shop);
  assert.equal(before.status, 'started');
  assert.ok(back.text.includes(before.booking_ref));
  assert.equal((await shop.sim.deliverPending())[0].status, 200);
  assert.equal(ledger(shop).status, 'paid');
  assert.equal(ledger(shop).booking_ref, before.booking_ref);
  assert.equal(count(shop, 'bookings'), 1);
});

test('P2 cancelled — cancelling checkout twice releases the hold without a charge', async t => {
  const shop = await setup(t);
  const { orderId, holdId } = await checkout(shop);
  const url = '/checkout/' + orderId;
  assert.match((await shop.get(url)).text, />Cancel</);
  for (let i = 0; i < 2; i++) assert.equal((await shop.post(url + '/cancel')).status, 200);
  assert.equal(ledger(shop).status, 'cancelled');
  assert.equal((await shop.get('/api/holds/' + holdId)).body.state, 'released');
  assert.equal((await shop.get(url)).status, 409);
  assert.equal(shop.sim.payments.size, 0);
  assert.equal(count(shop, 'bookings'), 0);
  assert.equal(count(shop, 'refunds'), 0);
});

test('P3 wrong signature — a 401 leaves the event id available for genuine delivery', async t => {
  const shop = await setup(t);
  const { orderId } = await checkout(shop);
  const { event } = shop.sim.pay(orderId);
  const before = ledger(shop);
  for (const options of [{ badSignature: true }, { tamperBody: true }]) {
    assert.equal((await shop.sim.deliver(event.id, options)).status, 401);
    assert.equal(count(shop, 'webhook_events'), 0);
    assert.equal(count(shop, 'bookings'), 0);
    assert.deepEqual(ledger(shop), before);
  }
  assert.equal((await shop.sim.deliver(event.id)).status, 200);
  assert.equal(ledger(shop).status, 'paid');
});

test('P4 same message twice — concurrent copies and a fresh event id produce one payment', async t => {
  const shop = await setup(t);
  const { orderId } = await checkout(shop);
  const { payment, event } = shop.sim.pay(orderId);
  const results = await Promise.all([1, 2, 3].map(() => shop.sim.deliver(event.id)));
  assert.deepEqual(results.map(r => r.status), [200, 200, 200]);
  assert.equal(count(shop, 'webhook_events'), 1);
  const before = ledger(shop);
  assert.equal((await shop.sim.sendCustomEvent('payment.captured', { payment })).status, 200);
  assert.deepEqual(ledger(shop), before);
  assert.equal(count(shop, 'payments'), 1);
  assert.equal(count(shop, 'bookings'), 1);
  assert.equal(count(shop, 'refunds'), 0);
});

test('P6 refund too large — even one extra paisa is refused by the API and SQLite', async t => {
  const shop = await setup(t);
  const { payment, url } = await paid(shop);
  const result = await shop.post(url + '/refund', { phone, amountPaise: payment.amount + 1 });
  assert.equal(result.status, 422);
  assert.equal(result.body.error.code, 'REFUND_TOO_LARGE');
  assert.throws(() => shop.db.prepare(
    'INSERT INTO refunds (idempotency_key,payment_id,amount_paise,requested_at) VALUES (?,?,?,?)'
  ).run('invalid', payment.id, payment.amount + 1, now), /FOREIGN KEY/);
  assert.equal(count(shop, 'refunds'), 0);
  assert.equal((await shop.get(url)).body.state, 'confirmed');
  assert.equal(shop.sim.refundsForPayment(payment.id).length, 0);
});

test('P7 office refunds require the whole amount and the matching phone, even on a retry', async t => {
  const shop = await setup(t);
  const { url, payment, ref } = await paid(shop);
  for (const amountPaise of [undefined, null, -1, 0, 0.5, '1']) {
    assert.equal((await shop.post(url + '/refund', { phone, amountPaise })).status, 400);
  }
  const partial = await shop.post(url + '/refund', { phone, amountPaise: payment.amount - 1 });
  assert.equal(partial.body.error.code, 'FULL_REFUND_ONLY');
  const full = { phone, amountPaise: payment.amount };
  const response = await shop.post(url + '/refund', full);
  assert.equal(response.status, 200);
  assert.equal(response.body.booking.refund.status, 'processed');
  assert.equal((await shop.post(url + '/refund', { ...full, phone: '9000000114' })).status, 404);
  assert.deepEqual((await shop.post(url + '/refund', full)).body, response.body);
  assert.equal(shop.sim.refundsForPayment(payment.id).length, 1);
  assert.equal(find(shop, 'SELECT * FROM refunds').idempotency_key, 'cancel-' + ref);
});

test('P7 a cancellation at exactly 24 hours is eligible and a later retry is harmless', async t => {
  const shop = await setup(t);
  const { url, payment } = await paid(shop);
  shop.setNow('2026-12-18T18:00:00+05:30');
  assert.equal((await shop.get(url)).body.canCancel, true);
  const first = await shop.post(url + '/cancel', { phone: '+91 ' + phone });
  assert.equal(first.body.booking.state, 'cancelled');
  shop.setNow('2026-12-18T18:00:01+05:30');
  assert.deepEqual((await shop.post(url + '/cancel', { phone })).body, first.body);
  assert.equal(shop.sim.refundsForPayment(payment.id).length, 1);
  assert.ok((await holdSlot(shop)).holdId);
});

test('P7 cancellation is closed one millisecond past the cutoff', async t => {
  const shop = await setup(t);
  const { url } = await paid(shop);
  shop.setNow('2026-12-18T18:00:00.001+05:30');
  assert.equal((await shop.get(url)).body.canCancel, false);
  assert.equal((await shop.post(url + '/cancel', { phone })).body.error.code, 'TOO_LATE_TO_CANCEL');
  assert.equal(count(shop, 'refunds'), 0);
});

test('P9 lookup omits contact details and a wrong cancellation phone looks like a missing booking', async t => {
  const shop = await setup(t);
  const { url } = await paid(shop);
  const view = await shop.get(url);
  assert.doesNotMatch(view.text, /phone|name|Demo player|9000000113/);
  const wrong = await shop.post(url + '/cancel', { phone: '9000000114' });
  const missing = await shop.post('/api/bookings/invalid/cancel', { phone });
  assert.equal(wrong.status, 404);
  assert.deepEqual(wrong.body, missing.body);
  assert.equal((await shop.get(url)).body.state, 'confirmed');
});

test('P2 unknown and expired holds cannot create a sandbox order', async t => {
  const shop = await setup(t);
  assert.equal((await shop.post('/api/holds/unknown/checkout')).status, 404);
  const hold = await holdSlot(shop);
  shop.setNow(hold.expiresAt);
  const expired = await shop.post('/api/holds/' + hold.holdId + '/checkout');
  assert.equal(expired.status, 409);
  assert.equal(expired.body.error.code, 'HOLD_NOT_ACTIVE');
  assert.equal(shop.sim.orders.size, 0);
});

test('P2 simultaneous checkout requests use one receipt and one stored order', async t => {
  const shop = await setup(t);
  const { holdId } = await holdSlot(shop);
  const batch = await Promise.all([1, 2, 3].map(() => shop.post('/api/holds/' + holdId + '/checkout')));
  assert.deepEqual(batch.map(r => r.status).sort(), [200, 200, 201]);
  assert.equal(new Set(batch.map(r => r.body.orderId)).size, 1);
  assert.equal(shop.sim.ordersForReceipt(holdId).length, 1);
  assert.equal(count(shop, 'orders'), 1);
});

test('P5 a late capture after release still books an available future slot', async t => {
  const shop = await setup(t);
  const order = await checkout(shop);
  await shop.del('/api/holds/' + order.holdId);
  const { event } = shop.sim.pay(order.orderId);
  assert.equal((await shop.sim.deliver(event.id)).status, 200);
  assert.equal(ledger(shop).decision, 'booked');
  assert.equal(count(shop, 'refunds'), 0);
});

test('P5 at the slot start a late payment gets one full refund even after concurrent delivery', async t => {
  const shop = await setup(t);
  const order = await checkout(shop);
  shop.setNow('2026-12-19T18:00:00+05:30');
  const { event, payment } = shop.sim.pay(order.orderId);
  const results = await Promise.all([0, 1].map(() => shop.sim.deliver(event.id)));
  assert.deepEqual(results.map(r => r.status), [200, 200]);
  assert.equal(count(shop, 'bookings'), 0);
  assert.equal(ledger(shop).refund_status, 'processed');
  const refunds = shop.sim.refundsForPayment(payment.id);
  assert.equal(refunds.length, 1);
  assert.equal(refunds[0].amount, payment.amount);
  assert.equal((await shop.get('/api/holds/' + order.holdId)).body.state, 'refunded');
});

test('P6 a gateway outage leaves a durable request which the next cancellation finishes', async t => {
  const shop = await setup(t);
  const { ref, url, payment } = await paid(shop);
  let key;
  const gateway = { async refund(id, details) {
    key = details.idempotencyKey;
    throw new GatewayError('TIMEOUT');
  } };
  const first = await cancelBooking({ db: shop.db, gateway, now }, ref, { phone });
  assert.equal(first.body.booking.refund.status, 'requested');
  assert.equal(find(shop, 'SELECT * FROM refunds').idempotency_key, key);
  const next = await shop.post(url + '/cancel', { phone });
  assert.equal(next.body.booking.refund.status, 'processed');
  assert.equal(count(shop, 'refunds'), 1);
  assert.equal(shop.sim.refundsForPayment(payment.id).length, 1);
});

test('P4 a failed event write rolls back the booking and permits the genuine retry', async t => {
  const shop = await setup(t);
  const { orderId } = await checkout(shop);
  const { event } = shop.sim.pay(orderId);
  const raw = Buffer.from(JSON.stringify(event));
  const signature = createHmac('sha256', shop.keys.webhookSecret).update(raw).digest('hex');
  const ctx = { db: shop.db, now, config: { gateway: shop.keys } };
  shop.db.exec("CREATE TRIGGER abort_event BEFORE INSERT ON webhook_events BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
  await assert.rejects(handleWebhook(ctx, raw, { 'x-kaudi-signature': signature }), /interrupted/);
  for (const table of ['payments', 'bookings', 'webhook_events']) assert.equal(count(shop, table), 0);
  assert.equal(ledger(shop).status, 'started');
  shop.db.exec('DROP TRIGGER abort_event');
  assert.equal((await shop.sim.deliver(event.id)).status, 200);
  assert.equal(count(shop, 'bookings'), 1);
});

test('P8 a signed return for the wrong order cannot use another payment', async t => {
  const shop = await setup(t);
  const first = await checkout(shop);
  const second = await checkout(shop, 'VN-C1-2026-12-19-19');
  const { payment } = shop.sim.pay(first.orderId);
  const page = await shop.visit(shop.sim.returnUrlFor(second.orderId, payment.id));
  assert.equal(page.status, 400);
  assert.equal(count(shop, 'payments'), 0);
  assert.equal(count(shop, 'bookings'), 0);
});

test('P10 a 4xx order refusal stops after one attempt and leaves the hold active', async t => {
  const shop = await setup(t);
  const { holdId } = await holdSlot(shop);
  let attempts = 0;
  const gateway = { async createOrder() { attempts++; throw new GatewayError('INVALID', 'Invalid order', 400); } };
  await assert.rejects(startCheckout({ db: shop.db, now, gateway, config: {} }, holdId), { status: 502 });
  assert.equal(attempts, 1);
  assert.equal((await shop.get('/api/holds/' + holdId)).body.state, 'held');
});

const appHeader = 'payment_id,order_id,booking_ref,slot_id,captured_at,amount_paise,refund_id,refund_paise,refunded_at\n';
const bankHeader = 'settlement_id,settled_on,type,entity_id,payment_id,order_id,amount,fee,tax,net\n';

test('R2 a refund past midnight in India has its own due date and negative transit amount', () => {
  const app = appHeader + 'p,o,b,s,2026-12-12T18:29:00Z,83700,r,83700,2026-12-12T18:40:00Z\n';
  const { lines, totals } = reconcile(app, bankHeader, { settledUpTo: '2026-12-14' });
  assert.equal(lines[0].expected_settle_date, '2026-12-14');
  assert.equal(lines[0].outcome, 'MISSING_IN_SETTLEMENT');
  assert.equal(lines[1].expected_settle_date, '2026-12-15');
  assert.equal(lines[1].outcome, 'IN_TRANSIT');
  assert.equal(totals.inTransitPaise, -83700);
});

test('R3 round the fee to paise before computing GST, including half-paisa ties', () => {
  const app = appHeader + 'p,o,b,s,2026-12-02T04:00:00Z,83700,,,\nq,o,b,s,2026-12-02T04:00:00Z,1225,,,\n';
  const { lines } = reconcile(app, bankHeader, { settledUpTo: '2026-12-14' });
  assert.deepEqual(lines.map(r => [r.expected_fee_paise, r.expected_tax_paise]), [[1674, 301], [25, 5]]);
});
