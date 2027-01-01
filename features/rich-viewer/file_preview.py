"""Read a single selected attachment. Never execute files or follow nested links."""

import base64
import csv
import io
import math
import os
from pathlib import Path
import re
import stat
import struct
import subprocess
import sys
from urllib.parse import unquote, unquote_to_bytes, urlsplit

import markdown_view as md
from graphics import MAX_IMAGE, PNG
from source import clean

HELPER = Path(__file__).resolve().with_name('hrv-image')
MAX_PDF = 128 << 20  # Seekable local file. A pipe is limited to 32 MiB.
MAX_TEXT = 512 << 10
MAX_SVG = 2 << 20
IMAGES = frozenset('png jpg jpeg gif webp bmp tif tiff heic heif avif svg'.split())
MIME = {
    **{'image/' + ext: ext for ext in IMAGES},
    'image/svg+xml': 'svg',
    'image/tiff': 'tiff',
    'application/pdf': 'pdf',
    'text/csv': 'csv',
    'text/tab-separated-values': 'tsv',
    'text/plain': 'txt',
    'text/markdown': 'md',
    'application/json': 'json',
}
CLIPBOARD = re.compile(r'codex-clipboard-[A-Za-z0-9_-]+\.(?:png|jpe?g|webp|gif|heic)', re.I)


def _text(value):
    return clean(md.plain(value)).replace('\n', ' ').replace('\t', ' ')


def _extension(name):
    suffix = Path(name).suffix.lower().lstrip('.')
    if not suffix and name.lower() in ('readme', 'license', 'makefile', 'dockerfile'):
        return 'txt'
    if suffix not in md.FILE_EXTENSIONS:
        raise ValueError('지원하지 않는 파일 형식')
    return suffix


def _open_local(ref, cwd):
    if not cwd or not Path(cwd).is_absolute():
        raise ValueError('작업 폴더를 확인할 수 없습니다')
    if not ref or len(ref) > 8192 or clean(ref) != ref:
        raise ValueError('파일 경로 확인 불가')
    if re.match(r'^[A-Za-z][A-Za-z0-9+.-]*:', ref):
        uri = urlsplit(ref)
        if uri.scheme not in ('file', 'sandbox') or (
            uri.netloc and (uri.scheme != 'file' or uri.netloc.lower() != 'localhost')
        ):
            raise ValueError('외부 주소는 열 수 없습니다')
        ref = uri.path
    ref = unquote(ref, errors='strict')
    if not ref or ref.startswith('//') or clean(ref) != ref or '\n' in ref or '\t' in ref:
        raise ValueError('파일 경로 확인 불가')
    path = Path(ref)
    if ref.startswith('~/'):
        path = path.expanduser()
    base = Path(cwd).resolve(strict=True)
    if not path.is_absolute():
        path = base / path
    resolved = path.resolve(strict=True)
    trusted = base != Path('/') and base in resolved.parents
    clipboard = False
    if not trusted and sys.platform == 'darwin' and CLIPBOARD.fullmatch(path.name):
        # /var and /private/var can denote the same directory on macOS.
        temp_dirs = {Path('/tmp').resolve()}
        tmpdir = os.environ.get('TMPDIR')
        if not tmpdir and 'CS_DARWIN_USER_TEMP_DIR' in os.confstr_names:
            tmpdir = os.confstr('CS_DARWIN_USER_TEMP_DIR')
        if tmpdir and os.path.isabs(tmpdir):
            temp_dirs.add(Path(tmpdir).resolve())
        clipboard = (
            path.name == resolved.name and not path.is_symlink() and resolved.parent in temp_dirs
        )
    if not trusted and not clipboard:
        raise ValueError('작업 폴더 밖의 파일입니다')
    _extension(path.name)
    # Re-open the canonical path one component at a time to avoid a symlink swap.
    flags = os.O_RDONLY | os.O_NOFOLLOW
    directory = os.open('/', flags | os.O_DIRECTORY)
    try:
        for part in resolved.parts[1:-1]:
            child = os.open(part, flags | os.O_DIRECTORY, dir_fd=directory)
            os.close(directory)
            directory = child
        fd = os.open(resolved.name, flags | os.O_NONBLOCK, dir_fd=directory)
    finally:
        os.close(directory)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or (
        clipboard and (info.st_uid != os.getuid() or info.st_nlink != 1)
    ):
        os.close(fd)
        raise ValueError('일반 파일만 열 수 있습니다')
    return path.name, os.fdopen(fd, 'rb'), info.st_size


