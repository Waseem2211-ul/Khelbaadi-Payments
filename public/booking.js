// "Your booking" page: look a booking up by its reference and cancel it (rules P7 and P9).
import { formatHour, formatRupees } from './format.js';

const $ = (id) => document.getElementById(id);
const els = {
  findForm: $('find-form'), ref: $('ref'), findError: $('find-error'),
  booking: $('booking'), bRef: $('b-ref'), bSlot: $('b-slot'), bAmount: $('b-amount'), bState: $('b-state'),
  bRefund: $('b-refund'), bRule: $('b-rule'), cancelForm: $('cancel-form'), phone: $('phone'),
  cancelBtn: $('cancel-btn'), cancelError: $('cancel-error'),
};

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) {
    const err = new Error(data?.error?.message || `Request failed (${res.status})`);
    err.code = data?.error?.code;
    throw err;
  }
  return data;
}

/** 'VN-C1-2026-12-19-18' -> 'VN-C1, 2026-12-19, 6 pm - 7 pm' */
function describeSlot(slotId) {
  const m = /^([A-Z]+-[A-Z]\d)-(\d{4}-\d{2}-\d{2})-(\d{2})$/.exec(slotId);
  if (!m) return slotId;
  const h = Number(m[3]);
  const hh = (n) => `${String(n).padStart(2, '0')}:00`;
  return `${m[1]}, ${m[2]}, ${formatHour(hh(h))} - ${formatHour(hh(h + 1))}`;
}

const params = new URLSearchParams(location.search);
const office = params.get('mode') === 'office';
let booking, serial = 0;
if (office) {
  $('find-title').textContent = 'Office refunds';
  document.querySelector('.tag').textContent = 'Cancel an eligible booking and refund it in full.';
  $('office-amount').hidden = false;
  $('switch').href = '/booking.html';
  $('switch').textContent = 'Customer view';
  document.title = 'Office refunds · Khelbaadi Turfs';
}

function render(b) {
  booking = b;
  const cancelled = b.state === 'cancelled';
  const pending = b.refund?.status === 'requested';
  els.bRef.textContent = b.ref;
  els.bSlot.textContent = describeSlot(b.slotId) + ' IST';
  els.bAmount.textContent = formatRupees(b.amountPaise);
  els.bState.textContent = cancelled ? 'Cancelled' : 'Confirmed';
  els.bRefund.textContent = b.refund ? formatRupees(b.refund.amountPaise) +
    (pending ? ' · Requested' : ' · Processed') : 'None';
  els.bRule.textContent = cancelled
    ? (pending ? 'Refund requested. Retry below to check it using the same refund number.'
      : 'Your slot is free again. The sandbox has processed your full refund.')
    : b.canCancel ? 'Cancel at least 24 hours before your slot for a full refund.'
      : 'The slot starts in less than 24 hours or has already started. Cancellation is closed.';
  els.cancelForm.hidden = !b.canCancel && !pending;
  els.cancelBtn.textContent = pending ? 'Retry refund' : office ? 'Refund in full' : 'Cancel this booking';
  $('amount').value = (b.amountPaise / 100).toFixed(2);
  els.phone.value = '';
  els.booking.hidden = false;
}

async function show(ref) {
  const thisRequest = ++serial;
  els.findError.textContent = els.cancelError.textContent = '';
  els.booking.hidden = true;
  booking = null;
  params.set('ref', ref);
  history.replaceState(null, '', '?' + params);
  try {
    const data = await api('GET', '/api/bookings/' + encodeURIComponent(ref));
    if (thisRequest === serial) render(data);
  } catch (error) {
    if (thisRequest === serial) els.findError.textContent = error.code === 'NO_SUCH_BOOKING'
      ? 'No booking found. Check the reference on your receipt.' : error.message;
  }
}
els.findForm.addEventListener('submit', event => {
  event.preventDefault();
  els.ref.value = els.ref.value.trim().toUpperCase();
  show(els.ref.value);
});
els.cancelForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (!booking || els.cancelBtn.disabled) return;
  const message = booking.state === 'cancelled' ? 'Retry this refund?' :
    'Cancel ' + booking.ref + ' and return ' + formatRupees(booking.amountPaise) + ' in the sandbox?';
  if (!window.confirm(message)) return;
  const version = serial;
  els.cancelError.textContent = '';
  els.cancelBtn.disabled = true;
  try {
    const path = '/api/bookings/' + encodeURIComponent(booking.ref) + (office ? '/refund' : '/cancel');
    const body = { phone: els.phone.value };
    if (office) body.amountPaise = booking.amountPaise;
    const response = await api('POST', path, body);
    if (version === serial) render(response.booking);
  } catch (error) {
    if (version === serial) els.cancelError.textContent = error.message;
  } finally { els.cancelBtn.disabled = false; }
});
if (params.get('ref')) {
  els.ref.value = params.get('ref').toUpperCase();
  show(els.ref.value);
}
