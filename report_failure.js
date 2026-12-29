// report_failure.js - posts a render failure back to the router WITH the reason.
// Env: CALLBACK_URL, CALLBACK_SECRET, CHAT_ID, BATCH_ID, CHUNK, CHUNKS, MODE,
//      REASON (the renderer's own message, from error.txt) or STAGE (which step died).
// 29 Dec 2026: a failed job used to reach him as "Videos done: 0 added to queue",
// so the failure carried no reason at all.
const fs = require('fs');

const { CALLBACK_URL, CALLBACK_SECRET, REASON, STAGE } = process.env;
if (!CALLBACK_URL || !CALLBACK_SECRET) throw new Error('callback config missing');

// The dispatch payload carries the job; a missing or malformed payload must not
// stop the failure report itself (that is what left him with silence on 29 Dec).
let JOB = {};
try { JOB = JSON.parse(process.env.JOB_JSON || '{}'); } catch (e) { JOB = {}; }
const CHAT_ID = process.env.CHAT_ID || (JOB.chat_id === undefined ? '' : String(JOB.chat_id));
const BATCH_ID = process.env.BATCH_ID || JOB.batch_id || '';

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
const CHUNK = process.env.CHUNK || JOB.chunk;
const CHUNKS = process.env.CHUNKS || JOB.chunks;
if (CHUNK) payload.chunk = Number(CHUNK);
if (CHUNKS) payload.chunks = Number(CHUNKS);
if (process.env.MODE || JOB.mode) payload.mode = process.env.MODE || JOB.mode;

(async () => {
  const res = await fetch(CALLBACK_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
  });
  console.log('failure reported:', res.status, '|', payload.reason);
  if (!res.ok) throw new Error('failure callback rejected: ' + res.status);
})().catch(e => { console.error('could not report the failure:', e.message); process.exit(1); });
