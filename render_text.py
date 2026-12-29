#!/usr/bin/env python3
"""BibleManna text -> video renderer (GitHub Actions).

His request (29 Dec 2026): send the verse/quote list as TEXT, not as card
images. The bot asks for the audio, he sends it and /go, and this renders the
cards from the text and each card to a 30 s Post (1080x1350) and Story
(1080x1920) video with his music - exactly the output of the image batch, with
nothing sent to Telegram except the result.

Cards are rendered by render_text_cards.js into out-cards/000.jpeg, 001.jpeg...
in list order, so card N pairs with card N by index: no OCR, no guessing a name
from a file name. Each video is named from the list itself: the card's own
words, then its reference (verse) or -GOD/-JESUS/-LORD/-CHRIST (quote).

JOB_JSON: {"chat_id","style":"black|white","cards":[{"body","ref"}],
           "audios":[telegram file_id],"batch_id","chunk","chunks"}
Outputs: out-videos/<style>-post/<name>.mp4 and out-videos/<style>-story/<name>.mp4
Failure: the reason is written to error.txt for the failure callback, so the
owner is told WHY a render failed instead of only that nothing was saved.
"""
import json, math, os, pathlib, re, subprocess, sys, tempfile, traceback, urllib.parse, urllib.request

TOKEN = os.environ.get('TELEGRAM_BOT_TOKEN', '')
ALLOWED = {c.strip() for c in os.environ.get('ALLOWED_CHAT_IDS', '').split(',') if c.strip()}
VIDEO_DURATION = 30
FPS = 30
MAX_NAME = 180


def api(method, payload):
    req = urllib.request.Request('https://api.telegram.org/bot' + TOKEN + '/' + method,
                                 data=urllib.parse.urlencode(payload).encode())
    try:
        with urllib.request.urlopen(req, timeout=90) as r:
            result = json.load(r)
    except Exception:
        raise RuntimeError('Telegram request failed') from None
    if not result.get('ok'):
        raise RuntimeError('Telegram did not accept the request')
    return result['result']


def download(file_id, dest):
    f = api('getFile', {'file_id': file_id})
    if f.get('file_size', 0) > 20 * 1024 * 1024:
        raise ValueError('the audio is over Telegram\'s 20 MB download limit - send a smaller MP3')
    try:
        with urllib.request.urlopen('https://api.telegram.org/file/bot' + TOKEN + '/' + f['file_path'], timeout=120) as r, open(dest, 'wb') as out:
            total = 0
            while chunk := r.read(1024 * 1024):
                total += len(chunk)
                if total > 20 * 1024 * 1024:
                    raise ValueError('the audio is over Telegram\'s 20 MB download limit')
                out.write(chunk)
    except ValueError:
        raise
    except Exception:
        raise RuntimeError('the audio could not be downloaded from Telegram') from None


def run(args, what):
    r = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=600)
    if r.returncode:
        tail = r.stderr.decode(errors='replace').strip().splitlines()
        raise RuntimeError(what + ' failed' + (': ' + tail[-1][:200] if tail else ''))


def ffprobe_duration(path):
    out = subprocess.check_output(['ffprobe', '-v', 'error', '-show_entries', 'format=duration',
                                   '-of', 'default=nw=1:nk=1', str(path)])
    return float(out)


def clean_text(text):
    """The card's own words, safe as a Drive file name."""
    text = re.sub(r'[\\/\x00-\x1f]', ' ', text or '')
    return ' '.join(text.split()).strip(' -\u2013\u2014|;,.')


def ref_dots(ref):
    """His Drive naming: 'Psalm 18:2' -> 'Psalm 18.2' (existing Verse Post files)."""
    return re.sub(r'\s*:\s*', '.', ' '.join((ref or '').split()))


def stem_for(card, style):
    body = clean_text(card.get('body'))
    tail = card.get('ref') or ''
    if style == 'white':
        attrib = re.sub(r'^[-\u2013\u2014\s]+', '', str(tail)).upper()
        tail = attrib if attrib in ('GOD', 'JESUS', 'LORD', 'CHRIST') else ''
    else:
        tail = ref_dots(tail)
    if not body:
        raise ValueError('a card has no text')
    if not tail:
        return body[:MAX_NAME].rstrip(' -\u2013\u2014|;,.')
    room = MAX_NAME - len(tail) - 3
    if len(body) > room:
        body = body[:max(0, room)]
        if ' ' in body:
            body = body[:body.rfind(' ')]
        body = body.rstrip(' -\u2013\u2014|;,.')
    return f'{body} - {tail}'


