// report_failure.js - posts a render failure back to the router WITH the reason.
// Env: CALLBACK_URL, CALLBACK_SECRET, CHAT_ID, BATCH_ID, CHUNK, CHUNKS, MODE,
//      REASON (the renderer's own message, from error.txt) or STAGE (which step died).
// 29 Dec 2026: a failed job used to reach him as "Videos done: 0 added to queue",
// so the failure carried no reason at all.
const fs = require('fs');

const { CALLBACK_URL, CALLBACK_SECRET, CHAT_ID, BATCH_ID, REASON, STAGE } = process.env;
if (!CALLBACK_URL || !CALLBACK_SECRET) throw new Error('callback config missing');

let reason = (REASON || '').trim();
if (!reason) {
  try { reason = fs.readFileSync('error.txt', 'utf8').trim(); } catch (e) {}
}
if (!reason) {
  // The card step's own last lines, so a card failure is explained too.
  try {
    const log = fs.readFileSync('cards.log', 'utf8').trim().split('\n').filter(Boolean);
    const last = log[log.length - 1] || '';
    if (last && !/^DONE|^rendered|^cards:/.test(last)) reason = last.replace(/\[pageerror\]\s*/, 'card page error: ');
    else if (/pageerror/.test(log.join(' '))) reason = 'the card page hit a script error: ' + (log.find(l => /pageerror/.test(l)) || '').slice(0, 160);
  } catch (e) {}
}
if (!reason) reason = 'the render job stopped before it finished - the GitHub run log has the detail';

const payload = {
  callback_secret: CALLBACK_SECRET,
  kind: 'videos',
  status: 'failed',
  reason: reason.slice(0, 300),
  chat_id: CHAT_ID,
  batch_id: BATCH_ID || '',
  count: 0,
  done: true,
  files: []
};
if (process.env.CHUNK) payload.chunk = Number(process.env.CHUNK);
if (process.env.CHUNKS) payload.chunks = Number(process.env.CHUNKS);
if (process.env.MODE) payload.mode = process.env.MODE;

(async () => {
  const res = await fetch(CALLBACK_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
  });
  console.log('failure reported:', res.status, '|', payload.reason);
  if (!res.ok) throw new Error('failure callback rejected: ' + res.status);
})().catch(e => { console.error('could not report the failure:', e.message); process.exit(1); });
