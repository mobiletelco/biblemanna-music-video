#!/usr/bin/env python3
"""Writes the part's cards to list.txt for render_text_cards.js.

The dispatch payload (JOB_JSON) is the router's client_payload as-is:
{"chat_id","style","cards":[{"body","ref"}],"audios":[file_id],"batch_id","chunk","chunks"}.
A missing payload fails loudly here, because the first live run (29 Dec 2026,
15:07) died in this step when the workflow looked for a nested payload that the
router never sent - and nothing was said to the owner.
"""
import json
import os
import sys


def main():
    raw = (os.environ.get('JOB_JSON') or '').strip()
    if not raw:
        sys.exit('no job payload: JOB_JSON is empty')
    try:
        job = json.loads(raw)
    except ValueError as e:
        sys.exit('job payload is not valid JSON: ' + str(e))
    cards = job.get('cards') or []
    if not cards:
        sys.exit('job payload has no cards')
    for c in cards:
        if not (c.get('body') or '').strip():
            sys.exit('a card has no text')
    text = '\n\n'.join((c.get('body') or '').strip() + '\n' + (c.get('ref') or '').strip() for c in cards)
    with open('list.txt', 'w') as f:
        f.write(text)
    print('cards in this part:', len(cards), '| style:', job.get('style') or 'black',
          '| part:', job.get('chunk') or 1, 'of', job.get('chunks') or 1)


if __name__ == '__main__':
    main()
