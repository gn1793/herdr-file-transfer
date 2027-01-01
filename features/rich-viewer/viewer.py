#!/usr/bin/env python3
"""Read-only terminal transcript. No background server, browser or document."""

import argparse
import base64
import codecs
import functools
import itertools
import os
import re
import select
import signal
import struct
import subprocess
import sys
import termios
import time
import tty
from collections import OrderedDict

from markdown_view import cells, layout, plain, RESET, HEADING, MUTED, EMPH, SKY, BODY
from graphics import Renderer, delete, place, reposition, unplace
from source import open_source, clean
from sidebar import Sidebar, open_attachment, attachment_label

BORDER = '\033[38;2;100;194;171m'
IN = '\033[?1049h\033[?25l\033[?7l\033[?1000h\033[?1006h'
OUT = '\033[?1006l\033[?1000l\033[?7h\033[?25h\033[?1049l'
BEGIN = '\033[?2026h'
END = '\033[?2026l'
KEYS = {
    '\033[A': 'k',
    '\033[B': 'j',
    '\033[5~': 'pageup',
    '\033[6~': 'pagedown',
    '\033[H': 'g',
    '\033[F': 'G',
    '\033[1~': 'g',
    '\033[4~': 'G',
    '\033[7~': 'g',
    '\033[8~': 'G',
    '\033OH': 'g',
    '\033OF': 'G',
    '\033OD': '[',
    '\033OC': ']',
    '\033[C': ']',
    '\033[D': '[',
}
MOUSE = re.compile(r'\033\[<(\d+);(\d+);(\d+)([Mm])')


def clip(s, w):
    s = clean(s).replace('\t', ' ').replace('\n', ' ')[: max(0, 2 * w)]
    if cells(s) <= w:
        return s
    while s and cells(s) >= w:
        s = s[:-1]
    return s + '…' if w > 0 else ''


def size():
    h, w, px, py = struct.unpack(
        'HHHH', __import__('fcntl').ioctl(1, termios.TIOCGWINSZ, b'\0' * 8)
    )
    cw, ch = round(px / max(w, 1)), round(py / max(h, 1))
    if not (6 <= cw <= 72 and 10 <= ch <= 120 and 1.2 < ch / cw < 3.2):
        cw, ch = 17, 34
    return w, h, cw, ch


def pos(x, y):
    return f'\033[{y};{x}H'


def write(data):
    sys.stdout.write(data)
    sys.stdout.flush()


def copy(s):
    if sys.platform == 'darwin':
        subprocess.run(
            ['/usr/bin/pbcopy'],
            input=s.encode(),
            check=True,
            timeout=2,
            env=dict(os.environ, LC_ALL='en_US.UTF-8'),
        )
    elif len(s.encode()) <= 70000:
        write('\033]52;c;' + base64.b64encode(s.encode()).decode() + '\007')
    else:
        raise ValueError('원격 복사 길이 초과')