def _data_uri(value):
    end = value.find(',', 0, 128)
    if end < 0:
        raise ValueError('첨부 형식 확인 불가')
    parts = value[5:end].lower().split(';')
    ext = MIME.get(parts[0])
    if not ext:
        raise ValueError('첨부 형식 확인 불가')
    limit = (
        (32 << 20)
        if ext == 'pdf'
        else MAX_SVG if ext == 'svg' else MAX_IMAGE if ext in IMAGES else MAX_TEXT
    )
    encoded = parts[-1] == 'base64'
    if len(value) - end - 1 > (4 * ((limit + 2) // 3) if encoded else 3 * limit):
        raise ValueError('첨부 용량 초과')
    body = value[end + 1 :]
    data = base64.b64decode(body, validate=True) if encoded else unquote_to_bytes(body)
    if len(data) > limit:
        raise ValueError('첨부 용량 초과')
    return 'attachment.' + ext, data


def _safe_svg(data):
    import xml.etree.ElementTree as ET

    # Re-serialize a static tree before passing stdin to librsvg. Deny CSS
    # imports, script, external resources, nested documents and XML entities.
    error = ValueError('외부 참조가 있거나 지원하지 않는 SVG입니다')
    if len(data) > MAX_SVG:
        raise ValueError('SVG 용량 초과')
    text = data.decode('utf-8-sig')
    if re.search(r'<!DOCTYPE|<!ENTITY|<\?xml-stylesheet|\x00', text, re.I):
        raise error
    try:
        root = ET.fromstring(text)
        if root.tag.split('}')[-1] != 'svg':
            raise error
        for index, elem in enumerate(root.iter()):
            tag = elem.tag.split('}')[-1].lower()
            if index >= 20000 or tag in ('image', 'feimage', 'script', 'foreignobject'):
                raise error
            for key, value in elem.attrib.items():
                key = key.split('}')[-1].lower()
                if key.startswith('on') or key in ('base', 'src'):
                    raise error
                if key == 'href' and not re.fullmatch(r'#[\w.-]+', value):
                    raise error
            css = ' '.join(elem.attrib.values())
            if tag == 'style':
                css += ''.join(elem.itertext())
            css = re.sub(r'''url\(\s*['"]?#[\w.-]+['"]?\s*\)''', '', css, flags=re.I)
            if re.search(r'@|\\|/\*|url\s*\(', css, re.I):
                raise error
        return ET.tostring(root, encoding='utf-8')
    except (ET.ParseError, RecursionError, LookupError) as exc:
        raise error from exc


def _command(args, data=None, file=None):
    try:
        return subprocess.run(
            args,
            input=data,
            stdin=file,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            check=True,
            timeout=5,
        ).stdout
    except (OSError, subprocess.SubprocessError) as exc:
        raise ValueError('미리보기 변환 실패 · 형식과 렌더러를 확인하세요') from exc


def _crop(runs, left, width):
    """Slice a display-cell interval without slicing SGR or wide characters."""
    right = left + width
    x, out = 0, []
    for color, value in runs:
        end = x + md.cells(value)
        if end > left:
            out.append(color)
            if x >= left and end <= right:
                out.append(value)
            elif value.isascii():
                out.append(value[max(0, left - x) : right - x])
            else:
                for glyph, n in md._graphemes(value):
                    if x >= right:
                        break
                    if x >= left and x + n <= right:
                        out.append(glyph)
                    elif x + n > left:
                        out.append(' ' * (min(x + n, right) - max(x, left)))
                    x += n
        x = end
        if x >= right:
            break
    return ''.join(out) + md.RESET


class Preview:
    """One view. Page numbers and text offsets start at zero. Pan ranges from -1 to 1."""

    def __init__(self, ref, cwd, renderer):
        self._load(os.fspath(ref), cwd, renderer, None)

    @classmethod
    def from_bytes(cls, filename, data, renderer):
        """Remote bytes are self-contained. Their name is never used for local I/O."""
        if not isinstance(data, bytes):
            raise ValueError('첨부 내용을 확인할 수 없습니다')
        obj = cls.__new__(cls)
        obj._load(Path(filename).name, None, renderer, data)
        return obj

    def _load(self, ref, cwd, renderer, data):
        self.pages = 1
        self.max_offset = self.max_horizontal = 0
        self._file = self._data = self._rows = self._layout = None
        self._closed = self.truncated = False
        try:
            if data is None and ref[:5].lower() == 'data:':
                ref, data = _data_uri(ref)
            if data is None:
                ref, self._file, size = _open_local(ref, cwd)
            else:
                size = len(data)
            self.title = _text(ref)[:240]
            self.ext = _extension(ref)
            if self.ext == 'pdf':
                self.kind = 'pdf'
                if size > (MAX_PDF if self._file else 32 << 20):
                    raise ValueError('PDF 용량 초과')
                if not HELPER.is_file():
                    raise ValueError('PDF 미리보기에는 macOS용 hrv-image가 필요합니다')
                self._data = data
                self.pages = int(_command([HELPER, 'pdf-count'], data, self._file))
                if self.pages < 1:
                    raise ValueError('표시할 PDF 페이지가 없습니다')
                return
            if self.ext in IMAGES:
                self.kind = 'image'
                if size > (MAX_SVG if self.ext == 'svg' else MAX_IMAGE):
                    raise ValueError('이미지 용량 초과')
                self._data = self._file.read(size) if self._file else data
                if self.ext == 'svg':
                    self._data = _safe_svg(self._data)
                elif not _is_raster(self._data):
                    raise ValueError('이미지 형식 확인 불가')
                return
            self.kind = (
                'csv'
                if self.ext in ('csv', 'tsv')
                else 'markdown' if self.ext in ('md', 'markdown', 'mdx') else 'text'
            )
            limit = 65536 if self.kind == 'markdown' else MAX_TEXT
            raw = self._file.read(limit) if self._file else data[:limit]
            self.truncated = size > limit
            if raw.startswith((b'\xff\xfe', b'\xfe\xff')):
                text = raw.decode('utf-16', errors='replace')
            elif b'\x00' in raw:
                raise ValueError('바이너리 파일은 텍스트로 열 수 없습니다')
            else:
                text = raw.decode('utf-8-sig', errors='replace')
            self._parse(clean(md.plain(text.replace('\r\n', '\n').replace('\r', '\n'))))
        except (OSError, RuntimeError, UnicodeError, csv.Error, RecursionError) as exc:
            self.close()
            raise ValueError('첨부 파일을 읽을 수 없습니다') from exc
        except BaseException:
            self.close()
            raise
        finally:
            if self._file and getattr(self, 'kind', '') != 'pdf':
                self._file.close()
                self._file = None

    def _parse(self, text):
        self._rows = []
        if self.kind == 'csv':
            self._widths = []
            self._numeric = []
            count = 0
            reader = csv.reader(io.StringIO(text), delimiter='\t' if self.ext == 'tsv' else ',')
            for row in reader:
                if not row:
                    continue
                count += len(row)
                if len(self._rows) >= 10000 or count > 64000:
                    self.truncated = True
                    break
                self.truncated |= len(row) > 256
                values = []
                for i, field in enumerate(row[:256]):
                    self.truncated |= len(field) > 512
                    value = _text(field[:512])
                    if i == len(self._widths):
                        self._widths.append(1)
                        self._numeric.append(True)
                    self._widths[i] = max(self._widths[i], md.cells(value))
                    if self._rows and value and not md._numeric.fullmatch(value):
                        self._numeric[i] = False
                    values.append(value)
                self._rows.append(values)
            self._width = sum(self._widths) + 3 * max(0, len(self._widths) - 1)
        else:
            limit = 1024 if self.kind == 'markdown' else 4096
            for line in io.StringIO(text):
                if len(self._rows) >= 10000:
                    self.truncated = True
                    break
                line = line.rstrip('\n').expandtabs(4)
                self.truncated |= len(line) > limit
                self._rows.append(line[:limit])
            self._width = max(map(md.cells, self._rows), default=0)
        if self.truncated:
            self.title += ' · 일부 표시'

    def _table_row(self, row, header=False):
        for i, size in enumerate(self._widths):
            if i:
                yield md.RULE, ' │ '
            value = row[i] if i < len(row) else ''
            pad = ' ' * (size - md.cells(value))
            yield (md.HEADING if header else md.BODY), (
                pad + value if self._numeric[i] else value + pad
            )

    def lines(self, width, height, offset=0, horizontal=0):
        if self._closed or self._rows is None or width < 1 or height < 1:
            return []
        width, height = min(width, 2048), min(height, 1024)
        rows, result = self._rows, []
        if self.kind == 'markdown':
            if not self._layout or self._layout[0] != width:
                wrapped = []
                for kind, body in md.layout('preview', '\n'.join(rows), width):
                    if kind == 'line':
                        wrapped.append(body)
                    else:
                        label = body if kind == 'math' else '[이미지]'
                        wrapped.extend(md._wrap([(md.CODE, _text(label))], width))
                self._layout = width, wrapped
            rows = self._layout[1]
            self.max_horizontal = 0
        else:
            self.max_horizontal = max(0, self._width - width)
        left = min(max(0, horizontal), self.max_horizontal)
        start = 0
        if self.kind == 'csv' and rows:
            result.append(_crop(self._table_row(rows[0], True), left, width))
            if height >= 3:
                rule = '─┼─'.join('─' * n for n in self._widths)
                result.append(md.RULE + rule[left : left + width] + md.RESET)
            start = 1
        available = height - len(result)
        self.max_offset = max(0, len(rows) - start - available)
        first = start + min(max(0, offset), self.max_offset)
        for row in rows[first : first + available]:
            if self.kind == 'markdown':
                result.append(row)
            elif self.kind == 'csv':
                result.append(_crop(self._table_row(row), left, width))
            else:
                result.append(_crop(md._syntax(row, self.ext), left, width))
        return result

    def render(self, cols, rows, cw, ch, page=0, zoom=1.0, pan_x=0.0, pan_y=0.0):
        if self._closed or self.kind not in ('image', 'pdf') or not 0 <= page < self.pages:
            raise ValueError('표시할 페이지가 없습니다')
        if min(cols, rows, cw, ch) < 1 or not all(map(math.isfinite, (zoom, pan_x, pan_y))):
            raise ValueError('표시 크기 확인 불가')
        zoom = max(0.1, min(16.0, zoom))
        x, y = (max(-1.0, min(1.0, p)) for p in (pan_x, pan_y))
        width, height = _bound(cols * cw, rows * ch)
        data = self._data
        if self.ext == 'svg':
            w, h = _bound(width * max(1, zoom), height * max(1, zoom))
            data = _command(['rsvg-convert', '-a', '-w', str(w), '-h', str(h)], data)
        unscaled = False
        if HELPER.is_file() and not (self.ext == 'svg' and len(data) > MAX_IMAGE):
            args = [
                HELPER,
                self.kind,
                str(page + 1),
                str(width),
                str(height),
                str(zoom),
                str(x),
                str(y),
            ]
            data = _command(args, data, self._file)
        elif self.kind == 'image':
            raw = data
            data = _thumbnail(raw, width, height, zoom, x, y)
            unscaled = data is raw
        else:
            raise ValueError('PDF 렌더러를 찾을 수 없습니다')
        if not data.startswith(PNG) or len(data) < 24 or len(data) > 32 << 20:
            raise ValueError('이미지 변환 실패')
        w, h = struct.unpack('>II', data[16:24])
        if not w or not h or max(w, h) > 8192 or w * h > 16000000:
            raise ValueError('이미지 크기 초과')
        fit = min(cols * cw / w, rows * ch / h)
        if unscaled:
            # A PNG can still be placed directly when Linux has no Pillow.
            scale = fit * min(1, zoom)
        else:
            scale = min(fit, max(cols * cw / width, rows * ch / height))
        nc = max(1, min(cols, round(w * scale / cw)))
        nr = max(1, min(rows, round(h * scale / ch)))
        return nc, nr, data

    def close(self):
        if self._file:
            self._file.close()
        self._closed = True
        self._file = self._data = self._rows = self._layout = None


def _bound(width, height):
    scale = min(1, 4096 / max(width, height), math.sqrt(6000000 / (width * height)))
    return max(1, int(width * scale)), max(1, int(height * scale))


def _is_raster(data):
    return (
        data.startswith((PNG, b'\xff\xd8\xff', b'GIF87a', b'GIF89a', b'BM', b'II*\0', b'MM\0*'))
        or (data.startswith(b'RIFF') and data[8:12] == b'WEBP')
        or (data[4:8] == b'ftyp' and data[8:12] in (b'heic', b'heix', b'mif1', b'avif', b'heif'))
    )


def _thumbnail(data, width, height, zoom, x, y):
    try:
        from PIL import Image
    except ImportError:
        if data.startswith(PNG) and data[12:16] == b'IHDR':
            return data
        raise ValueError('이미지 미리보기에 Pillow가 필요합니다') from None
    try:
        with Image.open(io.BytesIO(data)) as img:
            if img.width * img.height > 32000000:
                raise ValueError('이미지 크기 초과')
            scale = zoom * min(width / img.width, height / img.height)
            w, h = min(width, round(img.width * scale)), min(height, round(img.height * scale))
            w, h = max(1, w), max(1, h)
            left = max(0, img.width - w / scale) * (1 + x) / 2
            top = max(0, img.height - h / scale) * (1 + y) / 2
            box = (left, top, min(img.width, left + w / scale), min(img.height, top + h / scale))
            result = io.BytesIO()
            resampling = getattr(Image, 'Resampling', Image)
            img.resize((w, h), resampling.LANCZOS, box=box).save(result, format='PNG')
            return result.getvalue()
    except (OSError, Image.DecompressionBombError) as exc:
        raise ValueError('이미지 변환 실패') from exc
