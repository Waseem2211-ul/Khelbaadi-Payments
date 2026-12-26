// R1–R7. Keep amounts in integer paise, including negative settlement lines.
import { parseCsv } from '../csv.js';
import { istParts, isValidDate } from '../ist.js';

function money(text) {
  const parts = /^(-?)(\d+|\d{1,3}(?:,\d{2,3})*,\d{3})\.(\d{2})$/.exec(text.trim());
  if (!parts) throw new Error('Invalid settlement amount');
  const amount = Number(parts[2].replaceAll(',', '') + parts[3]);
  if (!Number.isSafeInteger(amount)) throw new Error('Settlement amount out of range');
  return parts[1] ? -amount : amount;
}
function paise(text) {
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) throw new Error('Invalid app amount');
  return Number(text);
}
function due(utc) {
  const time = Date.parse(utc);
  if (!Number.isFinite(time)) throw new Error('Invalid transaction timestamp');
  return istParts(time + 2 * 86400000).date;
}
const percent = (n, rate) => Number((BigInt(n) * BigInt(rate) + 50n) / 100n);

function classify(app, settled, cutoff) {
  if (!app) return 'NOT_IN_APP';
  if (!settled) return app.expected_settle_date > cutoff ? 'IN_TRANSIT' : 'MISSING_IN_SETTLEMENT';
  if (settled.count > 1) return 'DUPLICATE_IN_SETTLEMENT';
  const signed = app.kind === 'refund' ? -app.app_paise : app.app_paise;
  if (signed !== settled.gross) return 'AMOUNT_MISMATCH';
  if (settled.fee !== app.expected_fee_paise || settled.tax !== app.expected_tax_paise ||
      settled.net !== signed - settled.fee - settled.tax) return 'FEE_MISMATCH';
  return 'MATCHED';
}

export function reconcile(appCsvText, settlementCsvText, { settledUpTo }) {
  if (!isValidDate(settledUpTo)) throw new Error('Invalid settlement cutoff');
  const app = new Map(), bank = new Map();
  const totals = { appPaymentsPaise: 0, appRefundsPaise: 0, settledGrossPaise: 0,
    feePaise: 0, taxPaise: 0, netPaise: 0, inTransitPaise: 0 };

  function enter(entity_id, kind, payment_id, amount, utc) {
    if (!entity_id || app.has(entity_id)) throw new Error('Missing or duplicate app entity');
    const fee = kind === 'refund' ? 0 : percent(amount, 2);
    app.set(entity_id, { entity_id, kind, payment_id, app_paise: amount, expected_fee_paise: fee,
      expected_tax_paise: percent(fee, 18), expected_settle_date: due(utc) });
  }
  for (const row of parseCsv(appCsvText)) {
    const paid = paise(row.amount_paise);
    totals.appPaymentsPaise += paid;
    enter(row.payment_id, 'payment', row.payment_id, paid, row.captured_at);
    if (row.refund_id) {
      const returned = paise(row.refund_paise);
      totals.appRefundsPaise += returned;
      enter(row.refund_id, 'refund', row.payment_id, returned, row.refunded_at);
    }
  }
  for (const row of parseCsv(settlementCsvText)) {
    if (!row.entity_id || !['payment','refund'].includes(row.type)) throw new Error('Invalid settlement entity');
    const group = bank.get(row.entity_id) ?? {
      kind: row.type, payment_id: row.payment_id, count: 0, gross: 0, fee: 0, tax: 0, net: 0,
    };
    group.count++;
    group.gross += money(row.amount);
    group.fee += money(row.fee);
    group.tax += money(row.tax);
    group.net += money(row.net);
    bank.set(row.entity_id, group);
  }
  const lines = [];
  for (const entity_id of new Set([...app.keys(), ...bank.keys()])) {
    const a = app.get(entity_id), s = bank.get(entity_id);
    const outcome = classify(a, s, settledUpTo);
    if (outcome === 'IN_TRANSIT') totals.inTransitPaise += a.kind === 'payment' ? a.app_paise : -a.app_paise;
    if (s) {
      totals.settledGrossPaise += s.gross;
      totals.feePaise += s.fee;
      totals.taxPaise += s.tax;
      totals.netPaise += s.net;
    }
    lines.push({
      entity_id, kind: (a ?? s).kind, payment_id: (a ?? s).payment_id, outcome,
      app_paise: a?.app_paise ?? null, settled_paise: s?.gross ?? null,
      fee_paise: s?.fee ?? null, tax_paise: s?.tax ?? null,
      expected_fee_paise: a?.expected_fee_paise ?? null, expected_tax_paise: a?.expected_tax_paise ?? null,
      expected_settle_date: a?.expected_settle_date ?? null,
    });
  }
  lines.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'payment' ? -1 : 1;
    return a.entity_id < b.entity_id ? -1 : a.entity_id > b.entity_id ? 1 : 0;
  });
  return { lines, totals };
}
