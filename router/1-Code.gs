/**
 * BibleManna Auto - Telegram <-> GitHub <-> Drive router (NO n8n).
 * New standalone Apps Script project, deployed as web app (execute as: Me,
 * access: Anyone) with the NEW bot's webhook pointing at its /exec URL.
 * Never edit the existing "BibleManna Images" / "Story Video" projects.
 *
 * Script Properties (Project Settings, never committed):
 *   BOT_TOKEN       - new bot token (collected via Instinct secure form)
 *   OWNER_CHAT_ID   - owner's numeric Telegram chat ID (allowlist)
 *   GITHUB_TOKEN    - fine-grained PAT, contents+actions RW on the repo
 *   GITHUB_REPO     - e.g. mobiletelco/biblemanna-music-video
 *   CALLBACK_SECRET - random string, same value as the repo secret
 *   WEBHOOK_SECRET  - random string required as ?secret= on the webhook URL
 *   MODE            - OFF (no side effects), DEMO (narrow private demo: owner-only
 *                       Telegram, render-cards dispatch only, demo-folder writes only),
 *                       or LIVE (full production handlers)
 */

const CFG = () => PropertiesService.getScriptProperties().getProperties();
const SHEET_ID = '17_Vknpgh0E1mA4jIyzlRoFRakTJ7uuxhgUc2hC4eSKg';
const IMAGE_FOLDERS = {
  black: { id: '1xCZFm15btt2vljTjUTuReEnApp-l1miH', label: 'Bible Images' },
  white: { id: '1ExkB3LGEFje98MXwtX777GBUyy6q47HT', label: 'Verse Images' }
};
const VIDEO_FOLDERS = {
  'black-post': { id: '1YT1M7VR9AN-UgVVc_Cs0WfjKgO7wFQZn', label: 'Verse Post', tab: 'Verse Video' },
  'white-post': { id: '1qTb0z6LjIejtHSchW6QyDFtOl3Qfiwkq', label: 'Quotes Post', tab: 'Verse Video' },
  'black-story': { id: '19XHOsLIe09vVlCnxYvK_4gvLnU89ZLL2', label: 'Verse Story', tab: 'Story Video' },
  'white-story': { id: '1EkyXCCVZNRc89YgFfe4KZv5nqv_q50OD', label: 'Quotes Story', tab: 'Story Video' }
};
const DONE_FOLDER = '17wlQ1YOl_YntJy-SCAKcQWhZHVOEUwau';

// Bible book names (full + common abbreviations) for recognizing plain pasted
// verses. Numbered books carry their digit ("1 John 4:19"), matched longest-first
// so the digit is never left in the body. One source feeds both the intake
// recognizer (VERSE_REF_ANY_) and the parse-time splitters (REF_TAIL_/REF_ONLY_).
const BOOK_SRC_ = '(?:[1-3]\\s+(?:John|Samuel|Kings|Corinthians|Thessalonians|Timothy|Peter|Chronicles|Sam|Kgs|Cor|Thess|Tim|Pet|Chron)|' +
  '(?:Genesis|Exodus|Leviticus|Numbers|Deuteronomy|Joshua|Judges|Ruth|Ezra|Nehemiah|Esther|Job|Psalms?|Proverbs|Ecclesiastes|Song of Solomon|Song of Songs|Isaiah|Jeremiah|Lamentations|Ezekiel|Daniel|Hosea|Joel|Amos|Obadiah|Jonah|Micah|Nahum|Habakkuk|Zephaniah|Haggai|Zechariah|Malachi|Matthew|Mark|Luke|John|Acts|Romans|Galatians|Ephesians|Philippians|Colossians|Titus|Philemon|Hebrews|James|Jude|Revelation|' +
  'Gen|Ex|Lev|Num|Deut|Josh|Judg|Neh|Est|Psa?|Prov|Eccl|Isa|Jer|Lam|Ezek|Dan|Hos|Obad|Mic|Nah|Hab|Zeph|Hag|Zech|Mal|Matt|Mk|Lk|Jn|Rom|Gal|Eph|Phil|Col|Tit|Philem|Heb|Jas|Rev))';
const REF_SRC_ = BOOK_SRC_ + '\\s+\\d+:\\d+(?:\\s*[-\\u2013]\\s*\\d+)?';
// A reference may end the verse line ('... thou goest.-Joshua 1:9') or sit alone on
// its own line, with or without the dash his lists use ("-Joshua 1:9", "- Psalm 23:1")
// and with or without the old '* ' bullet or indentation.
const REF_PREFIX_SRC_ = '[-\\u2013\\u2014\\u2022*]\\s*';
const REF_TAIL_ = new RegExp('^(.+?)\\s*(?:' + REF_PREFIX_SRC_ + ')?(' + REF_SRC_ + ')$', 'i');
const REF_ONLY_ = new RegExp('^(?:' + REF_PREFIX_SRC_ + ')?(' + REF_SRC_ + ')$', 'i');
const VERSE_REF_ANY_ = new RegExp('(?:^|[\\s\\-\\u2013\\u2014\\u2022*])' + REF_SRC_, 'im');

// Parse a raw pasted list into cards. Verse format: heading/blank/other lines ignored,
// ' * body' immediately followed by an indented ref line. Quotes format: body line
// immediately followed by a '-ATTRIBUTION' line; unpaired lines (headings, trailing
// chat text) are ignored. Plain verse format (no bullets): verse text with the
// reference at the end of the line ('... John 3:16') or alone on the next line;
// wrapped verse text keeps its line breaks and any text before the first completed
// card is preserved into that card's body (never silently dropped). Returns
// { style, cards: [{body, ref}] } or null when the text is not a recognizable
// complete list. Verse text and attributions stay verbatim.
// Strict by design: any structural anomaly (missing ref, merged lines from a manual
// message split, unknown attribution shape) rejects the whole batch instead of
// rendering guessed or altered cards.
function parseRawList_(text) {
  const lines = String(text).split('\n').map(l => l.replace(/\r$/, '').trim());
  const filled = lines.filter(l => l);
  if (!filled.length) return null;

  const isAttr = t => /^[-\u2013\u2014]\s*(GOD|JESUS|LORD|CHRIST)$/i.test(t);
  const hasAttr = filled.some(isAttr);
  const hasRef = filled.some(t => REF_ONLY_.test(t) || REF_TAIL_.test(t));

  // 1. Quotes (white): every card body is closed by its own -ATTRIBUTION line.
  if (hasAttr && !hasRef) {
    const cards = [];
    let pending = null;
    for (const t of filled) {
      if (isAttr(t)) {
        if (pending === null) return null; // attribution without a body
        cards.push({ body: pending, ref: '-' + t.replace(/^[-\u2013\u2014]\s*/, '').toUpperCase() });
        pending = null;
        continue;
      }
      if (/-(GOD|JESUS|LORD|CHRIST)$/i.test(t)) return null; // merged body+attribution
      if (pending !== null && cards.length) return null;     // attribution missing mid-list
      pending = t; // pre-card lines (headings) get overwritten by the first body
    }
    if (!cards.length) return null;
    return { style: 'white', cards: cards, dropped: pending ? 1 : 0 };
  }

  // 2. Bible verses (black): the reference closes the card, either at the end of the
  //    verse line or alone on the next line. The reference may carry his dash
  //    ("-Joshua 1:9"), an old '* ' bullet, or plain indentation. Verse text stays
  //    verbatim, including line breaks inside a wrapped verse.
  if (hasRef) {
    const cards = [];
    let pending = null;
    for (const t of filled) {
      const line = t.replace(/^\*\s+/, ''); // legacy '* body' bullet
      const only = line.match(REF_ONLY_);
      if (only) {
        if (pending === null) return null; // reference with no verse text above it
        cards.push({ body: pending, ref: only[1].trim() });
        pending = null;
        continue;
      }
      const tail = line.match(REF_TAIL_);
      if (tail) {
        const body = ((pending === null ? '' : pending + '\n') + tail[1].trim()).trim();
        if (!body) return null;
        cards.push({ body: body, ref: tail[2].trim() });
        pending = null;
        continue;
      }
      pending = pending === null ? line : pending + '\n' + line;
    }
    if (!cards.length) return null;
    // A pending line left after the last completed card is a verse missing its
    // reference: counted as dropped so the close path rejects and keeps the buffer.
    return { style: 'black', cards: cards, dropped: pending ? 1 : 0 };
  }
  return null;
}

