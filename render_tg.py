#!/usr/bin/env python3
"""BibleManna video renderer - Telegram file-ID variant for GitHub Actions.

Same render semantics as the user's Windows BibleVideoBot script, with his
long-MP3 rule: a 30 s MP3 plays in full on every image; a longer MP3 runs in
consecutive 30 s sections across the images (1st image 0-30, 2nd 30-60, ...),
restarting from the beginning when it runs out. Each audio file is consumed
section by section before the next one is used; the last section may be short
and keeps trailing silence (flagged, never looped).
Inputs arrive as Telegram file IDs in JOB_JSON; the bot token comes only
from the TELEGRAM_BOT_TOKEN env (repository secret), never from the payload.

JOB_JSON: {"chat_id": "123...", "images": ["file_id",...], "audios": ["file_id",...]}
Outputs: post/<name>.mp4 (original size) and story/<name>.mp4 (1080x1920,
corner-detected pad) written to out-videos/. Nothing is sent to Telegram: the
callback puts the files in the Drive folders and writes the sheet rows with
their tick columns, and that is where the batch status lives (his rule,
22 Dec 2026). 1-10 images and 1-10 audios per batch, 20 MB Telegram download
cap per input (bot API limit).
"""
import json, math, os, pathlib, re, shutil, subprocess, sys, tempfile, urllib.request, urllib.parse

TOKEN = os.environ.get('TELEGRAM_BOT_TOKEN', '')
# Owner-only allowlist: comma-separated Telegram chat IDs, set as a repository
# variable (ALLOWED_CHAT_IDS). A job for any other chat is refused before any
# download or render, so a misfired dispatch can never spend Actions minutes
# or message a stranger. Never logged beyond the refusal count.
ALLOWED = {c.strip() for c in os.environ.get('ALLOWED_CHAT_IDS', '').split(',') if c.strip()}
VIDEO_DURATION = 30
FPS = 30
_TESS = None  # tesseract presence, checked once per run

def api(method, payload):
    req = urllib.request.Request('https://api.telegram.org/bot' + TOKEN + '/' + method,
        data=urllib.parse.urlencode(payload).encode())
    try:
        with urllib.request.urlopen(req, timeout=90) as r:
            result = json.load(r)
    except Exception:
        raise RuntimeError('Telegram request failed') from None
    if not result.get('ok'):
        raise RuntimeError('Telegram did not accept request')
    return result['result']

def download(file_id, dest):
    f = api('getFile', {'file_id': file_id})
    if f.get('file_size', 0) > 20 * 1024 * 1024:
        raise ValueError('Telegram download limit is 20 MB per input')
    try:
        with urllib.request.urlopen('https://api.telegram.org/file/bot' + TOKEN + '/' + f['file_path'], timeout=90) as r, open(dest, 'wb') as out:
            total = 0
            while chunk := r.read(1024 * 1024):
                total += len(chunk)
                if total > 20 * 1024 * 1024:
                    raise ValueError('Input too large')
                out.write(chunk)
    except ValueError:
        raise
    except Exception:
        raise RuntimeError('Input download failed') from None

def run(args):
    r = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=300)
    if r.returncode:
        raise RuntimeError('ffmpeg failed: ' + r.stderr.decode()[-400:])

def ffprobe_duration(path):
    out = subprocess.check_output(['ffprobe', '-v', 'error', '-show_entries',
        'format=duration', '-of', 'default=nw=1:nk=1', str(path)])
    return float(out)

def detect_bg_color(image_path):
    from PIL import Image
    img = Image.open(image_path).convert('RGB')
    width, height = img.size
    pixels = [img.getpixel((10, 10)), img.getpixel((width - 10, 10)),
              img.getpixel((10, height - 10)), img.getpixel((width - 10, height - 10))]
    avg = sum(sum(p) / 3 for p in pixels) / len(pixels)
    return 'white' if avg > 180 else 'black'

