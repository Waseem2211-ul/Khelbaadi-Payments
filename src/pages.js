// Small server-rendered pages (the payment return page). Use page() so every page looks the same.
export const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** A whole HTML page. `body` is trusted HTML: escape every value you put into it with escapeHtml(). */
export function page({ title, heading, body, tone = 'info' }) {
  const signal = { ok: '✓', error: '!', info: 'i' }[tone] || 'i';
  return `<!doctype html>
<html lang="en-IN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} - Khelbaadi Turfs (fictional)</title>
<meta name="referrer" content="no-referrer">
  <link rel="icon" href="/pitch.svg">
  <link rel="stylesheet" href="/style.css"></head>
<body><header class="top"><a class="brand" href="/"><img alt="" width="38" height="38" src="/pitch.svg">Khelbaadi Turfs</a><span class="badge">Sandbox</span></header>
<main class="result">
<div class="signal ${escapeHtml(tone)}" aria-hidden="true">${signal}</div>
<h1>${escapeHtml(heading)}</h1>${body}
<p class="back"><a href="/">Back to booking</a></p>
</main></body></html>`;
}