function cardsToListText_(cards) {
  return cards.map(c => c.body + '\n' + c.ref).join('\n\n');
}

// Raw batch storage. Script Properties have a small per-value cap (verified live by
// propertyQuotaProbe), so the buffered text is chunked across RAW_BATCH_0..N-1 with
// a RAW_BATCH_META index. Expiry never drops data silently: rawExpire_ moves the
// fragments to RAW_EXPIRED_* and records a readout so an abandoned batch stays
// recoverable and the user is told on their next message.
const RAW_CHUNK_SIZE_ = 7000;
function rawMeta_(sp) { try { return JSON.parse(sp.getProperty('RAW_BATCH_META') || 'null'); } catch (e) { return null; } }
function rawAppend_(sp, text, chatId) {
  const prev = rawLoad_(sp);
  // Fragments are whole Telegram messages. Join them on a line boundary: gluing the
  // last line of one message to the first line of the next merged a verse with the
  // following reference and corrupted the list.
  let add = String(text);
  if (prev && prev.text && !/\n$/.test(prev.text)) add = '\n' + add.replace(/^\n+/, '');
  const full = (prev ? prev.text : '') + add;
  const oldN = prev ? prev.meta.n : 0;
  const chunks = [];
  for (let i = 0; i < full.length; i += RAW_CHUNK_SIZE_) chunks.push(full.slice(i, i + RAW_CHUNK_SIZE_));
  for (let i = chunks.length; i < oldN; i++) sp.deleteProperty('RAW_BATCH_' + i);
  chunks.forEach((c, i) => sp.setProperty('RAW_BATCH_' + i, c));
  sp.setProperty('RAW_BATCH_META', JSON.stringify({ n: chunks.length, chars: full.length, parts: (prev ? prev.meta.parts : 0) + 1, ts: Date.now(), chat_id: chatId }));
  return rawMeta_(sp);
}
function rawLoad_(sp) {
  const m = rawMeta_(sp);
  if (!m) return null;
  let t = '';
  for (let i = 0; i < m.n; i++) t += sp.getProperty('RAW_BATCH_' + i) || '';
  return { text: t, meta: m };
}
function rawClear_(sp) {
  const m = rawMeta_(sp);
  const n = m ? m.n : 0;
  for (let i = 0; i < n; i++) sp.deleteProperty('RAW_BATCH_' + i);
  sp.deleteProperty('RAW_BATCH_META');
}
function rawExpire_(sp) {
  const b = rawLoad_(sp);
  if (!b) return null;
  rawClear_(sp);
  const chunks = [];
  for (let i = 0; i < b.text.length; i += RAW_CHUNK_SIZE_) chunks.push(b.text.slice(i, i + RAW_CHUNK_SIZE_));
  const oldN = Number(sp.getProperty('RAW_EXPIRED_N') || 0);
  for (let i = chunks.length; i < oldN; i++) sp.deleteProperty('RAW_EXPIRED_' + i);
  chunks.forEach((c, i) => sp.setProperty('RAW_EXPIRED_' + i, c));
  sp.setProperty('RAW_EXPIRED_N', String(chunks.length));
  sp.setProperty('RAW_EXPIRED', JSON.stringify({ at: new Date().toISOString(), parts: b.meta.parts, chars: b.meta.chars }));
  return b.meta;
}

// Editor-run probe: finds the real per-value Script Properties cap on this account
// and stores the outcome in QUOTA_PROBE_RESULT (secret-free). Not part of any flow.
function propertyQuotaProbe() {
  const sp = PropertiesService.getScriptProperties();
  const out = { max_ok: 0, failed_at: null };
  let size = 1000;
  try {
    for (; size <= 60000; size += 1000) {
      sp.setProperty('QUOTA_PROBE', 'x'.repeat(size));
      out.max_ok = size;
    }
  } catch (e) {
    out.failed_at = size;
    out.error = String(e).slice(0, 160);
  } finally {
    try { sp.deleteProperty('QUOTA_PROBE'); } catch (e2) {}
  }
  sp.setProperty('QUOTA_PROBE_RESULT', JSON.stringify(out));
}

function doGet() { return ok_(); }