BOOKS = (r'(?:[1-3]\s*(?:John|Samuel|Kings|Corinthians|Thessalonians|Timothy|Peter|Chronicles)'
         r'|Genesis|Exodus|Leviticus|Numbers|Deuteronomy|Joshua|Judges|Ruth|Ezra|Nehemiah|Esther|Job'
         r'|Psalms?|Proverbs|Ecclesiastes|Song of Solomon|Song of Songs|Isaiah|Jeremiah|Lamentations'
         r'|Ezekiel|Daniel|Hosea|Joel|Amos|Obadiah|Jonah|Micah|Nahum|Habakkuk|Zephaniah|Haggai'
         r'|Zechariah|Malachi|Matthew|Mark|Luke|John|Acts|Romans|Galatians|Ephesians|Philippians'
         r'|Colossians|Titus|Philemon|Hebrews|James|Jude|Revelation'
         r'|Gen|Ex|Lev|Num|Deut|Josh|Judg|Neh|Est|Psa?|Prov|Eccl|Isa|Jer|Lam|Ezek|Dan|Hos|Obad'
         r'|Mic|Nah|Hab|Zeph|Hag|Zech|Mal|Matt|Mk|Lk|Jn|Rom|Gal|Eph|Phil|Col|Tit|Philem|Heb|Jas|Rev)')
REF_RE = re.compile('(' + BOOKS + r')\.?\s*(\d{1,3})\s*[:.\-\u2013]\s*(\d{1,3})(?:\s*[-\u2013]\s*(\d{1,3}))?', re.I)

MAX_NAME = 180
ATTRIBUTIONS = ('GOD', 'JESUS', 'LORD', 'CHRIST')

def _ref_from_match(m):
    book = ' '.join(m.group(1).split())
    ref = f'{book} {m.group(2)}.{m.group(3)}'
    if m.group(4):
        ref += f'-{m.group(4)}'
    return ref

def _brand(line):
    return bool(re.fullmatch(r'(?i)bible\s*manna', line))

def _fix_iam(text):
    # OCR reads a capital I as l or |: "lam working" is "I am working".
    return re.sub(r'^[lI|1]\s*am\b', 'I am', re.sub(r'^1am\b', 'I am', text.strip()))

def normalise_attribution(line):
    letters = re.sub(r'[^A-Z]', '', (line or '').upper())
    if not letters:
        return None
    import difflib
    if not (2 <= len(letters) <= 9):
        return None
    best = max(ATTRIBUTIONS, key=lambda a: difflib.SequenceMatcher(None, letters, a).ratio())
    return best if difflib.SequenceMatcher(None, letters, best).ratio() >= 0.7 else None

