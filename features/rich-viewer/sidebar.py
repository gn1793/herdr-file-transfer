"""One on-demand preview, with keyboard focus independent of chat scrolling."""

from markdown_view import BODY, HEADING, MUTED, RESET, cells
from source import clean
from pathlib import PurePosixPath
from urllib.parse import unquote


def attachment_label(ref):
    if ref.startswith('data:image/'):
        return '첨부 이미지'
    return clean(PurePosixPath(unquote(ref)).name).replace('\n', ' ') or '첨부 파일'


def open_attachment(source, ref, renderer):
    from file_preview import Preview

    if source.remote and not ref.startswith('data:image/'):
        name, data = source.read_attachment(ref)
        return Preview.from_bytes(name, data, renderer)
    return Preview(ref, None if source.remote else source.cwd, renderer)


class Sidebar:
    def __init__(self, file):
        self.file = file
        self.focused = True
        self.page = self.offset = self.horizontal = 0
        self.zoom = 1.0
        self.pan_x = self.pan_y = 0.0
        self.height = 1
        self.cache = None
        self.controls = []

    @property
    def graphic(self):
        return self.file.kind in ('pdf', 'image')

    def close(self):
        self.cache = None
        self.file.close()

    def key(self, k):
        if k in ('+', '=', '-', '0') and self.graphic:
            self.zoom = (
                1.0
                if k == '0'
                else round(max(0.4, min(4.0, self.zoom + (-0.2 if k == '-' else 0.2))), 1)
            )
            if self.zoom <= 1:
                self.pan_x = self.pan_y = 0.0
        elif k in ('[', ']', 'pageup', 'pagedown', 'g', 'G') and self.file.kind == 'pdf':
            page = self.page + (-1 if k in ('[', 'pageup') else 1)
            if k in ('g', 'G'):
                page = 0 if k == 'g' else self.file.pages - 1
            page = max(0, min(self.file.pages - 1, page))
            if page != self.page:
                self.page = page
                self.pan_x = self.pan_y = 0.0
        elif k in ('[', ']', 'h', 'l'):
            delta = -1 if k in ('[', 'h') else 1
            if self.graphic:
                self.pan_x = max(-1.0, min(1.0, self.pan_x + delta * 0.25))
            else:
                self.horizontal = max(0, min(self.file.max_horizontal, self.horizontal + delta * 8))
        elif k in ('j', 'k', 'wheelup', 'wheeldown', 'pageup', 'pagedown', ' ', 'g', 'G'):
            delta = {'j': 1, 'k': -1, 'wheelup': -3, 'wheeldown': 3}.get(k)
            if not delta:
                delta = max(1, self.height - 2) * (-1 if k == 'pageup' else 1)
            if self.graphic:
                if self.zoom <= 1 and self.file.kind == 'pdf':
                    self.key(']' if delta > 0 else '[')
                else:
                    self.pan_y = max(-1.0, min(1.0, self.pan_y + (0.25 if delta > 0 else -0.25)))
            else:
                self.offset = max(0, min(self.file.max_offset, self.offset + delta))
                if k in ('g', 'G'):
                    self.offset = 0 if k == 'g' else self.file.max_offset
        else:
            return False
        return True

    def content(self, width, height, cw, ch):
        self.height = height
        key = (
            width,
            height,
            cw,
            ch,
            self.page,
            self.zoom,
            self.pan_x,
            self.pan_y,
            self.offset,
            self.horizontal,
        )
        if self.cache is None or self.cache[0] != key:
            self.cache = None
            if self.graphic:
                result = [], self.file.render(
                    width, height, cw, ch, self.page, self.zoom, self.pan_x, self.pan_y
                )
            else:
                lines = self.file.lines(width, height, self.offset, self.horizontal)
                self.offset = min(self.file.max_offset, self.offset)
                self.horizontal = min(self.file.max_horizontal, self.horizontal)
                result = lines[:height], None
            self.cache = key, result
        return self.cache[1]

    def footer(self, width):
        """Return colored controls, with their exact column hit targets."""
        self.controls = []
        if not self.graphic:
            return MUTED + ('↑↓ 행  ←→ 열' if width < 24 else '↑↓ 스크롤   ←→ 가로 이동') + RESET
        parts = []
        if self.file.kind == 'pdf':
            parts.extend([('‹', '['), (f'{self.page + 1}/{self.file.pages}', ''), ('›', ']')])
        parts.extend([('−', '-'), (f'{self.zoom:.0%}', '0'), ('+', '+')])
        gap = '  ' if width >= 30 else ' '
        total = sum(cells(s) for s, _ in parts) + len(gap) * (len(parts) - 1)
        start = max(0, (width - total) // 2)
        text = ' ' * start
        for s, k in parts:
            if start + cells(s) > width:
                break
            if k:
                self.controls.append((start, start + cells(s), k))
            text += (HEADING if k else BODY) + s + RESET + gap
            start += cells(s) + len(gap)
        return text[: -len(gap)]
