// Local sandbox checkout. The browser can choose an outcome but never confirm a payment.
// The unchanged Kaudi test service owns the payment number, redirect and signed webhook.
import { getHold, effectiveState, inTransaction } from './holds.js';
import { ApiError, sendHtml } from './http.js';
import { page, escapeHtml as esc } from './pages.js';
import { formatRupees } from '../public/format.js';

function readOrder(ctx) {
  const row = ctx.db.prepare('SELECT * FROM orders WHERE id=?').get(ctx.params.id);
  if (!row) throw new ApiError(404, 'NO_SUCH_ORDER', 'Checkout not found.');
  return row;
}

export function checkoutPage(ctx) {
  const order = readOrder(ctx);
  const hold = getHold(ctx.db, order.hold_id);
  if (order.status !== 'started' || effectiveState(hold, ctx.now) !== 'held') {
    return sendHtml(ctx.res, 409, page({
      title: 'Checkout closed', heading: 'This checkout has closed',
      body: '<p>Check your booking or select a new slot.</p>',
    }));
  }
  const path = '/checkout/' + encodeURIComponent(order.id);
  const pay = new URL(path + '/pay', ctx.config.gateway.baseUrl);
  const body = '<p class="caption">Kaudi Pay · Test checkout</p>' +
    '<dl><dt>Slot</dt><dd>' + esc(hold.slot_id) + '</dd><dt>Order</dt><dd>' + esc(order.id) +
    '</dd><dt>Amount</dt><dd>' + esc(formatRupees(order.amount_paise)) + '</dd></dl>' +
    '<p class="note">Simulation only. No money moves or bank details are needed.</p>' +
    '<form method="post" class="actions" action="' + esc(pay.href) + '">' +
    '<button name="outcome" value="success">Pay now</button>' +
    '<button formaction="' + esc(path) + '/cancel">Cancel</button>' +
    '<button name="outcome" value="fail">Simulate failure</button></form>' +
    '<p><a href="' + esc(new URL(path, pay).href) + '">Use the original Kaudi sandbox page</a></p>';
  sendHtml(ctx.res, 200, page({ title: 'Checkout', heading: 'Pay for your slot', body }));
}

export function abandonCheckout(ctx) {
  const { db } = ctx;
  inTransaction(db, () => {
    const order = readOrder(ctx);
    if (order.status === 'cancelled') return;
    if (order.status === 'paid' || !['held', 'expired', 'released'].includes(getHold(db, order.hold_id).state)) {
      throw new ApiError(409, 'CHECKOUT_CLOSED', 'This checkout was already settled. Check your booking.');
    }
    db.prepare("UPDATE orders SET status='cancelled' WHERE id=?").run(order.id);
    db.prepare("UPDATE holds SET state='released' WHERE id=?").run(order.hold_id);
  });
  sendHtml(ctx.res, 200, page({ title: 'Cancelled', heading: 'Checkout cancelled',
    body: '<p>The hold was released. This action made no charge.</p>' }));
}
