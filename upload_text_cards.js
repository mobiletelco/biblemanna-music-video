// upload_text_cards.js <cardsDir> <style> <chatId> [batchId]
// Posts the cards rendered from a text list back to the router, so they are
// saved to his Images folder with their sheet rows exactly like a card batch
// (29 Dec 2026: he wants the cards kept, not just the videos).
// Captions come from the list itself (body + reference / -ATTRIBUTION), never
// from the numbered file names, so the sheet's Name column reads correctly and
// a resend is recognised as a duplicate.
// Env: CALLBACK_URL, CALLBACK_SECRET, JOB_JSON. Logs never print either secret.
const fs = require('fs');
const path = require('path');

const [dir, argStyle, argChat, argBatch] = process.argv.slice(2);
const { CALLBACK_URL, CALLBACK_SECRET, JOB_JSON } = process.env;
if (!CALLBACK_URL || !CALLBACK_SECRET) throw new Error('callback config missing');

const MAX_REQ_BYTES = 19 * 1024 * 1024;

const job = JSON.parse(JOB_JSON || '{}');
const style = argStyle || job.style || 'black';
const chatId = argChat || (job.chat_id === undefined ? '' : String(job.chat_id));
const batchId = argBatch || job.batch_id || '';
if (!chatId) throw new Error('job payload has no chat_id');
const cards = job.cards || [];

(async () => {
  const names = fs.readdirSync(dir).filter(f => /^\d{3}\.jpe?g$/i.test(f)).sort();
  if (!names.length) throw new Error('no cards to upload');
  if (cards.length && names.length !== cards.length) {
    throw new Error(`rendered ${names.length} cards for a ${cards.length}-card part`);
  }
  const items = names.map((f, i) => {
    const card = cards[i] || {};
    const caption = [String(card.body || '').trim(), String(card.ref || '').trim()].filter(Boolean).join('\n');
    return { name: f.replace(/\.jpeg$/i, '.jpg'), caption: caption, b64: fs.readFileSync(path.join(dir, f)).toString('base64') };
  });
  let chunk = [], chunkBytes = 0, sent = 0, idx = 0;
  const flush = async (done) => {
    if (!chunk.length) return;
    idx++;
    const payload = { callback_secret: CALLBACK_SECRET, kind: 'cards', style, chat_id: chatId,
                      batch_id: batchId || '', mode: 'text', count: chunk.length, done, files: chunk };
    const body = JSON.stringify(payload);
    const bytes = Buffer.byteLength(body);
    if (bytes > MAX_REQ_BYTES) throw new Error(`encoded request ${bytes} bytes exceeds budget - chunker bug`);
    const res = await fetch(CALLBACK_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    if (!res.ok) throw new Error('card callback failed: ' + res.status);
    sent += chunk.length;
    console.log(`cards chunk ${idx}: ${chunk.length} cards, ${bytes} bytes encoded, accepted`);
    chunk = []; chunkBytes = 0;
  };
  for (const it of items) {
    const entryBytes = it.b64.length + Buffer.byteLength(it.name) + Buffer.byteLength(it.caption) + 64;
    if (chunkBytes + entryBytes > MAX_REQ_BYTES * 0.95) await flush(false);
    chunk.push(it); chunkBytes += entryBytes;
  }
  await flush(true);
  console.log(`uploaded ${sent}/${items.length} cards via callback`);
})().catch(e => { console.error('card upload failed:', e.message); process.exit(1); });
