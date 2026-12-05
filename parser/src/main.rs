// dc_replay extract <replay> <match id>   one JSON line per match
// dc_replay probe <replay>                 dump Dark Carnival entities and fields once a minute
mod extract;
mod scan;

use source2_demo::prelude::*;
use std::collections::BTreeSet;
use std::fmt::Write as _;
use std::io::Read;

const TICKS_PER_MINUTE: u32 = 30 * 60;

fn read_replay(path: &str) -> anyhow::Result<Vec<u8>> {
    let raw = std::fs::read(path)?;
    // Valve's replay URLs end in .dem.bz2, but the files have been zstd since late 2026
    if raw.starts_with(&[0x28, 0xb5, 0x2f, 0xfd]) {
        // some files have a damaged block near the end; keep whatever decoded before it
        let mut out = Vec::with_capacity(raw.len() * 4);
        let mut dec = zstd::stream::read::Decoder::new(&raw[..])?;
        let mut buf = vec![0u8; 1 << 20];
        loop {
            match dec.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => out.extend_from_slice(&buf[..n]),
                Err(err) => {
                    eprintln!("zstd stopped after {} bytes: {}", out.len(), err);
                    break;
                }
            }
        }
        Ok(out)
    } else if raw.starts_with(b"BZh") {
        let mut out = Vec::with_capacity(raw.len() * 4);
        bzip2::read::BzDecoder::new(&raw[..]).read_to_end(&mut out)?;
        Ok(out)
    } else {
        Ok(raw)
    }
}

fn dark_carnival_class(class: &str) -> bool {
    class.contains("DarkCarnival")
        || class.contains("Affix")
        || class.contains("dark_carnival")
        || class == "CDOTAGamerulesProxy"
}

#[derive(Default)]
struct Probe {
    log: String,
    seen: BTreeSet<String>,
}

impl Probe {
    fn dump(&mut self, ctx: &Context, everything: bool) {
        let _ = writeln!(self.log, "######## tick {} (min {})", ctx.tick(), ctx.tick() / TICKS_PER_MINUTE);
        for e in ctx.entities().iter() {
            let class = e.class().name();
            let hero = class.starts_with("CDOTA_Unit_Hero_");
            if !dark_carnival_class(class) && !(everything && (hero || class.starts_with("CDOTA_PlayerResource"))) {
                continue;
            }
            self.seen.insert(class.to_string());
            let _ = writeln!(self.log, "== {} #{}", class, e.index());
            for f in e.fields() {
                if let Some(v) = f.value {
                    let _ = writeln!(self.log, "  {} = {:?}", f.name, v);
                }
            }
        }
    }
}

#[observer]
#[uses_entities]
#[uses_string_tables]
impl Probe {
    #[on_tick_end]
    fn tick(&mut self, ctx: &Context) -> ObserverResult {
        if ctx.tick() % TICKS_PER_MINUTE == 0 {
            // heroes and player data only every ten minutes
            let everything = ctx.tick() % (TICKS_PER_MINUTE * 10) == 0;
            self.dump(ctx, everything);
        }
        Ok(())
    }

    #[on_stop]
    fn stop(&mut self, ctx: &Context) -> ObserverResult {
        self.dump(ctx, true);
        Ok(())
    }
}

fn probe(path: &str) -> anyhow::Result<()> {
    let bytes = read_replay(path)?;
    let started = std::time::Instant::now();
    let mut parser = Parser::new(&bytes)?;
    let probe = parser.register_observer::<Probe>();
    parser.run_to_end()?;
    println!("info: {:?}", parser.replay_info());
    let p = probe.borrow();
    println!("dark carnival classes with entities: {:?}", p.seen);
    print!("{}", p.log);
    eprintln!("parsed in {:.2?}", started.elapsed());
    Ok(())
}

fn scan(path: &str) -> anyhow::Result<()> {
    let bytes = read_replay(path)?;
    let mut parser = Parser::new(&bytes)?;
    let scan = parser.register_observer::<scan::Scan>();
    parser.run_to_end()?;
    print!("{}", scan.borrow().log);
    Ok(())
}

fn extract(path: &str, match_id: &str) -> anyhow::Result<()> {
    let bytes = read_replay(path)?;
    let mut parser = Parser::new(&bytes)?;
    let ex = parser.register_observer::<extract::Extract>();
    parser.run_to_end()?;
    let line = ex.borrow().finish(match_id, parser.replay_info());
    println!("{}", serde_json::to_string(&line)?);
    Ok(())
}

fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().collect();
    match (args.get(1).map(String::as_str), args.get(2)) {
        (Some("probe"), Some(path)) => probe(path),
        (Some("extract"), Some(path)) => extract(path, args.get(3).map(String::as_str).unwrap_or("0")),
        (Some("scan"), Some(path)) => scan(path),
        _ => anyhow::bail!("usage: dc_replay probe|extract|scan <replay.dem[.bz2]> [match id]"),
    }
}