def unique_stem(stem, used):
    if stem not in used:
        used[stem] = 1
        return stem
    used[stem] += 1
    return f'{stem} ({used[stem]})'


def render(job, cards_dir, out):
    cards = job.get('cards') or []
    audios = job.get('audios') or []
    style = job.get('style') if job.get('style') in ('black', 'white') else 'black'
    if not cards:
        raise ValueError('the list had no complete cards to render')
    if not 1 <= len(audios) <= 10:
        raise ValueError('send 1 to 10 audio files')
    with tempfile.TemporaryDirectory(prefix='bm-audio-') as tmp:
        audio_paths = []
        for i, fid in enumerate(audios):
            p = pathlib.Path(tmp) / f'audio-{i}.mp3'
            download(fid, p)
            audio_paths.append(p)
        audio_lens = [ffprobe_duration(p) for p in audio_paths]
        sections = [max(1, int(math.ceil(l / VIDEO_DURATION))) for l in audio_lens]
        total_sections = sum(sections)
        bg = '#ffffff' if style == 'white' else '#000000'
        post_dir = out / f'{style}-post'
        story_dir = out / f'{style}-story'
        post_dir.mkdir(parents=True, exist_ok=True)
        story_dir.mkdir(parents=True, exist_ok=True)
        count_file = cards_dir / 'count.txt'
        if count_file.exists():
            try:
                made_n = int(count_file.read_text().strip())
            except Exception:
                made_n = None
            if made_n is not None and made_n < len(cards):
                raise ValueError(f'the card step rendered {made_n} of {len(cards)} cards')
        used = {}
        made = []
        for i, card in enumerate(cards):
            image = cards_dir / (str(i).zfill(3) + '.jpeg')
            if not image.exists():
                raise ValueError(f'card {i + 1} was not rendered by the card step')
            slot = i % total_sections
            ai = 0
            while slot >= sections[ai]:
                slot -= sections[ai]
                ai += 1
            audio = audio_paths[ai]
            offset = slot * VIDEO_DURATION
            stem = unique_stem(stem_for(card, style), used)
            common_in = ['-loop', '1', '-i', str(image)]
            if offset > 0:
                common_in += ['-ss', str(offset)]
            common_in += ['-i', str(audio), '-t', str(VIDEO_DURATION), '-r', str(FPS)]
            common_enc = ['-c:v', 'libx264', '-profile:v', 'baseline', '-preset', 'medium',
                          '-pix_fmt', 'yuv420p', '-b:v', '2000k',
                          '-c:a', 'aac', '-b:a', '128k', '-ar', '44100',
                          '-movflags', '+faststart']
            post = post_dir / f'{stem}.mp4'
            run(['ffmpeg', '-v', 'error', '-y', *common_in, *common_enc, str(post)], f'card {i + 1} Post video')
            story = story_dir / f'{stem}.mp4'
            run(['ffmpeg', '-v', 'error', '-y', *common_in,
                 '-filter_complex', f'scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:{bg}',
                 *common_enc, str(story)], f'card {i + 1} Story video')
            for v in (post, story):
                if v.stat().st_size > 49 * 1024 * 1024:
                    raise ValueError(f'card {i + 1} came out too large to deliver')
            made.append((post, story))
            print(f'card {i + 1}/{len(cards)}: {stem}', flush=True)
        return made


def write_reason(text):
    try:
        pathlib.Path('error.txt').write_text(text[:300])
    except Exception:
        pass


if __name__ == '__main__':
    if not TOKEN:
        raise SystemExit('Set TELEGRAM_BOT_TOKEN in repository Actions secrets before testing')
    job = json.loads(os.environ['JOB_JSON'])
    chat = str(job['chat_id'])
    if not chat.lstrip('-').isdigit():
        raise SystemExit('Only private Telegram chats supported')
    if not ALLOWED or chat not in ALLOWED:
        raise SystemExit('Chat not on the owner allowlist; job refused')
    try:
        out = pathlib.Path(os.environ.get('OUT_DIR', 'out-videos'))
        cards_dir = pathlib.Path(os.environ.get('CARDS_DIR', 'out-cards'))
        made = render(job, cards_dir, out)
        print(f'rendered {len(made)} cards x2 formats (post + story)', flush=True)
    except Exception as e:
        reason = str(e) if isinstance(e, ValueError) else (type(e).__name__ + ': ' + str(e))
        print('RENDER ERROR: ' + reason[:300], flush=True)
        print('RENDER TRACE: ' + ' | '.join(l.strip() for l in traceback.format_exc().splitlines()[-6:])[:900], flush=True)
        write_reason(reason)
        raise SystemExit('Video job failed. Private media and bot details are omitted from logs.') from None
