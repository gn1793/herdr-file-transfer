"""Synthetic attachment previews. No agent logs, network calls or test documents persist."""

import base64
import os
from pathlib import Path
import shutil
import struct
import tempfile
import unittest
from unittest.mock import patch
import zlib

import file_preview as preview
from file_preview import Preview
from markdown_view import cells, plain, HEADING, KEYWORD


def sample_png():
    def chunk(name, data):
        return (
            struct.pack('>I', len(data)) + name + data + struct.pack('>I', zlib.crc32(name + data))
        )

    pixels = (b'\0' + b'\xff\0\0' * 2 + b'\0\0\xff' * 2) * 3
    return (
        preview.PNG
        + chunk(b'IHDR', struct.pack('>IIBBBBB', 4, 3, 8, 2, 0, 0, 0))
        + chunk(b'IDAT', zlib.compress(pixels))
        + chunk(b'IEND', b'')
    )


def sample_pdf():
    # Two vector pages. The second page is rotated by a quarter turn.
    page = (
        b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] '
        b'/Resources << >> /Contents 5 0 R /Rotate %d >>'
    )
    stream = b'1 0 0 rg 0 0 200 200 re f 0 0 1 rg 200 0 200 200 re f'
    objects = [
        b'<< /Type /Catalog /Pages 2 0 R >>',
        b'<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>',
        page % 0,
        page % 90,
        b'<< /Length %d >>\nstream\n' % len(stream) + stream + b'\nendstream',
    ]
    data = b'%PDF-1.4\n'
    table = b'xref\n0 6\n0000000000 65535 f \n'
    for i, obj in enumerate(objects, 1):
        table += b'%010d 00000 n \n' % len(data)
        data += b'%d 0 obj\n' % i + obj + b'\nendobj\n'
    return (
        data + table + b'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n' % len(data)
    )


class PreviewTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.cwd = self.root / 'example'
        self.cwd.mkdir()

    def get(self, filename, content):
        p = Preview.from_bytes(filename, content, None)
        self.addCleanup(p.close)
        return p

    def test_only_session_files(self):
        target = self.cwd / '한 글.md'
        target.write_text('# Heading')
        for ref in (target, target.as_uri(), 'sandbox:' + str(target), '한%20글.md'):
            p = Preview(ref, self.cwd, None)
            self.assertEqual((p.title, p.kind), (target.name, 'markdown'))
            self.assertIn(HEADING, p.lines(28, 4)[0])
            p.close()
        outside = self.root / 'other.md'
        outside.write_text('other')
        (self.cwd / 'link.md').symlink_to(outside)
        for ref in (
            '../other.md',
            '%2e%2e/other.md',
            outside,
            outside.as_uri(),
            'link.md',
            'sandbox:' + str(outside),
            'file://server/other.md',
            'https://example.invalid/test.png',
            '//server/public/notes.md',
        ):
            with self.subTest(ref=ref), self.assertRaises(ValueError):
                Preview(ref, self.cwd, None)
        with self.assertRaises(ValueError):
            Preview(target, None, None)

    def test_clipboard_file_exception_is_narrow(self):
        with patch.object(preview.sys, 'platform', 'darwin'), patch.dict(
            os.environ, {'TMPDIR': str(self.root)}
        ):
            path = self.root / 'codex-clipboard-ABC_123.png'
            path.write_bytes(sample_png())
            p = Preview(path, self.cwd, None)
            p.close()
            with self.assertRaises(ValueError):
                Preview(path, None, None)
            other = self.root / 'random.png'
            path.rename(other)
            path.symlink_to(other)
            for refused in (path, other):
                with self.assertRaises(ValueError):
                    Preview(refused, self.cwd, None)

    def test_data_uri_and_remote_are_self_contained(self):
        data = base64.b64encode(sample_png()).decode()
        p = Preview('data:image/png;base64,' + data, None, None)
        self.assertEqual(p.kind, 'image')
        self.assertTrue(p.render(8, 8, 10, 20)[2].startswith(preview.PNG))
        p.close()
        with self.assertRaises(ValueError):
            p.render(8, 8, 10, 20)
        local = self.cwd / 'notes.txt'
        local.write_text('local data')
        p = self.get(str(local), b'remote data')
        self.assertEqual(p.title, 'notes.txt')
        self.assertEqual(plain(p.lines(20, 4)[0]), 'remote data')
        for ref in (
            'data:image/png;base64,***',
            'data:text/html,blocked',
            'data:image/png,not-a-png',
        ):
            with self.assertRaises(ValueError):
                Preview(ref, None, None)

    def test_disallowed_formats_and_size(self):
        for name, data in [
            ('slides.pptx', b'PK'),
            ('sheet.xlsx', b'PK'),
            ('a.txt', b'a\0b'),
            ('a.docx', b'PK'),
            ('file.png', b'%PDF-1'),
        ]:
            with self.assertRaises(ValueError):
                Preview.from_bytes(name, data, None)
        with patch.object(preview, 'MAX_IMAGE', 8), self.assertRaises(ValueError):
            Preview.from_bytes('a.png', sample_png(), None)
        p = self.get('log.txt', b'line\n' * 11000)
        self.assertTrue(p.truncated)
        self.assertLessEqual(len(p.lines(12, 2, 500000)), 2)

    def test_csv_header_alignment_scroll_and_quotes(self):
        for ext, sep in [('csv', ','), ('tsv', '\t')]:
            text = '모델|N\n"A\nB"|100\nC|9\nD|92\nE|5\n'.replace('|', sep)
            p = self.get('table.' + ext, text.encode('utf-8-sig'))
            first = list(map(plain, p.lines(40, 4)))
            last = list(map(plain, p.lines(40, 4, 100)))
            self.assertEqual(p.kind, 'csv')
            self.assertIn('A B', first[2])
            self.assertEqual(first[:2], last[:2])
            self.assertTrue(last[-1].endswith('  5'))
            self.assertEqual(cells(first[2]), cells(first[3]))
            self.assertEqual(p.max_offset, 2)
            narrow = p.lines(3, 3, horizontal=999)
            self.assertTrue(all(cells(x) <= 3 for x in narrow))
            self.assertIn('100', narrow[2])

    def test_code_and_markup_do_not_relay_terminal_commands(self):
        for ext in ('py', 'txt', 'md', 'csv'):
            text = 'def f(x):\n  return "한글!"\n\x1b]52;c;bad\x07\u009b2J\n'
            p = self.get('example.' + ext, text.encode())
            rows = p.lines(12, 20)
            self.assertTrue(all(cells(row) <= 12 for row in rows))
            for ch in ('\x1b', '\x07', '\u009b'):
                self.assertNotIn(ch, plain(''.join(rows)))
            if ext == 'py':
                self.assertIn(KEYWORD, rows[0])
            self.assertTrue(all(cells(x) <= 3 for x in p.lines(3, 3, horizontal=2)))
        p = self.get('sample.md', b'# Title\n![inline](https://example.invalid/sample.png)')
        self.assertIn(HEADING, p.lines(20, 5)[0])

    def test_svg_external_references_blocked(self):
        for body in (
            '<script/>',
            '<image href="https://example.invalid/"/>',
            '<use href="file:///etc/passwd"/>',
            '<rect fill="url(https://example.invalid/)"/>',
            '<style>@import "bad.css"</style>',
            '<path onload="message()"/>',
            '<foreignObject/>',
            '<rect style="fill:url(&#102;ile:///abc)"/>',
        ):
            with self.subTest(body=body), self.assertRaises(ValueError):
                self.get('test.svg', ('<svg>' + body + '</svg>').encode())
        with self.assertRaises(ValueError):
            self.get('test.svg', b'<!DOCTYPE svg [<!ENTITY e "hi">]><svg>&e;</svg>')

    def test_standalone_png_without_native_tools_or_pillow(self):
        p = self.get('small.png', sample_png())
        with patch.object(preview, 'HELPER', self.cwd / 'missing'), patch.dict(
            preview.sys.modules, {'PIL': None}
        ):
            self.assertEqual(p.render(40, 20, 10, 20)[:2], (40, 15))
            self.assertEqual(p.render(40, 20, 10, 20, zoom=0.5)[:2], (20, 8))

    @unittest.skipUnless(shutil.which('rsvg-convert'), 'requires rsvg-convert')
    def test_static_svg(self):
        p = self.get(
            'test.svg',
            b'<svg xmlns="http://www.w3.org/2000/svg" width="80" height="30">'
            b'<rect width="80" height="30" fill="#cc3300"/></svg>',
        )
        cols, rows, data = p.render(45, 8, 15, 30)
        self.assertTrue(data.startswith(preview.PNG))
        self.assertLessEqual(cols, 45)
        self.assertLessEqual(rows, 8)

    @unittest.skipUnless(preview.HELPER.is_file(), 'build image.c on macOS')
    def test_native_pdf_paging_zoom_and_close(self):
        path = self.cwd / 'example.pdf'
        path.write_bytes(sample_pdf())
        local = Preview(path, self.cwd, None)
        self.addCleanup(local.close)
        self.assertIsNone(local._data)
        opened = local._file
        path.unlink()
        for p in (local, self.get('remote.pdf', sample_pdf())):
            self.assertEqual(p.pages, 2)
            self.assertEqual(p.render(40, 20, 10, 20, page=0)[:2], (40, 10))
            self.assertEqual(p.render(40, 20, 10, 20, page=1)[:2], (20, 20))
            left = p.render(20, 10, 10, 20, zoom=3, pan_x=-1)
            right = p.render(20, 10, 10, 20, zoom=3, pan_x=1)
            self.assertEqual(left[:2], (20, 10))
            self.assertNotEqual(left[2], right[2])
            with self.assertRaises(ValueError):
                p.render(40, 20, 10, 20, page=2)
            p.close()
        self.assertTrue(opened.closed)
        with self.assertRaises(ValueError):
            Preview.from_bytes('invalid.pdf', b'bad pdf', None)

    @unittest.skipUnless(preview.HELPER.is_file(), 'build image.c on macOS')
    def test_native_raster_pan_and_original_inline_api(self):
        png = sample_png()
        self.assertTrue(preview._command([preview.HELPER, '64'], png).startswith(preview.PNG))
        p = self.get('image.png', png)
        self.assertNotEqual(
            p.render(10, 8, 12, 24, zoom=3, pan_x=-1)[2],
            p.render(10, 8, 12, 24, zoom=3, pan_x=1)[2],
        )
        # 4x4 red/green stripes encoded as WebP and JPEG.
        for name, encoded in [
            ('sample.webp', 'UklGRh4AAABXRUJQVlA4TBIAAAAvA8AAAA+w//Mf8x8VWhDR/wA='),
            (
                'sample.jpg',
                '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcv'
                'Jik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9Pjv/2wBDAQoLCw4NDhwQEBw7KCIoOzs7Ozs7Ozs7Ozs7Ozs7Ozs7'
                'Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozv/wAARCAAEAAQDASIAAhEBAxEB/8QAFQABAQAAAAAA'
                'AAAAAAAAAAAAAAL/xAAZEAEAAgMAAAAAAAAAAAAAAAAAAgU0grP/xAAUAQEAAAAAAAAAAAAAAAAAAAAG/8QA'
                'GxEAAgEFAAAAAAAAAAAAAAAAAAEDBTI0gbL/2gAMAwEAAhEDEQA/ALqMaWnOAABLewDW8+TXKP/Z',
            ),
        ]:
            with self.subTest(name=name):
                p = self.get(name, base64.b64decode(encoded))
                self.assertTrue(p.render(10, 8, 12, 24)[2].startswith(preview.PNG))


if __name__ == '__main__':
    unittest.main()