function doPost(e) {
  const p = CFG();
  if (!e || !e.postData) return ok_();
  let body;
  try { body = JSON.parse(e.postData.contents); } catch (err) { return ok_(); }

  // Renderer callback (cards or videos back from GitHub)
  if (body.callback_secret) {
    if (body.callback_secret !== p.CALLBACK_SECRET) return ok_();
    if (String(p.MODE) !== 'LIVE') {
      // OFF mode: count only, no Drive writes, no sheet rows, no sharing changes.
      // Readout proving the secret matched and the OFF branch ran (no secrets stored).
      const spOff = PropertiesService.getScriptProperties();
      spOff.setProperty('OFF_LAST_CALLBACK', new Date().toISOString() + ' kind=' + (body.kind || 'cards') + ' count=' + (body.count || 0) + ' done=' + !!body.done);
      spOff.setProperty('OFF_CALLBACKS_TOTAL', String(Number(spOff.getProperty('OFF_CALLBACKS_TOTAL') || 0) + 1));
      let demoRes = null;
      if (p.DEMO_OUTPUT_FOLDER_ID && Array.isArray(body.files) && body.files.length) {
        demoRes = demoSave_(body, p, spOff); // narrow demo path: Drive save only (cards/videos -> routed folders), no sharing, no sheet
      }
      // Video batch lifecycle: clear only on a confirmed matching callback, fail
      // + bounded auto-retry on a reported failure, suppress the summary on a
      // duplicate callback for an already-settled batch.
      const suppressSummary = (body.kind === 'videos' && body.batch_id) ? videoBatchCallback_(p, body) : false;
      // Telegram copies: every saved card goes to the owner as a byte-exact
      // document (FULL HD, no recompression) as its chunk lands, so multi-chunk
      // batches copy every card. Counters are cumulative per batch (reset by
      // dispatch_); a retried chunk re-saves nothing, so it re-copies nothing.
      // Videos reach Telegram from the renderer itself, sent the same way.
      if (String(p.MODE) === 'DEMO' && demoRes && demoRes.blobs && demoRes.blobs.length) {
        let s = 0, f = 0;
        for (const b of demoRes.blobs) { if (tgDocument_(p, body.chat_id, b)) s++; else f++; }
        const tgSent = Number(spOff.getProperty('DEMO_TG_SENT') || 0) + s;
        const tgFailed = Number(spOff.getProperty('DEMO_TG_FAILED') || 0) + f;
        spOff.setProperty('DEMO_TG_SENT', String(tgSent));
        spOff.setProperty('DEMO_TG_FAILED', String(tgFailed));
        spOff.setProperty('OFF_LAST_TG_COPY', new Date().toISOString() + ' sent=' + tgSent + ' failed=' + tgFailed);
      }
      if (body.done && body.status !== 'failed' && !suppressSummary) {
        if (String(p.MODE) === 'DEMO') {
          tg_(p, 'sendMessage', { chat_id: body.chat_id,
            text: demoSummary_(body, demoRes, Number(spOff.getProperty('DEMO_TG_SENT') || 0), Number(spOff.getProperty('DEMO_TG_FAILED') || 0)) });
        } else {
          tg_(p, 'sendMessage', { chat_id: body.chat_id,
            text: 'OFF mode: received ' + (body.count || 0) + ' rendered file(s) from GitHub. Nothing uploaded.' });
        }
      }
      return ok_();
    }
    return body.kind === 'videos' ? handleVideosCallback_(body, p) : handleCardsCallback_(body, p);
  }

  // Telegram update - webhook secret gate
  if (!p.WEBHOOK_SECRET || !e.parameter || e.parameter.secret !== p.WEBHOOK_SECRET) { markIntake_('rejected=secret'); return ok_(); }

  const upd = body;
  if (upd.update_id) {
    const sp = PropertiesService.getScriptProperties();
    const last = Number(sp.getProperty('LAST_UPDATE_ID') || 0);
    // Drop only an exact duplicate of the last update. A LOWER id used to be dropped
    // too, which silently swallowed real messages whenever the stored watermark got
    // ahead (for example after a manual reset or a test post): the user saw nothing
    // and the list was lost. A stale-but-real message is processed, never discarded.
    if (upd.update_id === last) { markIntake_('rejected=duplicate id=' + upd.update_id); return ok_(); }
    sp.setProperty('LAST_UPDATE_ID', String(upd.update_id));
  }
  const msg = upd.message;
  if (!msg || !msg.from) { markIntake_('rejected=no_message'); return ok_(); }
  const chatId = String(msg.chat.id);
  if (String(msg.from.id) !== String(p.OWNER_CHAT_ID)) { markIntake_('rejected=non_owner'); return ok_(); } // owner allowlist

  const text = (msg.text || '').trim();
  const docs = msg.document ? [msg.document] : [];
  if (msg.audio) {
    // Telegram sends music-player uploads as msg.audio, not msg.document.
    // Normalize to the document shape so the video batch can hear them.
    const a = msg.audio;
    docs.push({ file_id: a.file_id,
      file_name: a.file_name || ((a.title || 'audio') + '.mp3'),
      mime_type: a.mime_type || 'audio/mpeg' });
  }

  try {
    if (text.startsWith('/verse_cards') || text.startsWith('/quotes_cards')) {
      const style = text.startsWith('/verse_cards') ? 'black' : 'white';
      const list = text.replace(/^\/\w+_cards\s*/, '').trim();
      if (!list) { tg_(p, 'sendMessage', { chat_id: chatId, text: 'Send the list text after the command.' }); return ok_(); }
      markIntake_('accepted cmd=cards style=' + style + ' effects=' + (String(p.MODE) === 'OFF' ? 'suppressed_OFF' : 'sent'));
      dispatch_(p, 'render-cards', { style: style, list_text: list, chat_id: chatId });
      tg_(p, 'sendMessage', { chat_id: chatId, text: 'Rendering ' + style + ' cards on GitHub. Summary follows here.' });
    } else if (/^\/biblemanna?_video_quotes\b/i.test(text) || text.startsWith('/biblemanna_video')) {
      const quotesCmd = /^\/biblemanna?_video_quotes\b/i.test(text);
      const batchStyle = quotesCmd ? 'white' : 'black'; // the command decides; the colour only warns
      // DEMO opens the same owner-only batch; the render leg stays isolated from
      // production effects (no sheet, no sharing, no TG from the router; saves via demoSave_).
      const spV = PropertiesService.getScriptProperties();
      const existingV = spV.getProperty('VIDEO_BATCH');
      if (existingV) {
        const ev = JSON.parse(existingV);
        markIntake_('rejected=video_batch_exists status=' + (ev.status || 'collecting'));
        tg_(p, 'sendMessage', { chat_id: chatId, text: 'A video batch is already open (' + ev.images.length + ' image(s), ' + ev.audios.length + ' audio(s)' + (ev.status === 'dispatched' ? ', rendering now' : '') + '). Send files then /go, or send: cancel to discard it first.' });
        return ok_();
      }
      markIntake_('accepted cmd=video_batch_open effects=' + (String(p.MODE) === 'OFF' ? 'suppressed_OFF' : 'sent'));
      spV.setProperty('VIDEO_BATCH',
        JSON.stringify({ images: [], audios: [], style: batchStyle, chat_id: chatId, ts: Date.now(), batch_id: 'vb-' + chatId + '-' + Date.now(), status: 'collecting' }));
      tg_(p, 'sendMessage', { chat_id: chatId, text: quotesCmd ? 'Quote batch open. Send images (as files) and MP3s, then /go. 1-10 each.' : 'Send images (as files) and MP3s, then /go. 1-10 each.' });
    } else if (text === '/go') {
      markIntake_('accepted cmd=go effects=' + (String(p.MODE) === 'OFF' ? 'suppressed_OFF' : 'sent'));
      closeVideoBatch_(p);
    } else if (docs.length) {
      markIntake_('accepted cmd=document effects=' + (String(p.MODE) === 'OFF' ? 'suppressed_OFF' : 'sent'));
      addToVideoBatch_(p, docs, chatId);
    } else {
      // Raw pasted list intake: Telegram caps messages at 4096 chars and clients reject
      // longer sends, so the user splits a long list into parts manually. Fragments are
      // buffered verbatim (chunked, see rawAppend_), concatenated with '' and parsed
      // strictly only on the explicit completion signal 'done' - never prematurely.
      // A buffer untouched for 30 minutes is expired but preserved (rawExpire_) and the
      // user is told; nothing is silently dropped.
      const spRaw = PropertiesService.getScriptProperties();
      let batch = rawLoad_(spRaw);
      let expired = null;
      if (batch && Date.now() - Number(batch.meta.ts || 0) > 30 * 60 * 1000) { expired = rawExpire_(spRaw); batch = null; }
      const expiredNote = expired ? 'The earlier unfinished list (' + expired.parts + ' part(s)) was set aside after 30 minutes. Send the full list again, then send: done' : null;
      if (/^\/?cancel$/i.test(text)) {
        const vRaw = spRaw.getProperty('VIDEO_BATCH');
        if (vRaw) {
          const vb = JSON.parse(vRaw);
          spRaw.deleteProperty('VIDEO_BATCH');
          if (vb.status === 'dispatched' && vb.batch_id) spRaw.setProperty('VIDEO_DONE_ID', String(vb.batch_id)); // a discarded render's late callback: files still save, summary suppressed
          markIntake_('accepted cmd=video_cancel images=' + vb.images.length + ' audios=' + vb.audios.length + ' effects=none');
          tg_(p, 'sendMessage', { chat_id: chatId, text: 'Discarded the video batch (' + vb.images.length + ' image(s), ' + vb.audios.length + ' audio(s)). Send /biblemanna_video to start again.' });
          return ok_();
        }
        if (batch) {
          rawClear_(spRaw);
          markIntake_('accepted cmd=raw_cancel parts=' + batch.meta.parts + ' effects=none');
          tg_(p, 'sendMessage', { chat_id: chatId, text: 'Cleared the unfinished list. Send the full list again, then send: done' });
        } else markIntake_('accepted cmd=none effects=none');
        return ok_();
      }
      if (/^\/?done$/i.test(text)) {
        if (!batch) {
          markIntake_('accepted cmd=none' + (expired ? ' expired_parts=' + expired.parts : '') + ' effects=none');
          if (expiredNote) tg_(p, 'sendMessage', { chat_id: chatId, text: expiredNote });
          else tg_(p, 'sendMessage', { chat_id: chatId, text: 'No unfinished list here. Send your list first - quotes each with their -ATTRIBUTION line (for example -GOD), or Bible verses with their references (for example John 3:16) - then send: done' });
          return ok_();
        }
        const parsed = parseRawList_(batch.text);
        if (!parsed) {
          // Preserve the text (RAW_EXPIRED_*) but free the active buffer: keeping a
          // rejected list meant every resend was appended to it, so "send it again"
          // could never work and every retry failed the same way.
          rawExpire_(spRaw);
          markIntake_('accepted cmd=raw_close rejected=parse chars=' + batch.meta.chars + ' preserved=yes effects=none');
          tg_(p, 'sendMessage', { chat_id: chatId, text: 'Could not read that list - a part may be missing or a line got split. I cleared it, so send the whole list again and then send: done' });
          return ok_();
        }
        if (parsed.dropped) {
          // Incomplete tail: keep every fragment, never render a partial list silently.
          markIntake_('accepted cmd=raw_close rejected=incomplete_tail style=' + parsed.style + ' count=' + parsed.cards.length + ' dropped=' + parsed.dropped + ' effects=none');
          tg_(p, 'sendMessage', { chat_id: chatId, text: 'The last line of your list looks incomplete (' + parsed.cards.length + ' complete ' + parsed.style + ' cards found). Finish the last line and send: done - or send: cancel to start over' });
          return ok_();
        }
        markIntake_('accepted cmd=raw_close style=' + parsed.style + ' count=' + parsed.cards.length + ' effects=' + (String(p.MODE) === 'OFF' ? 'suppressed_OFF' : 'sent'));
        dispatch_(p, 'render-cards', { style: parsed.style, list_text: cardsToListText_(parsed.cards), chat_id: chatId });
        rawClear_(spRaw); // only after a successful dispatch: a dispatch failure keeps the whole batch for retry
        tg_(p, 'sendMessage', { chat_id: chatId, text: 'Rendering ' + parsed.cards.length + ' ' + parsed.style + ' cards on GitHub. Summary follows here.' });
        return ok_();
      }
      if (batch || /^\s*\*\s+/m.test(text) || /^-\S/m.test(text) || VERSE_REF_ANY_.test(text)) {
        const m = rawAppend_(spRaw, text, chatId);
        markIntake_('accepted cmd=raw_fragment n=' + m.parts + ' chars=' + m.chars + (expired ? ' expired_parts=' + expired.parts : '') + ' effects=' + (String(p.MODE) === 'OFF' ? 'suppressed_OFF' : 'sent'));
        if (expiredNote) tg_(p, 'sendMessage', { chat_id: chatId, text: expiredNote });
        else if (m.parts === 1) tg_(p, 'sendMessage', { chat_id: chatId, text: 'Got part 1. Send the rest if any, then send: done' });
        return ok_();
      }
      if (expiredNote) {
        markIntake_('accepted cmd=none expired_parts=' + expired.parts + ' effects=none');
        tg_(p, 'sendMessage', { chat_id: chatId, text: expiredNote });
        return ok_();
      }
      markIntake_('accepted cmd=none effects=none');
      tg_(p, 'sendMessage', { chat_id: chatId, text: 'I did not understand that. Send your list - quotes each with their -ATTRIBUTION line (for example -GOD), or Bible verses with their references (for example John 3:16) - then send: done. Or send: cancel' });
    }
  } catch (err) {
    tg_(p, 'sendMessage', { chat_id: chatId, text: 'BibleManna Auto intake error: ' + String(err).slice(0, 200) });
  }
  return ok_();
}

