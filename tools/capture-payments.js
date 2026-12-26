// Optional evidence from a real Chromium render of the local sandbox, using an isolated test database.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { startShop } from '../test/helpers.js';

const chrome = process.env.CHROME_BIN || 'google-chrome';
const run = promisify(execFile);
const dir = mkdtempSync(join(tmpdir(), 'payment-preview-'));
const out = resolve('docs/screens');
const shop = await startShop();
const phone = '9000000113';

async function capture(name, url, required) {
  async function render(mode) {
    try {
      const { stdout } = await run(chrome, [
        '--headless', '--disable-gpu', '--no-first-run', '--disable-background-networking',
        '--user-data-dir=' + dir, '--window-size=1120,800', '--virtual-time-budget=4000',
        mode, url,
      ], { timeout: 45000, maxBuffer: 2 ** 21 });
      return stdout;
    } catch (err) {
      // Avoid printing the signed return URL in CI logs.
      throw new Error('Could not start or finish Chrome for ' + name + ' (' + err.code + ')');
    }
  }
  const html = await render('--dump-dom');
  for (const phrase of required) assert.ok(html.includes(phrase), name + ' is missing ' + phrase);
  assert.ok(!html.includes(phone), 'Do not show the phone number');
  await render('--screenshot=' + join(out, name + '.png'));
  console.log('Saved ' + name);
}

try {
  mkdirSync(out, { recursive: true });
  const hold = await shop.post('/api/holds', { slotId: 'VN-C1-2026-12-19-18', name: 'Demo player', phone });
  assert.equal(hold.status, 201);
  const order = await shop.post('/api/holds/' + hold.body.holdId + '/checkout');
  assert.equal(order.status, 201);
  const payment = await fetch(order.body.checkoutUrl + '/pay', {
    method: 'POST', body: new URLSearchParams({ outcome: 'success' }), redirect: 'manual',
  });
  assert.equal(payment.status, 303);
  assert.equal((await shop.sim.deliverPending())[0].status, 200);
  const ref = (await shop.get('/api/holds/' + hold.body.holdId)).body.bookingRef;
  assert.match(ref, /^KB-[A-Z0-9]{6}$/);
  await capture('return-booked', payment.headers.get('location'), ['Your slot is booked', ref, 'VN-C1']);
  const cancel = await shop.post('/api/bookings/' + ref + '/cancel', { phone });
  assert.equal(cancel.body.booking.refund.status, 'processed');
  await shop.sim.deliverPending();
  await capture('booking-cancelled', shop.base + '/booking.html?ref=' + ref, [ref, 'Cancelled', 'Processed']);
} finally {
  await shop.close();
  rmSync(dir, { recursive: true, force: true });
}
