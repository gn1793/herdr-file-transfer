import os
import itertools
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch
import demo, graphics, install, viewer
from source_tests import rollout, message, line
from source import LogSource, Snapshot


class Tests(unittest.TestCase):
    def setUp(self):
        self.output = []
        self.dims = (96, 40, 17, 34)
        for p in [
            patch('viewer.size', lambda: self.dims),
            patch('viewer.write', self.output.append),
            patch('viewer.copy'),
        ]:
            v = p.start()
            self.addCleanup(p.stop)
        self.copy = v

    def open(self, mode):
        src = demo.demo(mode) if type(mode) == str else mode
        self.v = v = viewer.View(src)
        self.addCleanup(v.close)
        v.renderer.formula = Mock(return_value=(12, 3, b'synthetic-graphic'))
        v.poll()
        v.draw()
        return v

    def test_hotkeys(self):
        v = self.open('math')
        self.assertIn('READ ONLY', self.output[-1])
        self.assertIn('a=T,', self.output[-1])
        self.assertEqual(v.renderer.formula.call_count, 6)
        v.key('C')
        self.copy.assert_called_once_with(demo.EQUATIONS[0])
        v.key(']')
        v.draw()
        self.assertNotIn('\033[2K', self.output[-1])
        v.key('c')
        self.copy.assert_called_with(demo.EQUATIONS[1])
        v.key('y')
        self.assertIn(demo.EQUATIONS[0], self.copy.call_args[0][0])
        v.key('l')
        v.draw()
        self.assertIn(r'\frac', self.output[-1])
        self.assertEqual(self.output[-1].count('d=I,'), 6)
        self.assertFalse(v.active)
        self.assertTrue(v.key('q'))
        self.assertTrue(v.key('\033'))

    def test_scroll(self):
        v = self.open('scroll')
        self.assertLess(v.renderer.formula.call_count, 9)
        old = dict(v.active)
        v.key('k')
        v.draw()
        self.assertNotEqual(v.active, old)
        self.assertIn('a=p,', self.output[-1])
        self.assertLess(self.output[-1].count('a=T,'), 3)
        for i in range(100):
            v.key('k')
            v.draw()
            self.assertLessEqual(len(v.images), 22)
        v.key('G')
        v.draw()
        self.assertTrue(v.follow)

    def test_search_tools(self):
        v = self.open('normal')
        self.assertNotIn('1,200', self.output[-1])
        for key in '/samples\r':
            v.key(key)
        v.draw()
        self.assertIn('1,200', self.output[-1])
        self.assertTrue(v.tools)
        self.assertEqual(v.hit, 1)
        v.key('t')
        v.draw()
        self.assertFalse(v.tools)
        v.key('/')
        v.key('q')
        self.assertEqual(v.search, 'q')
        v.key('\033')
        self.assertIsNone(v.search)
        v.key('y')
        self.copy.assert_called_once()

    def test_resize(self):
        v = self.open('math')
        v.key('+')
        v.draw()
        self.assertIn('d=I,', self.output[-1])
        self.assertEqual(v.zoom, 1.2)
        self.dims = (60, 20, 12, 24)
        v.resize()
        v.draw()
        self.assertEqual(v.width, 54)
        self.assertIn('d=I,', self.output[-1])
        self.dims = (9, 8, 0, 0)
        v.resize()
        v.draw()
        self.assertFalse(v.active)
        self.dims = (100, 60, 18, 36)
        v.resize()
        v.draw()
        self.assertTrue(v.active)

    def test_live_and_paging(self):
        with tempfile.TemporaryDirectory() as d:
            path = rollout(Path(d), initial='first marker')
            with path.open('ab') as f:
                data = line(message('echo ' * 90))
                f.write(data * 3000)
            v = self.open(LogSource(path, title='test'))
            self.assertLess(len(v.messages), 600)
            for key in '/first marker\r':
                v.key(key)
            v.draw()
            self.assertIn('first marker', self.output[-1])
            self.assertLessEqual(len(v.messages.hot), 3)
            top = v.top
            with path.open('ab') as f:
                f.write(line(message('new value')))
            v.poll()
            v.draw()
            self.assertEqual(v.top, top)
            v.key('G')
            v.draw()
            self.assertIn('new value', self.output[-1])
            self.assertLess(len(v.messages), 600)

    def long_transcript(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        path = rollout(Path(tmp.name), initial='very first marker')
        with path.open('ab') as f:
            f.write(line(message('unseen middle ' * 25)) * 3200)
            f.write(line(message('very last marker')))
        return path

    def test_single_home_and_end(self):
        path = self.long_transcript()
        v = self.open(LogSource(path))
        self.assertIn('세션 기록', v.prev[2])
        self.assertIn('g/G 처음·끝', v.prev[v.h - 1])
        self.assertIn('↑ 이전', self.output[-1])
        self.assertIn('very last marker', self.output[-1])
        self.assertLess(len(v.messages), 600)
        self.assertEqual(list(viewer.parse('\033[H\033OH\033[1~\033[7~')), ['g'] * 4)
        self.assertEqual(list(viewer.parse('\033[F\033OF\033[4~\033[8~')), ['G'] * 4)
        with patch('viewer.layout', wraps=viewer.layout) as layout:
            v.key('g')
            while v.seeking:
                self.assertLessEqual(len(v.messages.hot), 3)
                v.seek_beginning()
            v.draw()
            self.assertLess(layout.call_count, 40)
        self.assertEqual(v.top, (v.start, 0))
        self.assertTrue(v.done)
        self.assertIn('very first marker', self.output[-1])
        self.assertIn('처음', self.output[-1])
        self.assertGreater(len(v.messages.pages), 4)
        self.assertLessEqual(len(v.messages.hot), 3)
        v.key('j')
        v.draw()
        self.assertIn('↑ 이전', self.output[-1])
        with path.open('ab') as f:
            f.write(line(message('live update')))
        v.poll()
        v.key('G')
        v.draw()
        self.assertIn('live update', self.output[-1])
        self.assertTrue(v.follow)
        self.assertLess(len(v.messages), 600)

    def test_screen_only_never_claims_start_of_session(self):
        src = Snapshot('Local', 'Codex', {}, {}, None)
        src.poll = lambda: [('assistant', '화면에 보이는 내용')]
        v = self.open(src)
        v.key('g')
        v.draw()
        self.assertIn('화면만 보기 · 세션 기록 미확인', v.prev[2])
        self.assertNotIn('처음', v.prev[2])
        self.assertNotIn('↑ 이전', v.prev[2])

    def test_cancel_home_while_paging(self):
        v = self.open(LogSource(self.long_transcript()))
        with patch('viewer.time.monotonic', side_effect=itertools.count()):
            v.key('g')
        self.assertTrue(v.seeking)
        v.draw()
        self.assertIn('이동 중', self.output[-1])
        v.key('G')
        v.draw()
        self.assertFalse(v.seeking)
        self.assertTrue(v.follow)
        self.assertIn('very last marker', ''.join(v.prev.values()))
        self.assertEqual(v.start, 0)

    def test_mathjax_requires_a_complete_local_installation(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {'HRV_MATHJAX': ''}):
            root = Path(tmp)
            with patch.object(graphics, 'ROOT', root):
                with self.assertRaises(RuntimeError):
                    graphics.engine()
                es5 = root / 'node_modules/mathjax/es5'
                parts = [es5 / (name + '.js') for name in graphics.MODULES]
                for f in parts:
                    f.parent.mkdir(parents=True, exist_ok=True)
                    f.touch()
                self.assertEqual(graphics.engine()[-len(parts) :], parts)
                os.environ['HRV_MATHJAX'] = 'relative/path'
                with self.assertRaises(RuntimeError):
                    graphics.engine()
                os.environ['HRV_MATHJAX'] = str(es5)
                self.assertEqual(graphics.engine()[-len(parts) :], parts)
                parts[-1].unlink()
                with self.assertRaises(RuntimeError):
                    graphics.engine()

    def test_demo_does_not_open_an_external_log(self):
        with patch.dict(os.environ, {'HRV_BENCH_LOG': '/nonexistent/example.jsonl'}):
            self.assertIsInstance(demo.demo('large'), demo.Demo)

    def test_long_equation(self):
        wrapped = graphics.multiline(r'y=\frac{a+b}{x}+c+d', 2)
        self.assertIn(r'\frac{a+b}{x}', wrapped)
        self.assertIn(r'\begin{aligned}', wrapped)
        self.assertIsNone(graphics.multiline(r'\begin{matrix}a+b\end{matrix}', 2))
        self.assertIsNone(graphics.multiline(r'\frac{a+b}{x}', 2))

    def test_mouse(self):
        self.assertEqual(
            list(viewer.parse('\033[<64;5;6M\033[<0;3;7M\033[<0;3;7m\033[B')),
            ['wheelup:5:6', 'click:3:7', 'j'],
        )

    def test_final_and_full_records(self):
        with tempfile.TemporaryDirectory() as d:
            path = rollout(Path(d))
            with path.open('ab') as f:
                f.write(
                    line(
                        dict(
                            type='event_msg',
                            payload=dict(
                                type='item_completed',
                                item=dict(
                                    type='UserMessage', content=[dict(type='text', text='request')]
                                ),
                            ),
                        )
                    )
                )
                f.write(
                    line(
                        dict(
                            type='response_item',
                            payload=dict(
                                type='function_call', name='exec', arguments='secret detail'
                            ),
                        )
                    )
                )
                f.write(
                    line(
                        dict(
                            type='event_msg',
                            payload=dict(type='task_complete', last_agent_message='done!'),
                        )
                    )
                )
            v = self.open(LogSource(path))
            self.assertIn('request', self.output[-1])
            self.assertIn('done!', self.output[-1])
            self.assertNotIn('exec', self.output[-1])
            for k in '/secret\r':
                v.key(k)
            self.assertIsNone(v.hit)
            v.key('T')
            v.draw()
            self.assertIn('exec', self.output[-1])
            self.assertIn('전체 기록', v.prev[2])
            v.key('t')
            v.draw()
            self.assertIn('secret detail', self.output[-1])
            v.key('T')
            v.draw()
            self.assertNotIn('exec', ''.join(v.prev.values()))
            self.assertFalse(v.tools)
            self.assertFalse(v.query)
            self.assertEqual(v.end, 2)

    def files(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        (root / 'table.csv').write_text(
            'item,value\n' + ''.join(f'row{i},{i}\n' for i in range(90))
        )
        (root / 'notes.txt').write_text('notes here\n')
        path = rollout(root, initial='[sample](table.csv)\n[notes](notes.txt)\n' + '본문\n' * 4)
        src = LogSource(path)
        src.cwd = str(root)
        return self.open(src)

    def click_ref(self, v, ref):
        y, (_, x, _) = next((y, hit) for y, hit in v.targets.items() if v.attachment(hit[0]) == ref)
        v.key(f'click:{x}:{y}')
        v.draw()

    def test_click_switch_and_close(self):
        v = self.files()
        old = v.top
        self.click_ref(v, 'table.csv')
        self.assertIn('item', ''.join(v.side_prev.values()))
        self.assertTrue(v.sidebar.focused)
        self.assertLess(v.width, 55)
        v.key('wheeldown:90:8')
        v.draw()
        self.assertEqual(v.sidebar.offset, 3)
        self.assertIn('item', ''.join(v.side_prev.values()))
        v.key('wheelup:5:8')
        self.assertFalse(v.sidebar.focused)
        self.assertEqual(v.sidebar.offset, 3)
        v.draw()
        self.click_ref(v, 'notes.txt')
        self.assertIn('notes here', ''.join(v.side_prev.values()))
        self.assertNotIn('row3', ''.join(v.side_prev.values()))
        v.key('click:93:3')
        v.draw()
        self.assertIsNone(v.sidebar)
        self.assertFalse(v.side_prev)
        self.assertEqual(v.width, 90)
        self.assertEqual(v.top, old)

    def test_tab_resize_and_esc(self):
        v = self.files()
        v.key('\t')
        v.key('\r')
        v.draw()
        self.assertIsNotNone(v.sidebar)
        old = v.divider
        v.key('>')
        v.draw()
        self.assertGreater(v.divider, old)
        v.key('\t')
        self.assertFalse(v.sidebar.focused)
        v.key('\t')
        self.assertTrue(v.sidebar.focused)
        self.dims = (48, 22, 17, 34)
        v.resize()
        v.draw()
        self.assertEqual(v.divider, 1)
        self.assertFalse(v.visible)
        self.assertFalse(v.key('\033'))
        v.draw()
        self.assertTrue(v.visible)
        self.assertTrue(v.key('\033'))

    def test_retained_side_image(self):
        v = self.files()
        file = Mock(kind='pdf', title='report.pdf', pages=3)
        file.render.side_effect = lambda *a: (12, 20, b'graphic' + bytes([a[4]]))
        with patch('viewer.open_attachment', return_value=file):
            self.click_ref(v, 'table.csv')
        self.assertIn('a=T,', self.output[-1])
        v.key('wheelup:6:9')
        v.draw()
        self.assertNotIn('a=T,', self.output[-1])
        self.assertNotIn('d=I,', self.output[-1])
        self.assertEqual(file.render.call_count, 1)
        v.key('\t')
        v.key(']')
        v.draw()
        self.assertEqual(v.sidebar.page, 1)
        self.assertIn('d=I,', self.output[-1])
        v.key('\033')
        v.draw()
        self.assertIn('d=I,', self.output[-1])
        self.assertFalse(v.active)
        file.close.assert_called_once()

    def test_remote_file_no_local_fallback(self):
        from source import Remote
        import sys, subprocess
        from source_tests import SID

        orig = subprocess.Popen

        def runner(cmd, **kwargs):
            return orig([sys.executable] + cmd[5:], **kwargs)

        with tempfile.TemporaryDirectory() as d, patch.dict(
            os.environ, {'CODEX_HOME': str(Path(d) / '.codex')}
        ), patch('source.subprocess.Popen', runner):
            root = Path(d)
            path = rollout(root)
            work = root / 'work'
            work.mkdir()
            (work / 'remote.csv').write_text('key,value\n')
            (work / 'outside.csv').symlink_to(path)
            path.write_bytes(
                line(dict(type='session_meta', payload=dict(id=SID, cwd=str(work))))
                + line(message('[table](remote.csv)'))
            )
            src = Remote('docker', 'c', {'agent': 'codex', 'id': SID}, 'c')
            v = self.open(src)
            self.click_ref(v, 'remote.csv')
            self.assertIn('key', ''.join(v.side_prev.values()))
            for ref in ['outside.csv', '../other.txt', 'file://host/x.txt', '/etc/hosts']:
                with self.assertRaises(ValueError):
                    src.read_attachment(ref)
            self.assertEqual(src.poll(), [])

    def test_scope(self):
        with self.assertRaises(ValueError):
            graphics.Renderer().image('https://example.org/file', 40, 20, 9, 16, 1, '/tmp')
        with self.assertRaises(ValueError):
            graphics.Renderer().image('/etc/hosts', 40, 20, 9, 16, 1, '/tmp')

    def test_installer_selects_only_the_viewer(self):
        with patch('sys.argv', ['install.py', '--no-reload']), patch.object(
            install.subprocess, 'call', return_value=0
        ) as call:
            self.assertEqual(install.main(), 0)
            self.assertEqual(call.call_args.args[0][2:], ['install', 'rich-viewer', '--no-reload'])


if __name__ == '__main__':
    unittest.main()