function addToVideoBatch_(p, docs, chatId) {
  const sp = PropertiesService.getScriptProperties();
  let raw = sp.getProperty('VIDEO_BATCH');
  if (!raw) {
    // No command sent: the batch still opens, and each card's background colour
    // decides whether it is a verse or a quote (his rule: "if I forget to give the
    // command, it can always choose the colour to build the video").
    raw = JSON.stringify({ images: [], audios: [], style: 'auto', chat_id: chatId, ts: Date.now(), batch_id: 'vb-' + chatId + '-' + Date.now(), status: 'collecting' });
    sp.setProperty('VIDEO_BATCH', raw);
  }
  const b = JSON.parse(raw);
  if (b.status === 'dispatched') { tg_(p, 'sendMessage', { chat_id: chatId, text: 'Already rendering this batch on GitHub - new files were not added. Wait for the result, or send: cancel to discard it.' }); return; }
  if (b.status === 'failed') b.status = 'collecting';
  for (const d of docs) {
    const name = (d.file_name || '').toLowerCase();
    if (name.endsWith('.mp3') || String(d.mime_type || '').indexOf('audio/') === 0) b.audios.push(d.file_id); else b.images.push({ file_id: d.file_id, name: d.file_name || '' }); // name carried so the renderer can name the file after the verse reference
  }
  b.ts = Date.now();
  // One message per batch, never one per file: the first file sends it and every
  // later file edits that same message, so it reads correctly after the last one.
  const line = 'Got ' + b.images.length + ' image(s), ' + b.audios.length + ' audio(s). /go to render.';
  if (b.tg_msg_id) {
    const edited = tgSend_(p, 'editMessageText', { chat_id: chatId, message_id: b.tg_msg_id, text: line });
    if (!edited) { const sent = tgSend_(p, 'sendMessage', { chat_id: chatId, text: line }); b.tg_msg_id = sent && sent.message_id; }
  } else {
    const sent = tgSend_(p, 'sendMessage', { chat_id: chatId, text: line });
    b.tg_msg_id = sent && sent.message_id;
  }
  sp.setProperty('VIDEO_BATCH', JSON.stringify(b));
}

function closeVideoBatch_(p) {
  const sp = PropertiesService.getScriptProperties();
  const raw = sp.getProperty('VIDEO_BATCH');
  if (!raw) return;
  const b = JSON.parse(raw);
  if (b.status === 'dispatched') {
    tg_(p, 'sendMessage', { chat_id: b.chat_id, text: 'Already rendering this batch on GitHub - I will tell you when it lands (or send: cancel to discard).' });
    return;
  }
  if (!b.images.length || !b.audios.length) {
    // Keep accepted inputs: a rejected /go must never lose uploaded files.
    // The batch clears only on explicit 'cancel' or a successful dispatch.
    const missing = !b.images.length
      ? (!b.audios.length ? 'an image (as a file) and an MP3' : 'at least 1 image (as a file)')
      : 'at least 1 MP3 (music file)';
    tg_(p, 'sendMessage', { chat_id: b.chat_id, text: 'Still missing ' + missing + '. Kept your batch: ' +
      b.images.length + ' image(s), ' + b.audios.length + ' audio(s). Send the missing file(s), then /go - or send: cancel to discard.' });
    return;
  }
  if (b.status === 'failed') b.attempts = 0; // an owner-chosen retry starts a fresh bounded cycle
  if (!b.batch_id) b.batch_id = 'vb-' + b.chat_id + '-' + Date.now();
  if (b.tg_msg_id) {
    // The one intake message stays the batch's single line: the renderer's colour
    // warning is appended to this same message instead of a second one.
    PropertiesService.getScriptProperties().setProperty('VIDEO_MSG_' + b.batch_id,
      JSON.stringify({ id: b.tg_msg_id, text: 'Got ' + b.images.length + ' image(s), ' + b.audios.length + ' audio(s). /go to render.' }));
  }
  // One render at a time: the workflow cancels an in-progress run when a second
  // dispatch arrives, which silently killed two batches. A batch that arrives
  // while another is rendering is KEPT, not dispatched, and the owner is told.
  const actRaw = sp.getProperty('RENDER_ACTIVE');
  if (actRaw) {
    let act = {};
    try { act = JSON.parse(actRaw) || {}; } catch (e) {}
    const ageMin = (Date.now() - Number(act.ts || 0)) / 60000;
    if (act.batch_id && act.batch_id !== b.batch_id && ageMin < 20) {
      tg_(p, 'sendMessage', { chat_id: b.chat_id, text: 'Still rendering the previous batch (started ' + Math.max(1, Math.round(ageMin)) + ' min ago). I kept this one: ' + b.images.length + ' image(s), ' + b.audios.length + ' audio(s). Send /go again when it lands - or send: cancel to discard it.' });
      markIntake_('rejected=render_busy kept images=' + b.images.length + ' audios=' + b.audios.length);
      return;
    }
  }
  dispatch_(p, 'render-videos', { job: JSON.stringify({ chat_id: b.chat_id, images: b.images, audios: b.audios, style: b.style, batch_id: b.batch_id }) });
  sp.setProperty('RENDER_ACTIVE', JSON.stringify({ batch_id: b.batch_id, ts: Date.now() }));
  if (String(p.MODE) === 'LIVE') {
    sp.deleteProperty('VIDEO_BATCH'); // production path unchanged until the go-live review
  } else {
    // Retain the accepted batch until the renderer's callback CONFIRMS it (or
    // reports failure / the tick watchdog times it out): a GitHub-side failure
    // after a successful dispatch must never lose uploaded files.
    b.status = 'dispatched';
    b.dispatch_ts = Date.now();
    b.attempts = (b.attempts || 0) + 1;
    sp.setProperty('VIDEO_BATCH', JSON.stringify(b));
  }
  tg_(p, 'sendMessage', { chat_id: b.chat_id, text: 'Rendering ' + b.images.length + ' videos (post + story) on GitHub.' });
}

/* Failure path shared by the renderer's failure callback and the tick watchdog:
 * one automatic re-dispatch (bounded: 2 attempts total), then a held 'failed'
 * batch the owner can retry with /go or discard with cancel. Files are kept
 * through every branch. */