def ensure_tesseract():
    """Tesseract reads the card text. Install it once if the runner does not
    carry it (the repo token cannot edit the workflow file)."""
    global _TESS
    if _TESS is not None:
        return _TESS
    if shutil.which('tesseract'):
        _TESS = True
        return True
    try:
        subprocess.run(['sudo', 'apt-get', 'update', '-qq'], timeout=300,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        subprocess.run(['sudo', 'apt-get', 'install', '-y', '-qq', 'tesseract-ocr'], timeout=600,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception:
        pass
    _TESS = shutil.which('tesseract') is not None
    print('tesseract install attempted, present=' + str(_TESS), flush=True)
    return _TESS

def _ocr_text(png, psm, whitelist=None):
    cmd = ['tesseract', png, 'stdout', '--psm', str(psm), '-l', 'eng']
    if whitelist:
        cmd += ['-c', 'tessedit_char_whitelist=' + whitelist]
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=240).stdout
    except Exception:
        return ''

def _parse_lines(out):
    lines = [' '.join(l.split()) for l in out.splitlines()]
    return [l for l in lines if l]

def _png(src, png, vf):
    try:
        subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', str(src), '-vf', vf, png],
                       check=True, timeout=180, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return True
    except Exception:
        return False

def _card_from_lines(lines):
    ref_idx, ref = None, None
    for i, line in enumerate(lines):
        m = REF_RE.fullmatch(line.strip(' .,'))
        if m:
            ref_idx, ref = i, _ref_from_match(m)
    if ref_idx is not None:
        body = [l for l in lines[:ref_idx] if not _brand(l)]
        return {'kind': 'verse', 'text': ' '.join(body).strip(), 'ref': ref, 'attrib': None}
    for i in range(len(lines) - 1, -1, -1):
        attrib = normalise_attribution(lines[i])
        if attrib:
            body = [l for l in lines[:i] if not _brand(l)]
            return {'kind': 'quote', 'text': _fix_iam(' '.join(body)), 'ref': None, 'attrib': attrib}
    joined = ' '.join(lines)
    m = re.search(r'[-\u2013\u2014]\s*([A-Za-z|1!]{2,12})\s*[.,;:!?]?\s*$', joined)
    if m:
        attrib = normalise_attribution(m.group(1))
        if attrib:
            return {'kind': 'quote', 'text': _fix_iam(joined[:m.start()].strip()), 'ref': None, 'attrib': attrib}
    return None

def _strip_attrib(txt):
    m = re.search(r'[-\u2013\u2014]\s*([A-Za-z|1!]{2,12})\s*[.,;:!?]?\s*$', txt or '')
    if m and normalise_attribution(m.group(1)):
        return txt[:m.start()].strip()
    return (txt or '').strip()

def _best_text(candidates):
    """The cleanest read of the card's words: letters count in favour, stray
    symbols from a bad pass count against, and a dangling fragment after the
    last full stop is dropped."""
    best, best_score = None, None
    for t in candidates:
        t = _strip_attrib(' '.join((t or '').split()))
        if not t:
            continue
        letters = sum(c.isalpha() for c in t)
        junk = sum(1 for c in t if not (c.isalnum() or c in " .,;:!?'\u2019-\u2013\u2014"))
        # A read with a shouted or digit-glued word is a bad pass even when it is
        # longer ("WOITY" beats "worry" on length alone), and a read that ends on a
        # full stop is a complete sentence.
        score = letters - 4 * junk - (40 if _looks_doubtful(t) else 0) + (5 if t.rstrip().endswith(('.', '!', '?', '"')) else 0)
        if best_score is None or score > best_score:
            best, best_score = t, score
    if not best:
        return None
    # "...faithful efforts. cy H D a RLWALT" - the tail after the last full stop is
    # page noise, not words: drop it when it is mostly one- and two-letter scraps.
    tail = re.search(r'\.\s+(.{1,40})$', best)
    if tail:
        toks = tail.group(1).split()
        if len(toks) >= 2 and sum(1 for t in toks if len(t.strip('.,;:!?')) <= 2) >= 2:
            best = best[:tail.start() + 1]
    m = re.search(r'\.\s+([^.\s]{0,12})$', best)
    if m and not re.search(r'[a-z]{3}', m.group(1)):
        best = best[:m.start() + 1]
    return best.strip()

def _attrib_score(line, word):
    letters = re.sub(r'[^A-Z]', '', (line or '').upper())
    if not letters:
        return 0.0
    import difflib
    L = len(word)
    cands = {letters}
    for size in (L - 1, L, L + 1, L + 2):
        if size <= 0:
            continue
        for i in range(0, max(1, len(letters) - size + 1)):
            cands.add(letters[i:i + size])
    return max(difflib.SequenceMatcher(None, c, word).ratio() for c in cands if c)

def _pick_attribution(lines):
    """Chooses -GOD/-JESUS/-LORD/-CHRIST from every read of the card: the strongest
    single fragment wins, and it must clearly beat the next candidate."""
    pool = [l for l in lines if l and len(l) <= 18] or lines
    best_score, best, runner = 0.0, None, 0.0
    for w in ATTRIBUTIONS:
        vals = sorted((_attrib_score(l, w) for l in pool), reverse=True)
        top = vals[0] if vals else 0.0
        second = max([v for v in vals[1:3]] or [0.0])
        if top > best_score:
            runner = max(runner, best_score)
            best_score, best = top, w
        else:
            runner = max(runner, top)
    if best and best_score >= 0.7 and best_score - runner >= 0.08:
        return best
    return None

def _foot_lines(image_path):
    """Reads of the attribution line. His cards print it light grey on white with
    a shadow at the foot of the card, so the lowest band of ink is isolated first
    and then read through a threshold sweep: that is the difference between
    "GOD"/"IESUS"/"TR CHRIST" and nothing at all."""
    out_lines = []
    try:
        from PIL import Image
        im = Image.open(str(image_path)).convert('L')
        w, h = im.size
        top = int(h * 0.40)
        strip = im.crop((0, top, w, h))
        px = strip.load()
        ink = []
        for y in range(strip.height):
            hits = 0
            for x in range(0, strip.width, 4):
                if px[x, y] < 235:
                    hits += 1
                    if hits > 1:
                        break
            ink.append(hits > 1)
        bands, start = [], None
        for i, d in enumerate(ink):
            if d and start is None:
                start = i
            elif not d and start is not None:
                bands.append((start, i)); start = None
        if start is not None:
            bands.append((start, len(ink)))
        bands = [b for b in bands if b[1] - b[0] > 8]
        if not bands:
            return out_lines
        y0, y1 = bands[-1]
        tight = im.crop((0, top + y0 - 6, w, top + y1 + 6))
        for th in (190, 200, 210, 220):
            b = tight.point(lambda v: 0 if v < th else 255)
            f = f'{str(image_path)}.foot{th}.png'
            b.resize((b.width * 3, b.height * 3), Image.LANCZOS).save(f)
            for psm in (7, 8, 6):
                out_lines += _parse_lines(_ocr_text(f, psm, whitelist='ABCDEFGHIJKLMNOPQRSTUVWXYZ-'))
    except Exception as e:
        print('foot read failed: ' + type(e).__name__, flush=True)
    return out_lines

def ocr_card(image_path):
    """Reads what the card prints: a verse reference, or the quote's words plus its
    -GOD/-JESUS/-LORD/-CHRIST. Every read is kept: a reference settles a verse
    card, the attribution is chosen from all reads (foot included), and the words
    come from the cleanest full read."""
    if not ensure_tesseract():
        return None
    base = str(image_path) + '.ocr'
    variants = [
        ('scale=2160:-1,format=gray', 'gray2160', 6),
        ('scale=2160:-1,format=gray', 'gray2160', 3),
        ('scale=1440:-1,format=gray,eq=contrast=1.6:brightness=0.05', 'contrast1440', 6),
        ('format=gray,negate', 'negate', 6),
    ]
    passes, read_lines = [], []
    for vf, tag, psm in variants:
        png = f'{base}-{tag}-{psm}.png'
        if not _png(image_path, png, vf):
            continue
        lines = _parse_lines(_ocr_text(png, psm))
        print(f'ocr pass {tag}/psm{psm}: {len(lines)} line(s)', flush=True)
        passes.append(lines)
        read_lines.extend(lines)
        card = _card_from_lines(lines)
        if card and card.get('ref'):
            return card                      # a verse card: the reference settles it
    read_lines.extend(_foot_lines(image_path))
    attrib = _pick_attribution(read_lines)
    texts = []
    for lines in passes:
        body = [l for l in lines if not _brand(l)]
        texts.append(' '.join(body))
    text = _best_text(texts)
    if attrib and text:
        return {'kind': 'quote', 'text': _fix_iam(text), 'ref': None, 'attrib': attrib}
    if attrib:
        return {'kind': 'quote', 'text': '', 'ref': None, 'attrib': attrib}
    print('ocr gave nothing for this card', flush=True)
    return None

def name_from_card_name(card_name):
    """Fallback: the reference at the end of the file name Telegram delivered."""
    if not card_name:
        return None, None
    base = str(card_name).rsplit('/', 1)[-1]
    last = None
    for m in REF_RE.finditer(base):
        last = m
    if not last:
        return None, None
    return base[:last.start()], _ref_from_match(last)

_SHORT_WORDS = {'a','an','and','as','at','be','but','by','can','do','for','go','he','her','his','how','i','if','in','is','it','its','let','may','me','my','new','no','not','of','on','one','or','our','out','so','the','to','up','us','was','we','who','why','yes','you','your'}

def _repair_name(base):
    """Telegram truncates long document names and breaks a word across the cut
    ("...new_ho pe_into..."), so the repair joins a short fragment to the next
    word, turns underscores into spaces and drops the trailing ellipsis."""
    base = re.sub(r'\.\w{2,4}$', '', str(base or ''))
    base = base.replace('_', ' ')
    base = re.sub(r'\s*(\.\.\.|\u2026)\s*$', '', base).strip()
    toks = base.split()
    out = []
    i = 0
    while i < len(toks):
        t = toks[i]
        if (len(t) <= 3 and i + 1 < len(toks) and t.isalpha() and len(toks[i + 1]) <= 3
                and toks[i + 1].isalpha() and t.lower() not in _SHORT_WORDS
                and toks[i + 1].lower() not in _SHORT_WORDS):
            out.append(t + toks[i + 1])
            i += 2
            continue
        out.append(t)
        i += 1
    return ' '.join(out).strip()

def quote_from_card_name(card_name):
    """Fallback for quote cards: '<quote text> -GOD' in the file name, with the
    attribution possibly cut off by Telegram's name limit."""
    if not card_name:
        return None, None
    raw = str(card_name).rsplit('/', 1)[-1]
    base = _repair_name(raw)
    m = re.search(r'[-\u2013\u2014]\s*(' + '|'.join(ATTRIBUTIONS) + r')\s*$', base, re.I)
    if m:
        return _fix_iam(base[:m.start()]), m.group(1).upper()
    m = re.search(r'\b(' + '|'.join(ATTRIBUTIONS) + r')\b', base, re.I)
    if m:
        return _fix_iam((base[:m.start()] + base[m.end():])), m.group(1).upper()
    return _fix_iam(base), None

def clean_text(text):
    # Google Drive holds almost anything; only the path separators and control
    # characters have to go, so the verse reads exactly as the card prints it.
    text = re.sub(r'[\\/\x00-\x1f]', ' ', text or '')
    return ' '.join(text.split()).strip(' -\u2013\u2014|;,.')

def _looks_doubtful(text):
    """A garbled read shows up as letters glued to digits ("1am"), a capital in
    the middle of a word ("WOITy") or stray single letters ("Ci O I D")."""
    for tk in (text or '').split():
        core = tk.strip('.,;:!?"\u2019()')
        if not core:
            continue
        if re.match(r'^\d+[A-Za-z]', core):
            return True
        if re.search(r'[a-z][A-Z]', core):
            return True
        if len(core) == 1 and core.isalpha() and core not in ('I', 'a', 'A'):
            return True
        # Punctuation or a digit inside a word is a bad read ("Keleame)diateliate").
        if re.search(r'[^A-Za-z]', core):
            return True
        # A shouted word in a sentence-case card is OCR noise ("WOITY").
        if len(core) >= 3 and core.isalpha() and core.isupper() and not normalise_attribution(core):
            return True
    return False

def derive_stem(image_path, card_name, index, forced):
    """His final rule: "If I forget to give the command, it can always choose the
    colour to build the video."
    - Command given: /biblemanna_video is verses, /biblemann_video_quotes (either
      spelling) is quotes; the command decides, and a card whose background looks
      like the other type is reported in the one intake message. Nothing is moved.
    - No command (style 'auto'): the card's background decides - black is a verse,
      white is a quote.
    The name is the words the card
    carries, then a dash, then its reference (verse) or its
    -GOD/-JESUS/-LORD/-CHRIST (quote). The card is read by OCR; the file name only
    repairs a doubtful read. A forced card that does not match is reported."""
    seen = detect_bg_color(image_path)
    style = forced or seen
    warn = None
    if forced and seen != forced:
        kind = 'white quote card' if seen == 'white' else 'black verse card'
        warn = f'card {index + 1} looks like a {kind}'
    info = ocr_card(image_path) or {}
    print(f'card {index + 1}: bg={seen} forced={forced} tesseract={bool(_TESS)} '
          f'ocr_kind={info.get("kind") or "none"} chars={len((info.get("text") or ""))}', flush=True)
    text, ref, attrib = info.get('text'), info.get('ref'), info.get('attrib')
    if style == 'white':
        # His file names carry the quote itself, so they are the repair source: the
        # name supplies the words whenever it is whole and at least as long as the
        # read, and a doubtful read never survives on its own.
        fname_text, fname_attrib = quote_from_card_name(card_name)
        if fname_attrib and not attrib:
            attrib = fname_attrib
        name_words = (fname_text or '').split()
        ocr_words = (text or '').split()
        if (not (text or '').strip() or _looks_doubtful(text)) and fname_text:
            print(f'card {index + 1}: read doubtful, repaired from the file name', flush=True)
            text = fname_text
        tail = attrib
    else:
        if not ref:
            text, ref = name_from_card_name(card_name)
        tail = ref
    if not tail:
        # His rule: a quote card is never named BibleManna-NN. If no attribution
        # could be read or repaired, name it from whatever the card or the file
        # name says, and only fall back to a placeholder when both are empty.
        words = clean_text(text) if text else clean_text(_repair_name(card_name))
        if words:
            return style, words, warn
        # Nothing readable at all: never fall back to a raw BibleManna-NN name.
        return style, clean_text(_repair_name(card_name)) or '', warn
    text = clean_text(text)
    if not text:
        return style, (tail or clean_text(_repair_name(card_name)) or ''), warn
    room = MAX_NAME - len(tail) - 3
    if len(text) > room:
        text = text[:max(0, room)]
        if ' ' in text:
            text = text[:text.rfind(' ')]
        text = text.rstrip(' -\u2013\u2014|;,.')
    return style, (f'{text} - {tail}' if text else tail), warn

def unique_stem(stem, used):
    if stem not in used:
        used[stem] = 1
        return stem
    used[stem] += 1
    return f'{stem} ({used[stem]})'

def render(job, folder, out):
    images = job['images']; audios = job['audios']
    if not 1 <= len(images) <= 10 or not 1 <= len(audios) <= 10:
        raise ValueError('Use 1-10 images and 1-10 audio files')
    audio_paths = []
    for i, fid in enumerate(audios):
        p = folder / f'audio-{i}.mp3'
        download(fid, p)
        audio_paths.append(p)
    def outdir(style, fmt):
        d = out / f'{style}-{fmt}'
        d.mkdir(parents=True, exist_ok=True)
        return d
    videos = []
    audio_lens = [ffprobe_duration(p) for p in audio_paths]
    sections = [max(1, int(math.ceil(l / VIDEO_DURATION))) for l in audio_lens]
    total_sections = sum(sections)
    used_stems = {}
    warnings = []
    forced = job.get('style') if job.get('style') in ('black', 'white') else None
    for i, item in enumerate(images):
        fid = item.get('file_id') if isinstance(item, dict) else item
        card_name = item.get('name') if isinstance(item, dict) else None
        image = folder / f'image-{i}.input'
        download(fid, image)
        # His rule: consecutive 30 s sections of the MP3 across the images, one
        # audio file consumed before the next, restarting at the beginning when
        # it runs out. A 30 s (or shorter) MP3 has one section, so it plays in
        # full on every image exactly as before.
        slot = i % total_sections
        ai = 0
        while slot >= sections[ai]:
            slot -= sections[ai]
            ai += 1
        audio = audio_paths[ai]
        audio_len = audio_lens[ai]
        offset = slot * VIDEO_DURATION
        remaining = audio_len - offset
        short = remaining < VIDEO_DURATION
        style, stem, warn = derive_stem(image, card_name, i, forced)
        if warn:
            warnings.append(warn)
        stem = unique_stem(stem, used_stems)
        common_in = ['-loop', '1', '-i', str(image)]
        if offset > 0:
            common_in += ['-ss', str(offset)]
        common_in += ['-i', str(audio), '-t', str(VIDEO_DURATION), '-r', str(FPS)]
        common_enc = ['-c:v', 'libx264', '-profile:v', 'baseline', '-preset', 'medium',
                      '-pix_fmt', 'yuv420p', '-b:v', '2000k',
                      '-c:a', 'aac', '-b:a', '128k', '-ar', '44100',
                      '-movflags', '+faststart']
        post = outdir(style, 'post') / f'{stem}.mp4'
        run(['ffmpeg', '-v', 'error', '-y', *common_in, *common_enc, str(post)])
        bg = detect_bg_color(image)
        story = outdir(style, 'story') / f'{stem}.mp4'
        run(['ffmpeg', '-v', 'error', '-y', *common_in,
             '-filter_complex',
             'scale=1080:1920:force_original_aspect_ratio=decrease,'
             f'pad=1080:1920:(ow-iw)/2:(oh-ih)/2:{bg}',
             *common_enc, str(story)])
        for v in (post, story):
            if v.stat().st_size > 49 * 1024 * 1024:
                raise ValueError('Output exceeds Telegram video size limit')
        videos.append((post, story, audio.name if hasattr(audio, 'name') else str(i % len(audio_paths) + 1), short))
    try:
        (out / 'meta.json').write_text(json.dumps({'mismatch': warnings}))
    except Exception:
        pass
    return videos

if __name__ == '__main__':
    if not TOKEN:
        raise SystemExit('Set TELEGRAM_BOT_TOKEN in repository Actions secrets before testing')
    job = json.loads(os.environ['JOB_JSON'])
    chat = str(job['chat_id'])
    if not chat.lstrip('-').isdigit():
        raise SystemExit('Only private Telegram chats supported in this draft')
    if not ALLOWED or chat not in ALLOWED:
        raise SystemExit('Chat not on the owner allowlist; job refused')
    try:
        out = pathlib.Path(os.environ.get('OUT_DIR', 'out-videos'))
        with tempfile.TemporaryDirectory(prefix='bm-') as tmp:
            videos = render(job, pathlib.Path(tmp), out)
            # His rule (22 Dec 2026): nothing is sent to Telegram for videos, not
            # even a status line. The finished files stay in out-videos/ for the
            # callback, which puts them in the Drive folders and writes the sheet
            # rows with the tick columns - that is where the status lives.
            shorts = sum(1 for *_, s in videos if s)
            print(f'rendered {len(videos)} images x2 formats (post + story)'
                  + (f', {shorts} audio track(s) shorter than 30s' if shorts else ''))
    except Exception as e:
        # Diagnostic: the class and our own message, never the token or file ids.
        import traceback
        print('RENDER ERROR: ' + type(e).__name__ + ': ' + str(e)[:300])
        tb = traceback.format_exc().splitlines()
        print('RENDER TRACE: ' + ' | '.join(l.strip() for l in tb[-6:])[:900])
        # The reason goes to the failure callback so the bot can name it in the
        # chat instead of a bare "0 added to queue" (his rule, 29 Dec 2026).
        try:
            reason_dir = pathlib.Path(os.environ.get('OUT_DIR', 'out-videos'))
            reason_dir.mkdir(parents=True, exist_ok=True)
            (reason_dir / 'reason.txt').write_text(type(e).__name__ + ': ' + str(e)[:160])
        except Exception:
            pass
        raise SystemExit('Video job failed. Private media and bot details are omitted from logs.') from None