class View:
    def __init__(self, source):
        self.src = source
        self.messages = source.cache() if hasattr(source, 'cache') else {}
        self.start = self.end = 0
        self.done = False
        self.seeking = False
        self.fallback_title = ''
        self.top = None
        self.follow = True
        self.tools = False
        self.raw = False
        self.zoom = 1.0
        self.search = None
        self.query = ''
        self.hit = None
        self.focus = None
        self.status = ''
        self.error = ''
        self.sidebar = None
        self.split = 55
        self.anchor = None
        self.targets = {}
        self.sizes = None
        self.prev = {}
        self.active = {}
        self.reuse = os.environ.get("HRV_RETRANSMIT") != "1"
        self.images = OrderedDict()
        self.ids = itertools.count((int.from_bytes(os.urandom(3), 'big') << 6) + 1)
        self.renderer = Renderer()
        self.visible = []
        self.dirty = True
        self.blocks = functools.lru_cache(48)(self._blocks)
        self.resize()

    def resize(self):
        s = size()
        if s != self.sizes:
            self.sizes = s
            self.w, self.h, self.cw, self.ch = s
            # Preserve a usable transcript column, or overlay the preview on tiny screens.
            self.divider = self.w
            if self.sidebar:
                self.divider = (
                    max(32, min(self.w - 30, self.w * self.split // 100)) if self.w >= 64 else 1
                )
            self.width = max(4, min(112, self.divider - 6))
            self.left = max(2, (self.divider - self.width) // 2 + 1)
            self.side_prev = {}
            if self.sidebar and self.divider == 1:
                self.sidebar.focused = True
            self.height = max(1, self.h - 5)
            self.prev = {}
            self.images.clear()
            self.reflow()

    def reflow(self):
        self.blocks.cache_clear()
        if self.top:
            self.top = self.top[0], 0
        self.focus = None
        self.dirty = True

    def poll(self):
        if self.error:
            return
        try:
            batch = self.src.poll()
        except Exception as e:
            self.error = str(e) or '대화 갱신 중지'
            self.dirty = True
            return
        if batch:
            if self.src.replace:
                self.messages.clear()
                self.start = self.end = 0
                self.seeking = False
                self.anchor = None
                self.fallback_title = ''
                self.images.clear()
                self.top = None
                self.reflow()
            if not self.src.title and not self.fallback_title:
                self.fallback_title = next((t[:150] for r, t in batch if r == 'user'), '')
            self.messages.update(enumerate(batch, self.end))
            self.end += len(batch)
            if self.follow:
                self.focus = None
            self.dirty = True

    def older(self):
        if self.done:
            return False
        try:
            page = self.src.older()
        except Exception as e:
            self.error = str(e)
            page = []
        if not page:
            self.done = True
            return False
        if not self.src.title:
            self.fallback_title = next(
                (t[:150] for r, t in page if r == 'user'), self.fallback_title
            )
        self.start -= len(page)
        self.messages.update(enumerate(page, self.start))
        return True

    def seek_beginning(self):
        """Index backwards in short slices, without laying out intermediate pages."""
        deadline = time.monotonic() + 0.025
        while self.older():
            if time.monotonic() >= deadline:
                return
        self.seeking = False
        self.top = (self.start, 0)
        self.focus = None
        self.dirty = True

    def _blocks(self, i):
        role, text = self.messages[i]
        if role == 'tool' and not self.tools:
            label = clip(text.split('\n', 1)[0], self.width - 4)
            return [('line', MUTED + '  ▸ ' + label + RESET)]
        result = layout(role, text, self.width)
        if role == 'tool':
            result.insert(0, ('line', MUTED + '  ▾ Tool' + RESET))
        return result + [('line', '')]

    def before(self, key, load=True):
        i, j = key
        if j:
            return i, j - 1
        if i == self.start and (not load or not self.older()):
            return None
        return i - 1, len(self.blocks(i - 1)) - 1

    def after(self, key):
        i, j = key
        if j + 1 < len(self.blocks(i)):
            return i, j + 1
        if i + 1 < self.end:
            return i + 1, 0

    def content(self, key):
        kind, val = self.blocks(key[0])[key[1]]
        if kind == 'line':
            return [val], None
        if kind == 'file':
            name, ref = val
            suffix = name.rsplit('.', 1)[-1].upper() if '.' in name else 'FILE'
            if len(suffix) > 7 or not suffix.isalnum():
                suffix = 'FILE'
            title = clip(f'{suffix}  {name}  ›', self.width)
            if self.messages[key[0]][0] == 'user':
                title = ' ' * (self.width - cells(title)) + title
            return [SKY + title + RESET], None
        if self.raw and kind == 'math':
            return self.literal(val), None
        cachekey = kind, val, self.zoom
        if cachekey not in self.images:
            try:
                # Leave room for the question and a click target even for tall screenshots.
                height = self.height if kind == 'math' else max(1, min(16, self.height // 2))
                args = (val, self.width, height, self.cw, self.ch, self.zoom)
                if kind == 'math':
                    item = self.renderer.formula(*args)
                else:
                    if val.startswith('data:image/'):
                        item = self.renderer.image(*args, None)
                    elif self.src.remote:
                        # A remote path never refers to a local file. Fetch only on request.
                        item = attachment_label(val) + '  ›'
                    else:
                        image = open_attachment(self.src, val, self.renderer)
                        try:
                            if image.kind != 'image':
                                raise ValueError('이미지 형식 확인')
                            item = image.render(*args[1:5], zoom=self.zoom)
                        finally:
                            image.close()
            except Exception as e:
                item = (
                    'TeX'
                    if kind == 'math'
                    else clip(attachment_label(val) + ' · ' + str(e), self.width)
                )
            self.images[cachekey] = item
            while len(self.images) > 1 and (
                len(self.images) > 22
                or sum(len(v[2]) for v in self.images.values() if isinstance(v, tuple)) > 4 << 20
            ):
                self.images.popitem(last=False)
        result = self.images[cachekey]
        self.images.move_to_end(cachekey)
        if isinstance(result, str):
            return (
                self.literal(val) if kind == 'math' else [MUTED + clip(result, self.width)]
            ), None
        return [''] * result[1], result

    def literal(self, text):
        lines = []
        for part in text.splitlines():
            while part and len(lines) < self.height:
                segment = part[: self.width]
                while cells(segment) > self.width:
                    segment = segment[:-1]
                lines.append(SKY + segment + RESET)
                part = part[len(segment) :]
        return lines or ['']

    def window(self, back):
        if not self.messages:
            return []
        key = (
            (self.end - 1, len(self.blocks(self.end - 1)) - 1)
            if back
            else self.top or (self.start, 0)
        )
        result = []
        free = self.height
        while key is not None and free > 0:
            lines, img = self.content(key)
            if len(lines) > free:
                break
            result.append((key, lines, img))
            free -= len(lines)
            if free:
                key = self.before(key) if back else self.after(key)
        if back:
            result.reverse()
        elif key is None and free:
            self.follow = True
            return self.window(True)
        if result:
            self.top = result[0][0]
        return result

    def move(self, count):
        if not self.top or (count > 0 and self.follow):
            return
        self.follow = False
        for _ in range(abs(count)):
            nxt = self.before(self.top) if count < 0 else self.after(self.top)
            if nxt is None:
                if count > 0:
                    self.follow = True
                break
            self.top = nxt
        self.focus = None

    def find(self, direction, first=False):
        if not self.query or not self.messages:
            return
        needle = self.query.casefold()
        i = (
            (self.end if direction < 0 else self.start - 1)
            if first or self.hit is None
            else self.hit
        )
        while True:
            i += direction
            if i < self.start and not self.older() or i >= self.end:
                self.status = '더 이상 일치하는 메시지가 없습니다'
                self.hit = None
                return
            role, txt = self.messages[i]
            if role != 'image' and needle in txt.casefold():
                self.hit = i
                if role == 'tool' and not self.tools:
                    self.tools = True
                    self.reflow()
                j = next(
                    (
                        j
                        for j, (kind, v) in enumerate(self.blocks(i))
                        if kind != 'image'
                        and needle in plain(v[0] if kind == 'file' else v).casefold()
                    ),
                    0,
                )
                self.follow = False
                self.focus = self.top = (i, j)
                self.status = '검색 · ' + self.query + '   n/N'
                return

    def choices(self):
        out = []
        last = None
        for key, lines, _ in self.visible:
            if self.blocks(key[0])[key[1]][0] in ('math', 'image', 'file') or (
                last != key[0] and any(lines)
            ):
                out.append(key)
            last = key[0]
        return out

    def attachment(self, key):
        if key is not None:
            kind, value = self.blocks(key[0])[key[1]]
            if kind == 'image':
                return value
            if kind == 'file':
                return value[1]

    def show_file(self, key):
        ref = self.attachment(key)
        if not ref:
            return
        try:
            file = open_attachment(self.src, ref, self.renderer)
        except Exception as exc:
            self.status = '파일을 열 수 없습니다 · ' + clip(str(exc), self.w)
            return
        if self.sidebar:
            self.sidebar.close()
        else:
            self.anchor = self.top, self.follow, self.focus
        self.sidebar = Sidebar(file)
        self.sizes = None
        self.resize()
        # Keep the selected attachment visible after rewrapping a long reply.
        if not self.follow:
            self.focus = next(
                (
                    (key[0], j)
                    for j, _ in enumerate(self.blocks(key[0]))
                    if self.attachment((key[0], j)) == ref
                ),
                None,
            )
            if self.focus:
                self.top = self.focus
                for _ in range(min(5, self.height // 3)):
                    prev = self.before(self.top, load=False)
                    if not prev or self.blocks(prev[0])[prev[1]][0] in ('image', 'math'):
                        break
                    self.top = prev

    def hide_file(self):
        self.sidebar.close()
        self.sidebar = None
        self.sizes = None
        self.resize()
        if self.anchor:
            self.top, self.follow, self.focus = self.anchor
            if self.top:
                i, j = self.top
                self.top = i, min(j, len(self.blocks(i)) - 1)
            self.anchor = None

    def toggle_activity(self):
        if not hasattr(self.src, 'set_activity'):
            self.tools = not self.tools
            self.reflow()
            return
        try:
            if not self.src.set_activity(not self.src.activity):
                if any(self.messages[k[0]][0] == 'tool' for k, _, _ in self.visible):
                    self.tools = not self.tools
                    self.reflow()
                else:
                    self.status = '이 기록은 작업 내역을 제공하지 않습니다'
                return
        except (OSError, ValueError) as exc:
            self.status = str(exc)
            return
        self.anchor = None
        if self.sidebar:
            self.hide_file()
        self.messages.clear()
        self.images.clear()
        self.top = self.hit = None
        self.start = self.end = 0
        self.follow = True
        self.done = self.tools = False
        self.query = self.error = self.fallback_title = ''
        self.reflow()
        self.poll()
        self.status = '전체 기록 · t 도구 펼치기' if self.src.activity else '질문과 최종 답변'

    def mouse(self, action, x, y):
        side = self.sidebar
        if side and x >= self.divider:
            side.focused = True
            if action != 'click':
                side.key(action)
            elif y == 3 and x >= self.w - 4:
                self.hide_file()
            elif y == self.h - 2:
                for start, end, k in side.controls:
                    if start <= x - self.divider - 2 < end:
                        side.key(k)
                        break
            return
        if side:
            side.focused = False
        if action != 'click':
            self.anchor = None
            self.move(-3 if action == 'wheelup' else 3)
            return
        if y in self.targets:
            key, start, end = self.targets[y]
            self.focus = key
            if start <= x < end and self.attachment(key):
                self.show_file(key)
            elif self.messages[key[0]][0] == 'tool' and key[1] == 0:
                self.tools = not self.tools
                self.reflow()

    def key(self, k):
        self.dirty = True
        self.status = ''
        self.seeking = False
        if self.search is not None:
            if k == '\033':
                self.search = None
            elif k in ('\n', '\r'):
                self.query, self.search = self.search, None
                self.find(-1, True)
            elif k in ('\x7f', '\b'):
                self.search = self.search[:-1]
            elif len(k) == 1 and k.isprintable() and len(self.search) < 256:
                self.search += k
            return
        if k.startswith(('click:', 'wheelup:', 'wheeldown:')):
            action, x, y = k.split(':')
            self.mouse(action, int(x), int(y))
            return
        if self.sidebar:
            if k == '\033':
                self.hide_file()
                return
            if k == '\t':
                if self.divider > 1:
                    self.sidebar.focused = not self.sidebar.focused
                return
            if k in ('<', '>'):
                self.split = min(70, max(35, self.split + (5 if k == '>' else -5)))
                self.sizes = None
                self.resize()
                return
            if self.sidebar.focused and self.sidebar.key(k):
                return
            if self.divider == 1 and k not in ('Q', 'q', '\x03', '?', 'T', 't'):
                return
            if k in ('j', 'k', 'pageup', 'pagedown', ' ', 'g', 'G', '/', 'n', 'N', 'l', 'L'):
                self.anchor = None
                self.sidebar.focused = False
        if k in ('q', 'Q', '\033', '\x03'):
            return True
        if k in ('\n', '\r'):
            self.show_file(self.focus)
            return
        if k in ('j', 'k', 'pageup', 'pagedown', ' ', 'wheelup', 'wheeldown'):
            d = {'j': 1, 'k': -1, 'wheelup': -3, 'wheeldown': 3}.get(k)
            if not d:
                d = (1 if k != 'pageup' else -1) * max(1, len(self.visible) - 2)
            self.move(d)
        elif k == 'g':
            if self.messages:
                self.follow = False
                self.seeking = True
                self.seek_beginning()
        elif k == 'G':
            if self.start < 0 and getattr(self.src, 'reload_tail', lambda: False)():
                self.messages.clear()
                self.images.clear()
                self.start = self.end = 0
                self.done = False
                self.top = self.hit = None
                self.reflow()
                self.poll()
            self.follow = True
            self.focus = None
        elif k == '/':
            self.search = ''
        elif k in ('n', 'N'):
            self.find(-1 if k == 'n' else 1)
        elif k == 't' and getattr(self.src, 'activity', False):
            self.tools = not self.tools
            self.reflow()
        elif k in ('t', 'T'):
            self.toggle_activity()
        elif k in ('l', 'L'):
            self.raw = not self.raw
            self.images.clear()
            self.reflow()
        elif k in ('+', '=', '-', '0'):
            self.zoom = (
                1.0
                if k == '0'
                else round(max(0.6, min(3.0, self.zoom + (0.2 if k != '-' else -0.2))), 1)
            )
            self.images.clear()
            self.status = f'확대 {self.zoom:.0%}'
        elif k in ('[', ']', '\t'):
            choices = self.choices()
            if k == '\t':
                choices = [key for key in choices if self.attachment(key)] or choices
            if choices:
                i = choices.index(self.focus) if self.focus in choices else -1
                self.focus = choices[(i + (-1 if k == '[' else 1)) % len(choices)]
        elif k in ('y', 'Y', 'c', 'C') and self.focus is not None:
            i, j = self.focus
            if k.lower() == 'c':
                kind, s = self.blocks(i)[j]
                if kind != 'math':
                    self.status = '[ ] 로 수식을 선택하세요'
                    return
            else:
                if self.messages[i][0] == 'image':
                    return
                s = self.messages[i][1]
            try:
                copy(s)
                self.status = 'LaTeX 복사 완료' if k.lower() == 'c' else '메시지 복사 완료'
            except Exception:
                self.status = '클립보드에 접근할 수 없습니다'
        elif k == '?':
            self.status = (
                'Tab 포커스  < > 폭  ←→ 페이지  hjkl 이동  ± 확대  0 맞춤  Esc 닫기'
                if self.sidebar
                else 'g/G 처음·끝  n/N 검색 이동  [ ] 선택  Y 복사  C TeX 복사  L 원문  T 전체 기록  ± 확대'
            )

    def draw(self):
        if self.w < 24 or self.h < 8:
            write(
                BEGIN
                + ''.join(delete(i) for i in self.active.values())
                + '\033[H\033[2J'
                + clip('창을 넓혀 주세요 · Q', max(0, self.w - 1))
                + END
            )
            self.active = {}
            self.targets.clear()
            self.dirty = False
            return
        w, h = self.w, self.h
        side = self.sidebar
        split = self.divider
        self.visible = self.window(self.follow) if split > 1 else []
        self.targets.clear()
        if self.focus not in [a[0] for a in self.visible]:
            choices = self.choices()
            self.focus = next(
                (k for k in choices if self.blocks(k[0])[k[1]][0] == 'math'),
                choices[-1] if choices else None,
            )
        rows = {}
        retained_rows = set()
        retained_side = set()
        side_rows = {}

        def row(y, value='', x=3, mark=False):
            boundary = split if side and 3 <= y <= h - 2 else w
            rows[y] = (
                BORDER
                + '│'
                + RESET
                + pos(x, y)
                + value
                + RESET
                + pos(boundary, y)
                + BORDER
                + '│'
                + RESET
            )
            if mark:
                rows[y] += pos(2, y) + HEADING + '›' + RESET

        rows[1] = BORDER + '╭' + '─' * (w - 2) + '╮' + RESET
        rows[h] = BORDER + '╰' + '─' * (w - 2) + '╯' + RESET
        # At an exact page boundary, probe once before claiming we reached the first record.
        if self.visible and self.top == (self.start, 0) and not self.seeking and not self.done:
            self.older()
        title = self.src.title or self.fallback_title or '대화'
        badge = ''
        if self.messages and not self.error and not self.src.replace:
            if self.seeking:
                badge = '  ↑ 이동 중' if w >= 42 else ' …'
            elif self.top == (self.start, 0):
                badge = '  처음' if w >= 42 else ' ⊤'
            else:
                badge = '  ↑ 이전' if w >= 42 else ' ↑'
            if w >= 70 and (hasattr(self.src, 'page_ref') or getattr(self.src, 'paged', False)):
                badge = '  세션 기록 ·' + badge
        if getattr(self.src, 'activity', False):
            badge = '  전체 기록' + (badge if w > 64 else '')
        header = clip(' / '.join([self.src.machine, self.src.agent, title]), w - 18 - cells(badge))
        row(2, BODY + header + '  ' + HEADING + 'READ ONLY' + MUTED + badge)
        y = 3
        new = {}
        commands = []
        moves = []
        oldkeys = {t[0]: t for t in self.active}

        def graphic(key, img, x, y, retained):
            nc, nr, data = img
            token = (key, x, y, nc, nr, self.zoom if key != 'sidebar' else side.zoom, hash(data))
            old = oldkeys.get(key)
            if token in self.active and self.prev:
                new[token] = self.active[token]
                retained.update(range(y, y + nr))
            elif self.reuse and old and old[3:] == token[3:]:
                ident = self.active[old]
                new[token] = ident
                moves.append(unplace(ident))
                commands.extend([pos(x, y), reposition(ident, nc, nr)])
            else:
                ident = next(self.ids)
                new[token] = ident
                commands.append(pos(x, y))
                commands.extend(place(ident, nc, nr, data))

        for key, lines, img in self.visible:
            if img:
                x = (split - img[0]) // 2 + 1
                graphic(key, img, x, y, retained_rows)
            for n, line in enumerate(lines):
                if img:
                    start, end = x, x + img[0]
                else:
                    label = plain(line)
                    start = self.left + len(label) - len(label.lstrip(' '))
                    end = self.left + cells(label.rstrip())
                self.targets[y] = key, start, end
                if self.query and self.query.casefold() in plain(line).casefold():
                    line = re.sub(
                        '(' + re.escape(self.query) + ')',
                        lambda m: '\033[7m' + m[0] + '\033[27m',
                        plain(line),
                        flags=re.I,
                    )
                mark = key == self.focus and n == len(lines) // 2 and not (side and side.focused)
                row(y, line, self.left, mark)
                y += 1
        if not self.messages:
            row(
                y,
                MUTED + clip(self.error or '대화가 기록되기를 기다리는 중…', self.width),
                self.left,
            )
            y += 1
        while y < h - 1:
            row(y)
            y += 1
        hints = 'Q/Esc 닫기  / 검색  ↑↓ 스크롤  g/G 처음·끝  Y 복사  T 전체 기록  Tab 파일  Enter 열기  ? 도움말'
        if cells(hints) > w - 6:
            hints = 'Q/Esc  / 검색  g/G 처음·끝  Y 복사  T 기록  Tab 파일  Enter 열기  ?'
        if cells(hints) > w - 6:
            hints = (
                'Q/Esc  /  g/G  T 기록  Tab 파일  Enter 열기  ?'
                if w >= 50
                else 'Q  /  T  Tab  Enter  ?'
            )
        if side:
            sw, sh = w - split - 3, h - 7
            accent = HEADING if side.focused else MUTED
            title = clip(side.file.title, sw - 4)
            right = {3: accent + title + RESET + pos(w - 3, 3) + BODY + '×'}
            try:
                lines, img = side.content(sw, sh, self.cw, self.ch)
                for index, value in enumerate(lines):
                    right[index + 4] = value
                if img:
                    x = split + 2 + (sw - img[0]) // 2
                    graphic('sidebar', img, x, 4 + (sh - img[1]) // 2, retained_side)
                right[h - 2] = side.footer(sw)
            except Exception as exc:
                right[4] = EMPH + clip('미리보기 오류 · ' + str(exc), sw)
            for sy in range(3, h - 1):
                side_rows[sy] = (
                    accent
                    + '│'
                    + RESET
                    + pos(split + 2, sy)
                    + right.get(sy, '')
                    + RESET
                    + pos(w, sy)
                    + BORDER
                    + '│'
                    + RESET
                )
            hints = 'Esc 파일 닫기  Tab 대화 전환  < > 폭  ↑↓ 스크롤  ←→ 이동  ? 도움말  Q 종료'
            if not side.focused:
                hints = 'Esc 파일 닫기  Tab 파일 전환  ↑↓ 대화  Enter 열기  ? 도움말  Q 종료'
            if w < 80:
                hints = (
                    'Esc 닫기  Tab 전환  < > 폭  ↑↓  ←→  Q 종료'
                    if split > 1
                    else 'Esc 닫기  ↑↓  ←→  Q'
                )
        foot = (
            '/ ' + self.search + '▏'
            if self.search is not None
            else self.status or self.error or hints
        )
        row(h - 1, (EMPH if self.status or self.error else MUTED) + clip(foot, w - 5))
        out = [BEGIN]
        out.extend(delete(i) for i in self.active.values() if i not in new.values())
        out.extend(moves)
        for y, v in rows.items():
            if self.prev.get(y) != v:
                if y in retained_rows:
                    # Don't erase a row occupied by a retained Kitty placement.
                    out.append(
                        pos(2, y) + (HEADING + '›' + RESET if v.endswith('›' + RESET) else ' ')
                    )
                elif y in side_rows:
                    if split > 1:
                        out.extend([pos(1, y), ' ' * (split - 1), pos(1, y), v])
                else:
                    out.extend([pos(1, y), '\033[2K', v])
        for y, v in side_rows.items():
            if self.side_prev.get(y) != v:
                if y in retained_side:
                    out.append(pos(split, y) + (HEADING if side.focused else MUTED) + '│' + RESET)
                else:
                    out.extend([pos(split, y), ' ' * (w - split), pos(split, y), v])
        self.side_prev = side_rows
        out.extend(commands)
        out.extend([pos(1, 1), END])
        write(''.join(out))
        self.active = new
        self.prev = rows
        self.dirty = False

    def close(self):
        if self.sidebar:
            self.sidebar.close()
        self.renderer.close()
        write(BEGIN + ''.join(delete(i) for i in self.active.values()) + RESET + OUT + END)
        self.src.close()


def parse(data):
    while data:
        if data.startswith('\033'):
            mouse = MOUSE.match(data)
            if mouse:
                btn, x, y, state = mouse.groups()
                if state == 'M' and btn in ('0', '64', '65'):
                    yield {'64': 'wheelup', '65': 'wheeldown', '0': 'click'}[
                        btn
                    ] + ':' + x + ':' + y
                data = data[mouse.end() :]
                continue
            match = re.match(r'\033(?:\[[0-?]*[ -/]*[@-~]|O.)', data)
            if match:
                if match[0] in KEYS:
                    yield KEYS[match[0]]
                data = data[match.end() :]
                continue
        yield data[0]
        data = data[1:]


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--pane')
    p.add_argument('--machine')
    p.add_argument('--demo', choices=['normal', 'math', 'scroll', 'large'])
    a = p.parse_args()
    if not os.isatty(0) or not os.isatty(1):
        p.error('TTY 필요')
    old = termios.tcgetattr(0)
    v = None

    def stop(*_):
        raise KeyboardInterrupt()

    for sig in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, stop)
    try:
        tty.setraw(0)
        write(IN)
        try:
            if a.demo:
                from demo import demo

                src = demo(a.demo)
            else:
                src = open_source(a.pane, a.machine)
        except Exception as e:
            from source import Base

            src = Base('Herdr', 'Viewer', '세션 확인 필요')
            src.poll = lambda: []
            v = View(src)
            v.error = str(e) or '세션 확인 실패'
        if not v:
            v = View(src)
        next_read = 0
        decoder = codecs.getincrementaldecoder('utf8')('replace')
        while True:
            t = time.monotonic()
            if t >= next_read:
                v.poll()
                next_read = t + (1.2 if src.remote or src.replace else 0.55)
            if v.seeking:
                v.seek_beginning()
            v.resize()
            if v.dirty:
                v.draw()
            if v.renderer.proc and time.monotonic() - v.renderer.last > 1.25:
                v.renderer.close()
            if select.select([0], [], [], 0 if v.seeking else 0.22)[0]:
                chunk = os.read(0, 8192)
                if not chunk:
                    return
                if chunk.endswith(b'\033') and select.select([0], [], [], 0.02)[0]:
                    chunk += os.read(0, 8192)
                for k in parse(decoder.decode(chunk)):
                    if v.key(k):
                        return
    except (KeyboardInterrupt, EOFError):
        pass
    finally:
        try:
            if v:
                v.close()
            else:
                write(OUT)
        finally:
            termios.tcsetattr(0, termios.TCSANOW, old)


if __name__ == '__main__':
    main()