function failVideoBatch_(p, b, why) {
  const sp = PropertiesService.getScriptProperties();
  const attempts = b.attempts || 1;
  if (attempts < 2) {
    dispatch_(p, 'render-videos', { job: JSON.stringify({ chat_id: b.chat_id, images: b.images, audios: b.audios, style: b.style, batch_id: b.batch_id }) });
    b.attempts = attempts + 1;
    b.dispatch_ts = Date.now();
    b.status = 'dispatched';
    sp.setProperty('VIDEO_BATCH', JSON.stringify(b));
    tg_(p, 'sendMessage', { chat_id: b.chat_id, text: 'The video render hit a problem on GitHub (' + why + '). Retrying automatically (attempt 2 of 2) - your files are safe.' });
  } else {
    b.status = 'failed';
    sp.setProperty('VIDEO_BATCH', JSON.stringify(b));
    tg_(p, 'sendMessage', { chat_id: b.chat_id, text: 'The video render failed twice on GitHub. Your files are still kept - send /go to try again, or send: cancel to discard.' });
  }
}

/* Video callback lifecycle for the DEMO/OFF path. Returns true when the normal
 * 'saved' summary must be suppressed (the failure path sends its own message,
 * or a duplicate callback arrived for an already-settled batch). */
function videoBatchCallback_(p, body) {
  const sp = PropertiesService.getScriptProperties();
  const raw = sp.getProperty('VIDEO_BATCH');
  const b = raw ? JSON.parse(raw) : null;
  if (b && String(b.batch_id) === String(body.batch_id)) {
    if (body.status === 'failed') { failVideoBatch_(p, b, 'GitHub reported a render failure'); return true; }
    if (body.done) { sp.deleteProperty('VIDEO_BATCH'); sp.setProperty('VIDEO_DONE_ID', String(body.batch_id)); }
    return false;
  }
  if (!b && String(sp.getProperty('VIDEO_DONE_ID') || '') === String(body.batch_id)) return true; // settled already: files dedupe by name in demoSave_, no second summary
  return false; // unknown batch: files still save to the demo folder, summary still sent
}

/* Time-driven trigger (every minute): auto-close an idle COMPLETE video batch
   after 60s. An incomplete batch is never auto-closed onto a rejection: it is
   kept (see closeVideoBatch_) and only discarded after 30 idle minutes, with a
   notice - mirroring the raw list's expiry. */
function tick() {
  const p = CFG();
  const sp = PropertiesService.getScriptProperties();
  const raw = sp.getProperty('VIDEO_BATCH');
  if (!raw) return;
  const b = JSON.parse(raw);
  if (b.status === 'dispatched') {
    // Watchdog: a render that neither calls back nor fails within 10 minutes is
    // treated as failed (covers the job dying before any callback) - bounded
    // auto-retry via failVideoBatch_, files always kept.
    if (Date.now() - Number(b.dispatch_ts || 0) > 10 * 60 * 1000) failVideoBatch_(p, b, 'no result after 10 minutes');
    return;
  }
  if (b.status === 'failed') return; // held for the owner: /go retries, cancel discards
  const idle = Date.now() - Number(b.ts || 0);
  if (b.images.length && b.audios.length) {
    if (idle > 60000) closeVideoBatch_(p);
    return;
  }
  if (idle > 30 * 60 * 1000) {
    sp.deleteProperty('VIDEO_BATCH');
    tg_(CFG(), 'sendMessage', { chat_id: b.chat_id, text: 'The unfinished video batch (' + b.images.length +
      ' image(s), ' + b.audios.length + ' audio(s)) was discarded after 30 idle minutes. Send /biblemanna_video to start again.' });
  }
}

function dispatch_(p, eventType, payload) {
  const m = String(p.MODE);
  if (m === 'OFF') return; // hard OFF guard: no GitHub dispatch
  if (m === 'DEMO' && eventType !== 'render-cards' && eventType !== 'render-videos') return; // DEMO: owner-requested card/video renders only
  if (m !== 'LIVE' && m !== 'DEMO') return;
  if ((eventType === 'render-cards' || eventType === 'render-videos') && m === 'DEMO') {
    const spD = PropertiesService.getScriptProperties();
    spD.setProperty('DEMO_SAVED_TOTAL', '0'); // new batch: reset cumulative demo counters
    spD.setProperty('DEMO_SAVED_LABELS', '{}');
    spD.setProperty('DEMO_TG_SENT', '0');
    spD.setProperty('DEMO_TG_FAILED', '0');
  }
  const res = UrlFetchApp.fetch('https://api.github.com/repos/' + p.GITHUB_REPO + '/dispatches', {
    method: 'post', contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + p.GITHUB_TOKEN, Accept: 'application/vnd.github+json' },
    payload: JSON.stringify({ event_type: eventType, client_payload: payload }),
    muteHttpExceptions: true
  });
  if (res.getResponseCode() >= 300) throw new Error('GitHub dispatch failed: ' + res.getResponseCode()); // code only: response body never reaches Telegram unscrubbed
}

/* Cards callback: {callback_secret, kind:'cards', style, chat_id, count, done, files:[{name,caption,b64}]} */
function handleCardsCallback_(body, p) {
  const f = IMAGE_FOLDERS[body.style];
  if (!f) return ok_();
  const folder = DriveApp.getFolderById(f.id);
  const sheet = SpreadsheetApp.openById(SHEET_ID).getSheetByName('BibleManna');
  const existing = captionSet_(sheet);
  const doneNames = doneNameSet_();
  const rows = [];
  const copies = [];
  const errors = [];
  let added = 0, skipped = 0, failed = 0;
  // One bad file must never take the whole batch down: each card is saved inside
  // its own try, and anything that fails is counted and reported, not swallowed.
  for (const file of body.files) {
    try {
      if (existing.has(file.caption) || doneNames.has(file.name)) { skipped++; continue; }
      const blob = Utilities.newBlob(Utilities.base64Decode(file.b64), 'image/jpeg', file.name);
      const created = folder.createFile(blob);
      try { created.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); }
      catch (shareErr) { errors.push('share ' + file.name + ': ' + String(shareErr).slice(0, 90)); }
      rows.push([
        'https://lh3.googleusercontent.com/d/' + created.getId() + '=w1000-h1000',
        file.caption,
        false, '', false, '', false, '',
        Utilities.formatDate(new Date(), 'Asia/Kolkata', 'dd-MMM-yyyy | HH:mm:ss'),
        f.label, false, '', false
      ]);
      copies.push(blob);
      existing.add(file.caption);
      added++;
    } catch (e) {
      failed++;
      errors.push(file.name + ': ' + String(e).slice(0, 120));
    }
  }
  let sheetWritten = false;
  if (rows.length) {
    try {
      sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);
      sheetWritten = true;
    } catch (e) {
      failed += rows.length;
      added -= rows.length;
      errors.push('sheet write: ' + String(e).slice(0, 140));
    }
  }
  // His rule: every finished card also comes back to Telegram as a byte-exact
  // document (FULL HD, no recompression). LIVE used to skip this; it now matches
  // the demo path. A failed copy is stated, never hidden behind a green message.
  let tgSent = 0, tgFailed = 0;
  for (const b of copies) { try { if (tgDocument_(p, body.chat_id, b)) tgSent++; else tgFailed++; } catch (e) { tgFailed++; } }
  try {
    PropertiesService.getScriptProperties().setProperty('LAST_CARDS_CALLBACK',
      new Date().toISOString() + ' added=' + added + ' skipped=' + skipped + ' failed=' + failed +
      ' sheet=' + (sheetWritten ? 'yes' : 'no') + ' tg=' + tgSent + '/' + tgFailed +
      (errors.length ? ' errors=' + errors.join(' | ').slice(0, 300) : ''));
  } catch (e) {}
  if (body.done) {
    tg_(p, 'sendMessage', { chat_id: body.chat_id,
      text: 'Cards done: ' + added + ' added to queue' + (skipped ? ' (' + skipped + ' duplicates skipped)' : '') + '. Folder: ' + f.label + '. The 12:18/6:18 poster picks them up automatically.' +
        (tgSent ? ' ' + tgSent + ' copy(ies) sent here.' : '') + (tgFailed ? ' ' + tgFailed + ' Telegram copy(ies) failed.' : '') +
        (failed ? ' ' + failed + ' file(s) could not be saved: ' + errors[0] : '') });
  }
  return ok_();
}

