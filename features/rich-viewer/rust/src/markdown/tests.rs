use super::*;

fn visible(text: &str, width: usize) -> Vec<String> {
    layout("assistant", text, width)
        .into_iter()
        .filter_map(|b| match b {
            Block::Line(s) => Some(plain(&s)),
            _ => None,
        })
        .collect()
}

#[test]
fn styles_and_links() {
    let text = "# 결과\n**83.1%** [link](a_(b)) *ok* ~~cancel~~ `foo_bar` result_id";
    assert_eq!(
        visible(text, 70),
        ["결과", "83.1% link ok cancel foo_bar result_id"]
    );
    let rows = layout("assistant", text, 70);
    assert!(matches!(&rows[0],Block::Line(x) if x.contains(HEADING)));
    assert!(
        matches!(&rows[1],Block::Line(x) if x.contains(EMPH) && x.contains(LINK) && x.contains(CODE))
    );
    assert_eq!(
        visible("> first second\n1. blue green", 8),
        ["│ first", "  second", "1. blue", "   green"]
    );
}

#[test]
fn cell_widths_and_right_alignment() {
    for (word, w) in [
        ("한글", 4),
        ("e\u{301}", 1),
        ("👨‍👩‍👧‍👦", 2),
        ("🧑🏾‍🔬", 2),
        ("🥨", 2),
        ("1️⃣", 2),
        ("🇰🇷🇺🇸", 4),
        ("👋🏻", 2),
    ] {
        assert_eq!(cells(&format!("{SKY}{word}{RESET}")), w, "{word}");
    }
    assert_eq!(visible("한글👨‍👩‍👧‍👦👋🏻", 4), ["한글", "👨‍👩‍👧‍👦👋🏻"]);
    for row in layout("user", "어떤 게 좋아요?\n\n- 사과\n- 배", 11) {
        if let Block::Line(x) = row {
            if !x.is_empty() {
                assert!(x.contains(SKY));
                assert_eq!(cells(&x), 11);
            }
        }
    }
}

#[test]
fn math() {
    let s = r"적분 \(\int_0^1 x^{2} dx\) 결과 $\frac13$
$$\sum_i x_i$$
\[
\begin{pmatrix}1 & 2 \\ 3 & 4\end{pmatrix}
\] 이후
~~~math
$$x$$
~~~
\begin{aligned}x&=y\\a&=b\end{aligned}";
    assert_eq!(visible(s, 70), ["적분", "결과", "이후"]);
    let formulas = layout("assistant", s, 70)
        .into_iter()
        .filter_map(|b| match b {
            Block::Math(tex) => Some(tex),
            _ => None,
        })
        .collect::<Vec<_>>();
    assert_eq!(
        formulas,
        [
            r"\int_0^1 x^{2} dx",
            r"\frac13",
            r"\sum_i x_i",
            "\n\\begin{pmatrix}1 & 2 \\\\ 3 & 4\\end{pmatrix}\n",
            "x",
            r"\begin{aligned}x&=y\\a&=b\end{aligned}"
        ]
    );
    let bad = concat!(
        r"\$3 and $5 or $10 and `$x$` and $y$ ",
        "\n\\[ no close\n```sh\necho $FOO $BAR\n```",
    );
    assert_eq!(
        layout("assistant", bad, 70)
            .into_iter()
            .filter(|b| matches!(b, Block::Math(_)))
            .collect::<Vec<_>>(),
        [Block::Math("y".into())]
    );
}

#[test]
fn syntax_and_wrapped_code() {
    let source = "def f():\n    return \"값\" + 21  # comment";
    let block = format!("```python\n{source}\n```");
    assert_eq!(
        visible(&block, 70),
        ["python", "def f():", "    return \"값\" + 21  # comment"]
    );
    let joined: String = layout("assistant", &block, 9)
        .into_iter()
        .map(|row| match row {
            Block::Line(x) => x,
            _ => panic!("unexpected non-text code"),
        })
        .collect();
    for style in [KEYWORD, FUNC, STRING, NUMBER, MUTED] {
        assert!(joined.contains(style));
    }
    assert_eq!(
        plain(&joined),
        "python".to_owned() + &source.replace('\n', "")
    );
    assert!(syntax("let active = true; // check", "rust").contains(MUTED));
}

