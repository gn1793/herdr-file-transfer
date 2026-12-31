import random
import unittest

from markdown_view import (
    EMPH, HEADING, KEYWORD, LINK, MUTED, NUMBER, RESET, SKY, STRING, cells, layout, plain,
)


def visible(text, width=72, role='assistant'):
    return [plain(line) for kind, line in layout(role, text, width) if kind == 'line']


def equations(text):
    return [body for kind, body in layout('assistant', text, 72) if kind == 'math']


class MarkdownTests(unittest.TestCase):
    def test_inline(self):
        source = '# 결과\n**83.1%** [link](a_(b)) *ok* ~~cancel~~ `foo_bar` result_id'
        self.assertEqual(visible(source), ['결과', '83.1% link ok cancel foo_bar result_id'])
        header, body = layout('assistant', source, 72)
        self.assertIn(HEADING, header[1])
        self.assertIn(EMPH, body[1])
        self.assertIn(LINK, body[1])

    def test_width(self):
        for word, expected in [('한글', 4), ('e\u0301', 1), ('👨‍👩‍👧‍👦', 2), ('🧑🏾‍🔬', 2),
                               ('🥨', 2), ('1️⃣', 2), ('👋🏻', 2), ('🇰🇷🇺🇸', 4)]:
            self.assertEqual(cells(SKY + word + RESET), expected)
        self.assertEqual(visible('한글👨‍👩‍👧‍👦👋🏻🇰🇷', 4), ['한글', '👨‍👩‍👧‍👦👋🏻', '🇰🇷'])

    def test_user(self):
        rows = layout('user', '어떤 게 좋아요?\n\n- 사과\n- 배', 11)
        for kind, value in rows:
            if value:
                self.assertIn(SKY, value)
                self.assertEqual(cells(value), 11)

    def test_lists_and_quote(self):
        self.assertEqual(visible('> first second\n1. blue green', 8),
                         ['│ first', '  second', '1. blue', '   green'])

    def test_math(self):
        src = (r'적분 \(\int_0^1 x^{2} dx\) 결과 $\frac13$' + '\n'
               + r'$$\sum_i x_i$$' + '\n' + r'\[' + '\n'
               + r'\begin{pmatrix} a & b \\ c & d \end{pmatrix}' + '\n' + r'\] 이후')
        self.assertEqual(equations(src), [r'\int_0^1 x^{2} dx', r'\frac13', r'\sum_i x_i',
                          '\n' + r'\begin{pmatrix} a & b \\ c & d \end{pmatrix}' + '\n'])
        self.assertEqual(visible(src), ['적분', '결과', '이후'])

    def test_math_source(self):
        matrix = '\n'.join([r'\begin{aligned}', r'a&=b\\', r'&=\sqrt{c}', r'\end{aligned}'])
        self.assertEqual(equations(matrix), [matrix])
        self.assertEqual(equations('```latex\n' + matrix + '\n```'), [matrix])
        self.assertEqual(equations('~~~math\n$$x$$\n~~~'), ['x'])

    def test_no_phantom_math(self):
        self.assertEqual(equations(r'\$3 and $5 or $10 and `$x$` and $y$'), ['y'])
        self.assertEqual(equations(r'\[ no close'), [])
        self.assertEqual(equations('```sh\necho $FOO $BAR\n```'), [])
        self.assertEqual(equations(r'`\begin{matrix}a\end{matrix}`'), [])

    def test_image(self):
        text = r'![A](<./two words.png>) ![B](path_(1).jpg "test") ![](data:image/png;base64,AAAA)'
        self.assertEqual(layout('assistant', text, 11),
                         [('image', './two words.png'), ('image', 'path_(1).jpg'),
                          ('image', 'data:image/png;base64,AAAA')])
        self.assertEqual(layout('image', 'a.png', 1), [('image', 'a.png')])

    def test_code(self):
        source = 'def f():\n    return "값" + 21  # comment'
        block = '```python\n' + source + '\n```'
        self.assertEqual(visible(block), ['python'] + source.splitlines())
        joined = ''.join(s for _, s in layout('assistant', block, 9))
        for style in (KEYWORD, STRING, NUMBER, MUTED):
            self.assertIn(style, joined)
        self.assertEqual(plain(joined), 'python' + source.replace('\n', ''))

    def test_table(self):
        table = r'''| 이름 | 메모 | 값 |
|---|:---:|---|
| 한글 | a\|b | 1234.5 |
| abc | `a|b` | **1%** |'''
        rows = visible(table)
        self.assertEqual(len(rows), 4)
        self.assertEqual(len(set(map(cells, rows))), 1)
        self.assertIn('┼', rows[1])
        self.assertIn('a|b', rows[2])
        self.assertTrue(rows[3].endswith('    1%'))
        for width in (8, 19, 22):
            wrapped = visible(table, width)
            self.assertTrue(all(cells(line) <= width for line in wrapped))
            self.assertIn('1234.5', ''.join(wrapped).replace(' ', '').replace('│', ''))

    def test_untrusted(self):
        attack = '\x1b[2J\x1b]52;c;AAAA\a\x9b\x1b_Ga=d;\x1b\\\u202e\udfff'
        for kind, value in layout('assistant', attack + '\n$$' + attack + '$$', 12):
            self.assertNotRegex(plain(value), r'[\x00-\x1f\x7f-\x9f\u202e\udfff]')

    def test_width_invariants(self):
        rng = random.Random(44)
        for width in (1, 2, 3, 5, 10, 22, 45, 100):
            for _ in range(60):
                source = ''.join(rng.choices('한가b타-_* |$1.[]()~<>👋🏻 \n\t#😀', k=120))
                for role in ('user', 'assistant'):
                    for kind, value in layout(role, source, width):
                        if kind == 'line':
                            self.assertLessEqual(cells(value), width, (value, source))


if __name__ == '__main__':
    unittest.main()