/* Videos callback: {callback_secret, kind:'videos', style, chat_id, count, done, files:[{name,fmt:'post'|'story',b64}]} */
function handleVideosCallback_(body, p) {
  try {
    const spA = PropertiesService.getScriptProperties();
    const act = JSON.parse(spA.getProperty('RENDER_ACTIVE') || 'null');
    if (!act || !body.batch_id || act.batch_id === body.batch_id || body.done) spA.deleteProperty('RENDER_ACTIVE');
  } catch (e) {}
  const sheet = SpreadsheetApp.openById(SHEET_ID);
  const doneNames = doneNameSet_();
  let added = 0, skipped = 0;
  const rowsByTab = {};
  const errors = [];
  let failed = 0;
  for (const file of body.files) {
    const key = (file.style || (body.style === 'white' ? 'white' : 'black')) + '-' + file.fmt;
    const f = VIDEO_FOLDERS[key];
    if (!f) { skipped++; continue; }
    if (doneNames.has(file.name)) { skipped++; continue; }
    try {
      const created = DriveApp.getFolderById(f.id)
        .createFile(Utilities.newBlob(Utilities.base64Decode(file.b64), 'video/mp4', file.name));
      // The share call is refused on this account ("Access denied: DriveApp") even
      // though the folder already makes the file readable. It must never take the
      // batch down: the file and its sheet row are what matter.
      try { created.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); }
      catch (shareErr) { errors.push('share ' + file.name + ': ' + String(shareErr).slice(0, 90)); }
      // The name cell must carry the card's own words, never a raw file-style
      // name: a placeholder (BibleManna-01) or a garbled read is written empty
      // instead of being passed on to his sheet.
      const cleanName = file.name.replace(/\.mp4$/i, '');
      const nameCell = (/^BibleManna-\d+$/i.test(cleanName.trim()) || /\bon \d D \w+\)/.test(cleanName)) ? '' : cleanName;
      (rowsByTab[f.tab] = rowsByTab[f.tab] || []).push([
      'https://drive.google.com/uc?export=download&id=' + created.getId() + '&confirm=t',
      nameCell,
      Utilities.formatDate(new Date(), 'Asia/Kolkata', 'dd-MMM-yyyy | HH:mm:ss'),
      f.label,
        false, '', false, '', false, '', false, ''
      ]);
      added++;
    } catch (e) {
      failed++;
      errors.push(file.name + ': ' + String(e).slice(0, 120));
    }
  }
  let sheetWritten = 0;
  for (const tab of Object.keys(rowsByTab)) {
    const s = sheet.getSheetByName(tab);
    const rows = rowsByTab[tab];
    try { s.getRange(s.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows); sheetWritten += rows.length; }
    catch (e) { failed += rows.length; added -= rows.length; errors.push('sheet ' + tab + ': ' + String(e).slice(0, 120)); }
  }
  try {
    PropertiesService.getScriptProperties().setProperty('LAST_VIDEO_CALLBACK',
      new Date().toISOString() + ' added=' + added + ' skipped=' + skipped + ' failed=' + failed +
      ' rows=' + sheetWritten + (errors.length ? ' errors=' + errors.join(' | ').slice(0, 300) : ''));
  } catch (e) {}
  if (body.done && Array.isArray(body.mismatch) && body.mismatch.length) {
    // The command set the kind, the card's background disagreed and the card won:
    // append which ones switched to the one intake message, no second message.
    const spW = PropertiesService.getScriptProperties();
    let edited = false;
    try {
      const saved = JSON.parse(spW.getProperty('VIDEO_MSG_' + body.batch_id) || 'null');
      if (saved && saved.id) {
        const res = UrlFetchApp.fetch('https://api.telegram.org/bot' + p.BOT_TOKEN + '/editMessageText', {
          method: 'post', contentType: 'application/json', muteHttpExceptions: true,
          payload: JSON.stringify({ chat_id: body.chat_id, message_id: saved.id,
            text: saved.text + '\n\u21b3 ' + body.mismatch.join('\n\u21b3 ') })
        });
        edited = res.getResponseCode() < 300;
      }
    } catch (e) {}
    if (!edited) tg_(p, 'sendMessage', { chat_id: body.chat_id, text: '\u21b3 ' + body.mismatch.join('\n\u21b3 ') });
    try { spW.deleteProperty('VIDEO_MSG_' + body.batch_id); } catch (e) {}
  }
  if (body.done) {
    try { PropertiesService.getScriptProperties().deleteProperty('VIDEO_MSG_' + body.batch_id); } catch (e) {}
    tg_(p, 'sendMessage', { chat_id: body.chat_id,
      text: 'Videos done: ' + added + ' added to queue' + (skipped ? ' (' + skipped + ' duplicates skipped)' : '') + '.' +
        (failed ? ' ' + failed + ' could not be saved: ' + errors[0] : '') });
  }
  return ok_();
}

function captionSet_(sheet) {
  const vals = sheet.getDataRange().getValues();
  const s = new Set();
  for (let i = 1; i < vals.length; i++) if (vals[i][1]) s.add(String(vals[i][1]));
  return s;
}

function doneNameSet_() {
  const s = new Set();
  const it = DriveApp.getFolderById(DONE_FOLDER).getFiles();
  while (it.hasNext()) s.add(it.next().getName());
  return s;
}

/* Keeps the last 20 Telegram messages this script sent or edited, so what the
 * owner actually saw in the chat can be checked without reading his chat. */
function tgLog_(method, payload, result) {
  try {
    const sp = PropertiesService.getScriptProperties();
    const log = JSON.parse(sp.getProperty('TG_LOG') || '[]');
    log.push({ t: new Date().toISOString(), m: method, chat: String(payload.chat_id || ''),
      id: (result && result.message_id) || payload.message_id || null,
      text: String(payload.text || '').slice(0, 220) });
    while (log.length > 20) log.shift();
    sp.setProperty('TG_LOG', JSON.stringify(log));
  } catch (e) {}
}

function tgSend_(p, method, payload) {
  // Same guards as tg_, but returns the Telegram result so a message id can be kept.
  const m = String(p.MODE);
  if (m !== 'LIVE' && m !== 'DEMO') return null;
  if (m === 'DEMO' && String(payload.chat_id) !== String(p.OWNER_CHAT_ID)) return null;
  try {
    const res = UrlFetchApp.fetch('https://api.telegram.org/bot' + p.BOT_TOKEN + '/' + method, {
      method: 'post', contentType: 'application/json', payload: JSON.stringify(payload), muteHttpExceptions: true
    });
    const j = JSON.parse(res.getContentText());
    tgLog_(method, payload, j && j.ok ? j.result : null);
    return j && j.ok ? j.result : null;
  } catch (e) { return null; }
}

function tg_(p, method, payload) {
  const m = String(p.MODE);
  if (m === 'OFF') return; // hard OFF guard: no Telegram side effects
  if (m === 'DEMO' && String(payload.chat_id) !== String(p.OWNER_CHAT_ID)) return; // DEMO: owner-only
  if (m !== 'LIVE' && m !== 'DEMO') return;
  const res = UrlFetchApp.fetch('https://api.telegram.org/bot' + p.BOT_TOKEN + '/' + method, {
    method: 'post', contentType: 'application/json', payload: JSON.stringify(payload), muteHttpExceptions: true
  });
  try { const j = JSON.parse(res.getContentText()); tgLog_(method, payload, j && j.ok ? j.result : null); } catch (e) {}
}

/* Sends one rendered file to a chat as a Telegram DOCUMENT: byte-exact delivery
 * with no server-side recompression (sendPhoto/sendVideo can recompress). Same
 * MODE guards as tg_. Returns true on a 2xx response. */