#[test]
fn table() {
    let s = r"| 이름 | 메모 | 값 |
|---|:---:|---|
| 한글 | a\|b | 1234.5 |
| abc | `a|b` | **1%** |";
    let rows = visible(s, 70);
    assert_eq!(rows.len(), 4);
    assert!(rows.iter().all(|s| cells(s) == cells(&rows[0])));
    assert!(rows[1].chars().all(|c| c == '─'));
    assert!(rows[2].contains("a|b"));
    assert!(rows[3].ends_with("    1%"));
    let styled = layout("assistant", s, 70);
    assert!(matches!(&styled[0], Block::Line(x) if x.contains(MUTED)));
    assert!(matches!(&styled[3], Block::Line(x) if x.contains(EMPH)));
    for width in [1, 8, 19, 22, 64] {
        let lines = visible(s, width);
        assert!(lines.iter().all(|s| cells(s) <= width));
        assert!(lines.join("").replace(' ', "").contains("1234.5"));
    }
}

fn file(name: &str, uri: &str) -> Block {
    Block::File(name.into(), uri.into())
}

#[test]
fn attachments_and_images() {
    let s = "[보고서](<./결과 (2).PDF>) [표](sandbox:/mnt/data/table.csv)\n\
           [원본](file:///work/raw%20data.tsv \"자료\")\n\
           `src/app.py:12`와 graph.png를 비교해 줘.\n\
           [코드](src/app.py#L2)";
    for role in ["user", "assistant"] {
        let files = layout(role, s, 9)
            .into_iter()
            .filter(|x| matches!(x, Block::File(..)))
            .collect::<Vec<_>>();
        assert_eq!(
            files,
            [
                file("결과 (2).PDF", "./결과 (2).PDF"),
                file("table.csv", "sandbox:/mnt/data/table.csv"),
                file("raw data.tsv", "file:///work/raw%20data.tsv"),
                file("app.py", "src/app.py"),
                file("graph.png", "graph.png")
            ]
        );
    }
    assert_eq!(
        layout(
            "assistant",
            r#"![A](<./two words.png>) ![B](path_(1).jpg "test") ![](data:image/png;base64,AAAA)"#,
            11
        ),
        [
            Block::Image("./two words.png".into()),
            Block::Image("path_(1).jpg".into()),
            Block::Image("data:image/png;base64,AAAA".into())
        ]
    );
    assert_eq!(
        layout("assistant", "[Graph](figure.png)\n![A](./figure.png)", 10),
        [Block::Image("./figure.png".into())]
    );
    assert_eq!(
        layout("user", r#"<file name="Document" path="/work/a.pdf">"#, 20),
        [file("a.pdf", "/work/a.pdf")]
    );
    assert_eq!(
        layout(
            "user",
            r#""데이터 파일.csv"
<image name="img" path="./pic.jpg"></image>"#,
            10
        ),
        [
            file("데이터 파일.csv", "데이터 파일.csv"),
            Block::Image("./pic.jpg".into())
        ]
    );
    assert_eq!(
        layout(
            "assistant",
            "| File | Size |\n|---|---|\n| [click](data.json) | 10 |",
            60
        )
        .last(),
        Some(&file("data.json", "data.json"))
    );
}

#[test]
fn non_attachments() {
    let s = r"https://example.org/a.txt [private.csv](https://host/private.csv)
ftp://host/remote.png //host/b.pdf [host](file://host/c.pdf)
```sh
cat data.tsv
```
`cat ./secret.png` `cat log.txt`
$figure.pdf$ *.txt .csv [oops](file:///work/a%1b%5D52%3B.csv)";
    for (role, text) in [
        ("assistant", s),
        ("preview", "tool.png"),
        ("tool", "tool.png"),
    ] {
        assert!(!layout(role, text, 60)
            .iter()
            .any(|b| matches!(b, Block::File(..))));
    }
}

#[test]
fn terminal_controls_removed() {
    let attack = "\x1b[2J\x1b]52;c;AAAA\x07\u{9b}\x1b_Ga=d;\x1b\\\u{202e}\x1b[31m";
    assert_eq!(plain(attack), "");
    assert_eq!(visible(&format!("A{attack}B"), 20), ["AB"]);
    assert_eq!(
        plain(&syntax(&format!("let {attack}x = 1"), "rust")),
        "let x = 1"
    );
}

#[test]
fn narrow_width_invariants() {
    let mut rng = 12345usize;
    let alphabet: Vec<_> = "한가b타-_* |$1.[]()~<>👋🏻 \n\t#😀".chars().collect();
    for width in [1, 2, 3, 5, 10, 22, 45, 100] {
        for _ in 0..36 {
            let input: String = (0..120)
                .map(|_| {
                    rng = rng.wrapping_mul(1664525).wrapping_add(1013904223);
                    alphabet[(rng >> 8) % alphabet.len()]
                })
                .collect();
            for role in ["user", "assistant"] {
                for b in layout(role, &input, width) {
                    if let Block::Line(line) = b {
                        assert!(cells(&line) <= width, "{width} {line:?} {input:?}");
                    }
                }
            }
        }
    }
}
