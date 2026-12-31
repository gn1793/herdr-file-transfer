"""Synthetic test conversations, no reads from or writes to an Agent."""

from source import Base

EQUATIONS = [
    r'x=\frac{-b\pm\sqrt{b^2-4ac}}{2a}',
    r'A=\begin{pmatrix}1 & x_1 & x_1^2 \\ 1 & x_2 & x_2^2 \\ 1 & x_3 & x_3^2\end{pmatrix}',
    r'\int_{-\infty}^{\infty} e^{-x^2}\,dx = \sqrt{\pi}',
    r'\text{평균 오차}=\frac{1}{n}\sum_{i=1}^{n}\left|y_i-\hat{y}_i\right|',
    r'\hat\theta=\underset{\theta\in\mathbb{R}^d}{\arg\min}\left\{\frac1n\sum_{i=1}^n\left(y_i-\theta^\top x_i\right)^2+\lambda\sum_{j=1}^d|\theta_j|\right\}',
    r'\begin{aligned}p(y\mid x)&=\frac{p(x\mid y)p(y)}{p(x)}\\[3pt] p(x)&=\sum_i p(x\mid y_i)p(y_i)\end{aligned}',
]
NORMAL = [
    ('user', '세 모델의 결과를 비교하고 가장 정확한 모델을 알려 줘.'),
    ('tool', 'run_evaluation\n3 models · 1,200 samples'),
    (
        'assistant',
        '## 평가 결과\n**Model B**가 평균 오차 **0.018**로 가장 정확했습니다.\n\n'
        '| 모델 | 평가 건수 | 평균 오차 | 시간 (ms) |\n|:--|--:|--:|--:|\n'
        '| Model A | 400 | 0.062 | 12.4 |\n| Model B | 400 | 0.018 | 18.2 |\n| Model C | 400 | 0.041 | 9.8 |\n\n'
        '### 재현 코드\n~~~python\ndef best_model(scores):\n    return min(scores, key=lambda key: scores[key])\n~~~\n\n'
        '응답 시간을 우선하면 **Model C**도 좋은 선택입니다.',
    ),
]


class Demo(Base):
    def __init__(self, mode):
        super().__init__('Local', 'Codex · DEMO', '모델 평가' if mode == 'normal' else '수식과 한글')
        self.mode = mode

    def poll(self):
        mode, self.mode = self.mode, None
        if not mode:
            return []
        if mode == 'normal':
            return NORMAL
        if mode == 'large':
            return NORMAL * 2000
        if mode == 'scroll':
            return [
                ('assistant', f'### 실험 {i+1}\n$$' + EQUATIONS[i % 6] + '$$\n값을 확인했습니다.')
                for i in range(1000)
            ]
        return [
            ('user', '분수, 행렬, 적분과 한글 수식의 출력을 비교해 줘.'),
            ('tool', 'verify_equations\n6 formulas'),
            (
                'assistant',
                '## 수식 미리보기\n'
                + '\n'.join('$$' + s + '$$' for s in EQUATIONS)
                + '\n**L** 원문 보기   ·   **C** 선택한 수식 복사',
            ),
        ]


def demo(mode):
    return Demo(mode)
