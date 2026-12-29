// upload_videos.js [outDir] [style] [chatId] [batchId]
// POSTs rendered MP4s to the Apps Script router callback in chunks bounded by
// MEASURED ENCODED request size. Google's 50 MB POST quota covers OUTBOUND
// UrlFetch only; incoming doPost bodies have no published limit and practitioner
// tests only confirm ~24 MB passes, so every request is asserted under 19 MB
// encoded (base64 inflates ~37%).
// Videos now live in per-kind folders (black-post, white-post, black-story,
// white-story) because the bot decides each card's kind, so every file carries
// its own style to the router. out-videos/meta.json may carry mismatch warnings
// from the renderer; they ride on the final chunk.
// Env: CALLBACK_URL, CALLBACK_SECRET. Logs never print either.
const fs = require('fs');
const path = require('path');

let [outDir, style, chatId, batchId] = process.argv.slice(2);
const { CALLBACK_URL, CALLBACK_SECRET } = process.env;
// A repository_dispatch payload is one JSON object: when the workflow does not
// pass the values as arguments, they come from JOB_JSON (29 Dec 2026 fix - the
// old workflow read a nested client_payload.job that the router never sent).
let JOB = {};
try { JOB = JSON.parse(process.env.JOB_JSON || '{}'); } catch (e) { JOB = {}; }
style = style || JOB.style || 'black';
chatId = chatId || (JOB.chat_id === undefined ? '' : String(JOB.chat_id));
batchId = batchId || JOB.batch_id || '';
// Text->video batches run in parts: every callback carries its part number so
// the router can hold the summary until the last one lands (29 Dec 2026).
const MODE = process.env.VIDEO_MODE || '';
const CHUNK = process.env.CHUNK || '';
const CHUNKS = process.env.CHUNKS || '';
if (!CALLBACK_URL || !CALLBACK_SECRET) throw new Error('callback config missing');
if (!chatId) throw new Error('job payload has no chat_id');

const MAX_REQ_BYTES = 19 * 1024 * 1024; // encoded JSON budget per request
const MAX_FILE_BYTES = 14 * 1024 * 1024; // single-video ceiling (~8 MB expected)

let mismatch = [];
try { mismatch = JSON.parse(fs.readFileSync(path.join(outDir, 'meta.json'), 'utf8')).mismatch || []; } catch (e) {}

(async () => {
  const files = [];
  for (const dirName of fs.readdirSync(outDir).sort()) {
    const m = /^(black|white)-(post|story)$/.exec(dirName);
    if (!m) continue;
    const dir = path.join(outDir, dirName);
    for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.mp4')).sort()) {
      files.push({ name: f, fmt: m[2], style: m[1], path: path.join(dir, f), size: fs.statSync(path.join(dir, f)).size });
    }
  }
  if (!files.length) throw new Error('no videos found');
  for (const f of files) {
    if (f.size > MAX_FILE_BYTES)
      throw new Error(`video too large for callback route: ${f.name} (${f.size} bytes) - needs a different delivery route`);
  }

  let chunk = [], chunkBytes = 0, sent = 0, idx = 0;
  const flush = async (done) => {
    if (!chunk.length) return;
    idx++;
    const payload = {
      callback_secret: CALLBACK_SECRET, kind: 'videos', style, chat_id: chatId, batch_id: batchId || '',
      count: chunk.length, done,
      files: chunk.map(f => ({ name: f.name, fmt: f.fmt, style: f.style, b64: fs.readFileSync(f.path).toString('base64') }))
    };
    if (MODE) payload.mode = MODE;
    if (CHUNK) payload.chunk = Number(CHUNK);
    if (CHUNKS) payload.chunks = Number(CHUNKS);
    if (done && mismatch.length) payload.mismatch = mismatch;
    const body = JSON.stringify(payload);
    const bytes = Buffer.byteLength(body);
    if (bytes > MAX_REQ_BYTES) throw new Error(`encoded request ${bytes} bytes exceeds budget - chunker bug`);
    const res = await fetch(CALLBACK_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    if (!res.ok) throw new Error('callback failed: ' + res.status);
    sent += chunk.length;
    console.log(`chunk ${idx}: ${chunk.length} videos, ${bytes} bytes encoded, accepted`);
    chunk = []; chunkBytes = 0;
  };

  for (const f of files) {
    const entryBytes = Math.ceil(f.size / 3) * 4 + Buffer.byteLength(f.name) + 32;
    if (chunkBytes + entryBytes > MAX_REQ_BYTES * 0.95) await flush(false);
    chunk.push(f); chunkBytes += entryBytes;
  }
  await flush(true);
  console.log(`uploaded ${sent}/${files.length} videos via callback`);
})().catch(e => { console.error('video upload failed:', e.message); process.exit(1); });