function tgDocument_(p, chatId, blob) {
  const m = String(p.MODE);
  if (m === 'OFF') return false;
  if (m === 'DEMO' && String(chatId) !== String(p.OWNER_CHAT_ID)) return false;
  if (m !== 'LIVE' && m !== 'DEMO') return false;
  const boundary = 'bm-boundary-6019';
  const bytes = blob.getBytes ? blob.getBytes() : blob.bytes;
  const name = blob.getName ? blob.getName() : blob.name;
  const ctype = (blob.getContentType ? blob.getContentType() : blob.mime) || 'application/octet-stream';
  const head = Utilities.newBlob('--' + boundary + '\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n' + chatId +
    '\r\n--' + boundary + '\r\nContent-Disposition: form-data; name="document"; filename="' + name + '"\r\nContent-Type: ' + ctype + '\r\n\r\n').getBytes();
  const tail = Utilities.newBlob('\r\n--' + boundary + '--\r\n').getBytes();
  const res = UrlFetchApp.fetch('https://api.telegram.org/bot' + p.BOT_TOKEN + '/sendDocument', {
    method: 'post', contentType: 'multipart/form-data; boundary=' + boundary,
    payload: head.concat(bytes, tail), muteHttpExceptions: true });
  const code = res.getResponseCode();
  if (code < 200 || code >= 300) return false;
  // Count as sent only on Telegram's own confirmed response (ok:true + message).
  try { const r = JSON.parse(res.getContentText()); return !!(r && r.ok && r.result && r.result.message_id); }
  catch (e) { return false; }
}

/* DEMO summary wording: accurate count, type and destination per output.
 * Success (green tick) only when files were actually saved; duplicates and
 * Telegram-copy failures are stated, never hidden behind a green message. */
function demoSummary_(body, res, tgSent, tgFailed) {
  const isVideos = body.kind === 'videos';
  if (!res || !res.total) {
    const sk = res && res.skipped ? ' (' + res.skipped + ' duplicate(s) skipped)' : '';
    return 'No new files saved' + sk + '.';
  }
  const style = String(body.style || '').toLowerCase() === 'white' ? 'quote' : 'verse';
  const folders = { 'black-images': 'Verse Images', 'white-images': 'Quotes Images',
    'black-post': 'Verse Post Video 1080-1350', 'black-story': 'Verse Story Video 1080-1920',
    'white-post': 'Quotes Post Video 1080-1350', 'white-story': 'Quotes Story Video 1080-1920',
    'demo': 'demo Output folder' };
  const order = isVideos ? ['black-post', 'black-story', 'white-post', 'white-story', 'demo'] : ['black-images', 'white-images', 'demo'];
  let text;
  if (isVideos) {
    const parts = [];
    for (const lab of order) {
      const n = res.labels[lab] || 0;
      if (!n) continue;
      const fmt = lab === 'demo' ? (n === 1 ? 'file' : 'files') : (lab.slice(-4) === 'post' ? 'Post' : 'Story');
      parts.push(n + ' ' + fmt + ' to ' + folders[lab]);
    }
    text = '\u2705 ' + res.total + ' ' + style + ' video' + (res.total === 1 ? '' : 's') + ' saved: ' + parts.join(', ') + '.';
  } else {
    const parts = [];
    for (const lab of order) {
      const n = res.labels[lab] || 0;
      if (!n) continue;
      parts.push(n + ' ' + style + ' image' + (n === 1 ? '' : 's') + ' saved to ' + folders[lab]);
    }
    text = '\u2705 ' + parts.join('; ') + '.';
  }
  if (res.skipped) text += ' (' + res.skipped + ' duplicate(s) skipped)';
  if (!isVideos) {
    if (tgFailed) text += tgSent ? (' Copies sent here, ' + tgFailed + ' failed.') : ' Telegram copies failed.';
    else if (tgSent) text += ' Copies sent here.';
  }
  return text;
}

/* Editor-run, one-time setup: registers the NEW bot's webhook at this project's
 * deployed /exec URL, gated by the webhook secret query param the router requires.
 * Pending updates are NOT dropped (default), so anything the owner already sent the
 * new bot is delivered once the webhook attaches. Never logs the token; outcome is
 * verified through setupBot's BOT_WEBHOOK_STATE readout. */
function registerWebhook() {
  const p = CFG();
  const execUrl = 'https://script.google.com/macros/s/AKfycbyx7-E-AXpZXrRXA1QW3gK-ThqwpbcnbPCz6LslyAvbkfZA6LbX_EMlCbWgFqz9vdO30Q/exec';
  const res = UrlFetchApp.fetch('https://api.telegram.org/bot' + p.BOT_TOKEN + '/setWebhook', {
    method: 'post', contentType: 'application/json',
    payload: JSON.stringify({ url: execUrl + '?secret=' + p.WEBHOOK_SECRET, allowed_updates: ['message'] }),
    muteHttpExceptions: true
  });
  PropertiesService.getScriptProperties().setProperty('BOT_REGISTER_AT',
    new Date().toISOString() + ' http=' + res.getResponseCode());
}

/* HtmlService on purpose: ContentService text replies surface to Telegram as a
 * 302 ("Wrong response from webhook: 302 Moved Temporarily") and cause endless
 * retries. An HTML 200 reply is what Telegram accepts cleanly. */
/* Manual editor-run verification helper. Reads bot identity and current webhook
 * WITHOUT changing anything; results land in non-secret Script Property readouts.
 * Never logs or stores the token, and strips any query string from a found
 * webhook URL in case a previous owner embedded a secret in it. */
function setupBot() {
  const p = CFG();
  if (!p.BOT_TOKEN) throw new Error('BOT_TOKEN script property missing');
  const get = (m) => JSON.parse(UrlFetchApp.fetch('https://api.telegram.org/bot' + p.BOT_TOKEN + '/' + m, { muteHttpExceptions: true }).getContentText());
  const me = get('getMe');
  const wh = get('getWebhookInfo');
  const sp = PropertiesService.getScriptProperties();
  sp.setProperty('BOT_CHECKED_AT', new Date().toISOString());
  sp.setProperty('BOT_IDENTITY', me.ok ? ('@' + me.result.username + ' id=' + me.result.id) : ('ERROR ' + (me.description || 'unknown')));
  let state = 'ERROR ' + ((wh && wh.description) || 'unknown');
  if (wh.ok) {
    state = wh.result.url ? ('SET ' + String(wh.result.url).split('?')[0]) : 'none';
    state += ' pending=' + (wh.result.pending_update_count || 0);
  }
  sp.setProperty('BOT_WEBHOOK_STATE', state);
}

/* DEMO-ONLY: save rendered callback files. Videos route to the owner's Videos
 * subfolders by style x format (VIDEO_FOLDER_* properties), cards to his Images
 * subfolders by style (IMAGE_FOLDER_* properties); black=Verse, white=Quotes.
 * Anything without a mapping falls back to the demo Output folder. Runs only in
 * the OFF callback branch and only when DEMO_OUTPUT_FOLDER_ID is set. Never
 * touches the sheet, sharing, or Telegram. */
