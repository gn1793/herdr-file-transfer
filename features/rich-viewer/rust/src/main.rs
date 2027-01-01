mod app;
mod history;
mod sidebar;
mod terminal;
use app::App;
use history::History;
use hrv::source::Source;
use std::{
    env,
    sync::atomic::Ordering,
    time::{Duration, Instant},
};
use terminal::{Size, Terminal, STOP};
fn run() -> Result<(), String> {
    let mut args = env::args().skip(1);
    let (mut pane, mut machine, mut demo) = (None, None, None);
    while let Some(a) = args.next() {
        let field = match a.as_str() {
            "--pane" => &mut pane,
            "--machine" => &mut machine,
            "--demo" => &mut demo,
            "--help" | "-h" => {
                println!(
                    "Rich Viewer  [--pane ID] [--machine NAME] [--demo normal|math|scroll|large]"
                );
                return Ok(());
            }
            "--version" => {
                println!("Herdr Rich Viewer {} (Rust)", env!("CARGO_PKG_VERSION"));
                return Ok(());
            }
            _ => return Err("지원하지 않는 인수입니다".into()),
        };
        *field = Some(args.next().ok_or("인수 값이 필요합니다")?);
    }
    let mut tty = Terminal::enter().map_err(|e| e.to_string())?;
    let h = if let Some(mode) = demo {
        if !matches!(mode.as_str(), "normal" | "math" | "scroll" | "large") {
            return Err("지원하지 않는 예시".into());
        }
        History::example(&mode)
    } else {
        History::new(Source::open(pane.as_deref(), machine.as_deref()))
    };
    let mut app = App::new(h);
    let mut next = Instant::now();
    let mut dirty = true;
    while !STOP.load(Ordering::Relaxed) {
        let now = Instant::now();
        if now >= next {
            dirty |= app.poll();
            next = now + Duration::from_millis(if app.slow() { 1200 } else { 550 });
        }
        if app.seeking {
            app.step();
            dirty = true
        }
        dirty |= app.resize(Size::read());
        if dirty {
            tty.paint(app.draw()).map_err(|e| e.to_string())?;
            dirty = false
        }
        app.renderer.idle();
        let wait = if app.seeking {
            0
        } else {
            next.saturating_duration_since(Instant::now())
                .as_millis()
                .min(175) as i32
        };
        for k in tty.events(wait).map_err(|e| e.to_string())? {
            dirty = true;
            match app.key(k) {
                Ok(true) => return Ok(()),
                Ok(false) => {}
                Err(e) => app.notice(e),
            }
        }
    }
    Ok(())
}
fn main() {
    if let Err(e) = run() {
        eprintln!("{e}");
        std::process::exit(1)
    }
}
