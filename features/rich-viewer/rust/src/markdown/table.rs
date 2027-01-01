use super::*;

fn columns(line: &str) -> Vec<&str> {
    let line = line.trim();
    let mut parts = Vec::new();
    let line = line.strip_prefix('|').unwrap_or(line);
    let mut start = 0;
    for m in re!(r"`[^`]+`|\\\||\|").find_iter(line) {
        if m.as_str() != "|" {
            continue;
        }
        let end = m.start();
        parts.push(line[start..end].trim());
        start = end + 1;
    }
    if start < line.len() {
        parts.push(line[start..].trim());
    }
    parts
}

pub(super) fn render(view: &mut Layout, lines: &[&str]) -> Option<usize> {
    if lines.len() < 2 || !lines[0].contains('|') || !lines[1].contains('-') {
        return None;
    }
    let spec = columns(lines[1]);
    let n = spec.len();
    if n == 0 || n > 256 || !spec.iter().all(|s| re!(r"^:?-+:?$").is_match(s)) {
        return None;
    }
    let header = columns(lines[0]);
    if header.len() != n {
        return None;
    }
    let mut rows = vec![header];
    let mut consumed = 2;
    for &line in &lines[2..] {
        // Bound sparse tables and repeated headers. Extra rows remain ordinary prose.
        if !line.contains('|') || consumed * n > 64_000 || consumed * lines[0].len() > 2_000_000 {
            break;
        }
        let mut row = columns(line);
        if row.len() > n {
            break;
        }
        row.resize(n, "");
        rows.push(row);
        consumed += 1;
    }

    if view.width < n * 4 + (n - 1) * 2 {
        // Stack names and values rather than dropping cells on narrow terminals.
        for row in rows.iter().skip(usize::from(rows.len() > 1)) {
            for (header, value) in rows[0].iter().zip(row) {
                let mut runs = inline::runs(header, MUTED);
                if rows.len() > 1 {
                    runs.push(span(MUTED, "  "));
                    runs.extend(inline::runs(value, view.color));
                }
                for line in wrap(&runs, view.width, false) {
                    view.line(line);
                }
            }
            view.line(String::new());
        }
    } else {
        draw(view, &rows, &spec);
    }
    if let Some(files) = &mut view.attachments {
        for text in rows.iter().flatten() {
            let _ = files.extract(text, &mut view.blocks);
        }
    }
    Some(consumed)
}

fn draw(view: &mut Layout, rows: &[Vec<&str>], spec: &[&str]) {
    let n = spec.len();
    let mut natural = vec![1; n];
    let mut numeric = vec![false; n];
    let number = re!(r"^[+−-]?[$₩€£¥]?\d[\d.,]*(?:[eE][+-]?\d+)?(?: *[%\w/µ°]+)?$");
    for (i, row) in rows.iter().enumerate() {
        for (col, text) in row.iter().enumerate() {
            let shown: String = inline::runs(text, view.color)
                .iter()
                .map(|s| s.text)
                .collect();
            natural[col] = natural[col].max(shown.width());
            if i > 0 && number.is_match(&shown) {
                numeric[col] = true;
            }
        }
    }

    // Use spare width for separation. For long content shrink only wide columns.
    let extra = view.width.saturating_sub(natural.iter().sum());
    let gap = (extra / (n - 1).max(1)).clamp(2, 10);
    let mut remaining = view.width - gap * (n - 1);
    let mut order: Vec<_> = (0..n).collect();
    order.sort_by_key(|i| natural[*i]);
    let mut widths = vec![0; n];
    for (rank, col) in order.into_iter().enumerate() {
        widths[col] = natural[col].min(remaining / (n - rank));
        remaining -= widths[col];
    }
    let separator = " ".repeat(gap);
    let total = widths.iter().sum::<usize>() + gap * (n - 1);
    for (i, row) in rows.iter().enumerate() {
        let style = if i == 0 { MUTED } else { view.color };
        let columns: Vec<_> = row
            .iter()
            .zip(&widths)
            .map(|(txt, &w)| wrap(&inline::runs(txt, style), w, false))
            .collect();
        let height = columns.iter().map(Vec::len).max().unwrap_or(1).max(1);
        for sub in 0..height {
            let mut line = String::new();
            for col in 0..n {
                if col != 0 {
                    line.push_str(&separator);
                }
                let value = columns[col].get(sub).map_or("", String::as_str);
                let pad = widths[col].saturating_sub(cells(value));
                let mode = spec[col];
                let left = if mode.starts_with(':') && mode.ends_with(':') {
                    pad / 2
                } else if mode.ends_with(':') || numeric[col] && !mode.starts_with(':') {
                    pad
                } else {
                    0
                };
                line.push_str(&" ".repeat(left));
                line.push_str(value);
                line.push_str(&" ".repeat(pad - left));
            }
            view.line(line);
        }
        if i == 0 {
            view.line(format!("{RULE}{}{RESET}", "─".repeat(total)));
        }
    }
}