function demoSave_(body, p, spOff) {
  const VIDEO_PROP = {
    'black-post': 'VIDEO_FOLDER_VERSE_POST', 'black-story': 'VIDEO_FOLDER_VERSE_STORY',
    'white-post': 'VIDEO_FOLDER_QUOTES_POST', 'white-story': 'VIDEO_FOLDER_QUOTES_STORY'
  };
  const IMAGE_PROP = { black: 'IMAGE_FOLDER_VERSE', white: 'IMAGE_FOLDER_QUOTES' };
  const folders = {}, taken = {};
  function destFor_(f) {
    let id = p.DEMO_OUTPUT_FOLDER_ID, label = 'demo';
    const style = String(body.style || '').toLowerCase();
    if (body.kind === 'videos' && f.fmt) {
      const key = style + '-' + f.fmt;
      if (VIDEO_PROP[key] && p[VIDEO_PROP[key]]) { id = p[VIDEO_PROP[key]]; label = key; }
    } else if (IMAGE_PROP[style] && p[IMAGE_PROP[style]]) {
      id = p[IMAGE_PROP[style]]; label = style + '-images';
    }
    if (!folders[id]) {
      folders[id] = DriveApp.getFolderById(id);
      const s = new Set();
      const it = folders[id].getFiles();
      while (it.hasNext()) s.add(it.next().getName());
      taken[id] = s;
    }
    return { folder: folders[id], names: taken[id], label: label };
  }
  // Per-batch retry marker: a re-posted callback chunk for the same batch must
  // not duplicate files, even when cross-batch name collisions get -2/-3
  // suffixes. Callbacks without a batch_id keep the older name-dedupe only.
  const batchId = String(body.batch_id || '');
  const markerKey = batchId ? 'DEMO_SAVED_' + batchId.replace(/[^A-Za-z0-9_-]/g, '_') : '';
  const prior = new Set(markerKey ? String(spOff.getProperty(markerKey) || '').split('\n').filter(Boolean) : []);
  let saved = 0, skipped = 0;
  const names = [];
  const savedBlobs = []; // cards only: kept for byte-exact Telegram document copies
  for (const f of body.files) {
    const isVideo = body.kind === 'videos' && f.fmt;
    const fileKey = f.name + '|' + (f.fmt || '');
    if (isVideo && markerKey && prior.has(fileKey)) { skipped++; continue; }
    const d = destFor_(f);
    // Video post/story pairs share one filename (BibleManna-01.mp4 in both
    // subdirs); suffix by format. Later batches reuse the same base names, so
    // a collision in the destination takes a -2/-3 suffix instead of dropping.
    let name = isVideo ? f.name.replace(/\.mp4$/i, '') + '-' + f.fmt + '.mp4' : f.name;
    if (d.names.has(name)) {
      if (!isVideo || !markerKey) { skipped++; continue; }
      const stem = name.replace(/\.mp4$/i, '');
      let n = 2;
      do { name = stem + '-' + n++ + '.mp4'; } while (d.names.has(name));
    }
    const mime = isVideo ? 'video/mp4' : 'image/jpeg';
    const blob = Utilities.newBlob(Utilities.base64Decode(f.b64), mime, name);
    d.folder.createFile(blob);
    if (!isVideo) savedBlobs.push(blob);
    d.names.add(name);
    if (markerKey) prior.add(fileKey);
    names.push(d.label + ':' + name);
    saved++;
  }
  if (markerKey) spOff.setProperty(markerKey, Array.from(prior).join('\n'));
  // Cumulative per render batch: dispatch_ resets DEMO_SAVED_TOTAL/LABELS.
  const total = Number(spOff.getProperty('DEMO_SAVED_TOTAL') || 0) + saved;
  spOff.setProperty('DEMO_SAVED_TOTAL', String(total));
  let labels = {};
  try { labels = JSON.parse(spOff.getProperty('DEMO_SAVED_LABELS') || '{}'); } catch (e) { labels = {}; }
  for (const nm of names) { const lab = nm.split(':')[0]; labels[lab] = (labels[lab] || 0) + 1; }
  spOff.setProperty('DEMO_SAVED_LABELS', JSON.stringify(labels));
  spOff.setProperty('OFF_LAST_DEMO', new Date().toISOString() + ' saved=' + saved + ' skipped_dupes=' + skipped + ' total=' + total + ' kind=' + (body.kind || 'cards') + ' names=' + names.join(',').slice(0, 250));
  return { saved: saved, skipped: skipped, total: total, labels: labels, blobs: savedBlobs };
}

/* Manual editor-run demo setup: creates the separate demo folders at Drive
 * root and stores their IDs in Script Properties. Nothing else is changed. */
function setupDemo() {
  const sp = PropertiesService.getScriptProperties();
  if (!sp.getProperty('DEMO_OUTPUT_FOLDER_ID')) {
    sp.setProperty('DEMO_OUTPUT_FOLDER_ID', DriveApp.createFolder('BibleManna Auto - Output').getId());
  }
  if (!sp.getProperty('DEMO_VIDEO_INPUT_FOLDER_ID')) {
    sp.setProperty('DEMO_VIDEO_INPUT_FOLDER_ID', DriveApp.createFolder('BibleManna Auto - Video Input').getId());
  }
  sp.setProperty('DEMO_SETUP_AT', new Date().toISOString());
}

/* DEMO recovery after a failed close: a dispatch failure used to leave the buffered
   list cleared with no render. Run manually from the editor only. Reads the canonical
   recovered list from script property DEMO_RECOVER_LIST (set temporarily), dispatches
   exactly like a real raw_close, then deletes the property. dispatch_ still enforces
   the MODE guards (OFF: nothing; DEMO: render-cards to the owner only). */
function demoRecover() {
  const sp = PropertiesService.getScriptProperties();
  const raw = sp.getProperty('DEMO_RECOVER_LIST');
  if (!raw) throw new Error('DEMO_RECOVER_LIST not set');
  // The script properties UI uses single-line inputs that drop real newlines,
  // so the value is set with literal \n sequences, converted back here.
  const text = raw.replace(/\\n/g, '\n');
  const p = CFG();
  const parsed = parseRawList_(text);
  if (!parsed) throw new Error('DEMO_RECOVER_LIST did not parse as a complete list');
  dispatch_(p, 'render-cards', { style: parsed.style, list_text: cardsToListText_(parsed.cards), chat_id: Number(p.OWNER_CHAT_ID) });
  sp.deleteProperty('DEMO_RECOVER_LIST'); // only after a successful dispatch
  tg_(p, 'sendMessage', { chat_id: Number(p.OWNER_CHAT_ID), text: 'Recovered list: rendering ' + parsed.cards.length + ' ' + parsed.style + ' cards on GitHub. Summary follows here.' });
  markIntake_('accepted cmd=demo_recover style=' + parsed.style + ' count=' + parsed.cards.length + ' effects=sent');
  return parsed.cards.length;
}

/* One-property, secret-free intake readout: lets OFF probes prove the gate
 * distinguished accepted from rejected without any Telegram/GitHub effect. */
function markIntake_(s) {
  PropertiesService.getScriptProperties().setProperty('OFF_LAST_INTAKE', new Date().toISOString() + ' ' + s);
}

function ok_() {
  return HtmlService.createHtmlOutput('ok');
}

/* Manual editor-run OFF intake self-test. Calls doPost IN-PROCESS with synthetic
 * Telegram update events (UrlFetchApp from GAS to script.google.com gets a 401
 * interstitial, so HTTP self-probing is impossible from here; the /exec transport
 * itself is already proven by the GitHub-Actions callbacks). Secrets are read from
 * Script Properties and never logged. The hard OFF guard makes even an ACCEPTED
 * owner command side-effect-free: no Telegram reply, no GitHub dispatch - only the
 * secret-free OFF_LAST_INTAKE readout changes, which is what each case asserts.
 * Cleans LAST_UPDATE_ID and VIDEO_BATCH afterwards so a future live webhook is
 * unaffected. */
function offSelfTest() {
  const p = CFG();
  const sp = PropertiesService.getScriptProperties();
  const readout = () => (sp.getProperty('OFF_LAST_INTAKE') || '(unset)').replace(/^\S+ /, '');
  const owner = Number(p.OWNER_CHAT_ID);
  const ev = (id, fromId, text, secret) => ({
    postData: { contents: JSON.stringify({ update_id: id, message: { from: { id: fromId }, chat: { id: fromId }, text: text } }) },
    parameter: secret === null ? {} : { secret: secret }
  });
  const out = {};
  try {
    sp.deleteProperty('OFF_LAST_INTAKE');
    doPost(ev(910001, owner, '/verse_cards x', 'WRONG-SECRET'));
    out.t1_wrong_secret = readout();
    doPost(ev(910002, owner, '/verse_cards x', null));
    out.t2_no_secret = readout();
    doPost(ev(910003, 111, '/verse_cards x', p.WEBHOOK_SECRET));
    out.t3_non_owner = readout();
    doPost(ev(910004, owner, 'hello, no command', p.WEBHOOK_SECRET));
    out.t4_owner_noncommand = readout();
    doPost(ev(910005, owner, '/verse_cards body line\nref line', p.WEBHOOK_SECRET));
    out.t5_owner_command = readout();
    doPost(ev(910005, owner, '/verse_cards body line\nref line', p.WEBHOOK_SECRET));
    out.t6_redelivery = readout();
    out.mode = String(p.MODE);
    out.expect = 't1/t2 rejected=secret | t3 rejected=non_owner | t4 accepted cmd=none | t5 accepted cmd=cards suppressed_OFF | t6 rejected=redelivery';
  } finally {
    sp.deleteProperty('LAST_UPDATE_ID');
    sp.deleteProperty('VIDEO_BATCH');
  }
  sp.setProperty('OFF_SELFTEST', new Date().toISOString() + ' ' + JSON.stringify(out));
}
