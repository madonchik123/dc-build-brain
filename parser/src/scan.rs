// what a replay holds about each hero right after it spawns: abilities, items, modifiers,
// string tables and game events. Used to look for traces of the pre-run upgrades.
use source2_demo::prelude::*;
use source2_demo::proto::{CDotaModifierBuffTableEntry, Message};
use std::collections::BTreeMap;
use std::fmt::Write;

const NO_HANDLE: u32 = 16777215;

fn get_i64(e: &Entity, name: &str) -> Option<i64> {
    match e.get_property(name).ok()? {
        FieldValue::Signed8(x) => Some(*x as i64),
        FieldValue::Signed16(x) => Some(*x as i64),
        FieldValue::Signed32(x) => Some(*x as i64),
        FieldValue::Signed64(x) => Some(*x),
        FieldValue::Unsigned8(x) => Some(*x as i64),
        FieldValue::Unsigned16(x) => Some(*x as i64),
        FieldValue::Unsigned32(x) => Some(*x as i64),
        FieldValue::Unsigned64(x) => Some(*x as i64),
        FieldValue::Boolean(x) => Some(*x as i64),
        _ => None,
    }
}

fn by_handle<'a>(ctx: &'a Context, handle: i64) -> Option<&'a Entity> {
    let h = handle as u32;
    if h == NO_HANDLE || h == 0 {
        return None;
    }
    ctx.entities().get_by_handle(h as usize).ok()
}

fn entity_name(ctx: &Context, e: &Entity) -> String {
    let idx = get_i64(e, "m_pEntity.m_nameStringTableIndex").unwrap_or(-1);
    let table = ctx.string_tables().get_by_name("EntityNames").ok();
    match (idx, table) {
        (i, Some(t)) if i >= 0 => t.get_row(i as usize).map(|r| r.key().to_string()).unwrap_or_default(),
        _ => String::new(),
    }
}

#[derive(Default)]
pub struct Scan {
    pub log: String,
    first_hero: Option<u32>,
    shots: Vec<u32>,
    events: BTreeMap<String, u32>,
}

impl Scan {
    fn snapshot(&mut self, ctx: &Context, label: &str, full: bool) {
        let _ = writeln!(self.log, "################ {} (tick {})", label, ctx.tick());
        if full {
            let _ = writeln!(self.log, "-- string tables");
            for t in ctx.string_tables().iter() {
                let _ = writeln!(self.log, "  {} ({} rows)", t.name(), t.iter().count());
                for row in t.iter() {
                    let key = row.key().to_lowercase();
                    if key.contains("bless") || key.contains("upgrade") || key.contains("perk") {
                        let _ = writeln!(self.log, "    key: {}", row.key());
                    }
                }
            }
        }
        let modifier_names: Vec<String> = ctx
            .string_tables()
            .get_by_name("ModifierNames")
            .map(|t| t.iter().map(|r| r.key().to_string()).collect())
            .unwrap_or_default();
        let mut mods: BTreeMap<usize, Vec<String>> = BTreeMap::new();
        if let Ok(t) = ctx.string_tables().get_by_name("ActiveModifiers") {
            for row in t.iter() {
                let Some(v) = row.value() else { continue };
                let Ok(m) = CDotaModifierBuffTableEntry::decode(v) else { continue };
                let parent = m.parent.unwrap_or(NO_HANDLE) as usize & 0x3fff;
                let class = m.modifier_class.unwrap_or(-1);
                let name = if class >= 0 { modifier_names.get(class as usize).cloned().unwrap_or_default() } else { String::new() };
                let mut line = format!("{} stacks={} lvl={}", name, m.stack_count.unwrap_or(0), m.ability_level.unwrap_or(0));
                if let Some(l) = &m.lua_name {
                    line += &format!(" lua={}", l);
                }
                if let Some(a) = m.ability {
                    if let Some(ab) = by_handle(ctx, a as i64) {
                        line += &format!(" ability={}", entity_name(ctx, ab));
                    }
                }
                for (k, x) in [("all_stats", m.bonus_all_stats), ("health", m.bonus_health), ("mana", m.bonus_mana),
                    ("armor", m.armor), ("damage", m.damage), ("range", m.range), ("ms", m.movement_speed), ("as", m.attack_speed)] {
                    if let Some(x) = x {
                        line += &format!(" {}={}", k, x);
                    }
                }
                if name.contains("game_mode_modifier") {
                    line += &format!("\n      {:?}", m);
                }
                mods.entry(parent).or_default().push(line);
            }
        }
        for e in ctx.entities().iter() {
            let class = e.class().name();
            if !class.starts_with("CDOTA_Unit_Hero_") {
                continue;
            }
            let _ = writeln!(self.log, "== {} #{} player {:?} level {:?}", class, e.index(),
                get_i64(e, "m_iPlayerID"), get_i64(e, "m_iCurrentLevel"));
            let _ = writeln!(self.log, "  stats str {:?} agi {:?} int {:?} armor {:?} ms {:?} range {:?} dmg {:?}-{:?} hp {:?} mana {:?}",
                e.get_property("m_flStrength").ok(), e.get_property("m_flAgility").ok(), e.get_property("m_flIntellect").ok(),
                e.get_property("m_flPhysicalArmorValue").ok(), get_i64(e, "m_iMoveSpeed"), get_i64(e, "m_iAttackRange"),
                get_i64(e, "m_iDamageMin"), get_i64(e, "m_iDamageMax"), get_i64(e, "m_iMaxHealth"), e.get_property("m_flMaxMana").ok());
            for i in 0..40 {
                let Some(h) = get_i64(e, &format!("m_vecAbilities.{:04}", i)) else { break };
                if let Some(ab) = by_handle(ctx, h) {
                    let _ = writeln!(self.log, "  ability {:2} {} lvl {:?} hidden {:?}", i, entity_name(ctx, ab),
                        get_i64(ab, "m_iLevel"), get_i64(ab, "m_bHidden"));
                }
            }
            for i in 0..21 {
                let Some(h) = get_i64(e, &format!("m_Inventory.m_hItems.{:04}", i)) else { break };
                if let Some(it) = by_handle(ctx, h) {
                    let _ = writeln!(self.log, "  item {:2} {}", i, entity_name(ctx, it));
                }
            }
            for m in mods.get(&(e.index() as usize)).into_iter().flatten() {
                let _ = writeln!(self.log, "  modifier {}", m);
            }
            if full {
                for f in e.fields() {
                    if let Some(v) = f.value {
                        let n = f.name.to_lowercase();
                        if n.contains("bonus") || n.contains("bless") || n.contains("upgrade") || n.contains("luck") {
                            let _ = writeln!(self.log, "  field {} = {:?}", f.name, v);
                        }
                    }
                }
            }
        }
    }
}

#[observer]
#[uses_entities]
#[uses_string_tables]
impl Scan {
    #[on_tick_end]
    fn tick(&mut self, ctx: &Context) -> ObserverResult {
        if self.first_hero.is_none() && ctx.entities().iter().any(|e| e.class().name().starts_with("CDOTA_Unit_Hero_")) {
            self.first_hero = Some(ctx.tick());
        }
        let Some(start) = self.first_hero else { return Ok(()) };
        // a few seconds in, when everything bought at hero select is applied, and a minute later
        for (offset, label, full) in [(150u32, "5 s after spawn", true), (1800, "1 min after spawn", false)] {
            if ctx.tick() >= start + offset && !self.shots.contains(&offset) {
                self.shots.push(offset);
                self.snapshot(ctx, label, full);
            }
        }
        Ok(())
    }

    #[on_game_event]
    fn event(&mut self, ctx: &Context, ge: &GameEvent) -> ObserverResult {
        let early = self.first_hero.map_or(true, |s| ctx.tick() < s + 9000);
        if early {
            *self.events.entry(ge.name().to_string()).or_default() += 1;
        }
        Ok(())
    }

    #[on_stop]
    fn stop(&mut self, ctx: &Context) -> ObserverResult {
        self.snapshot(ctx, "end of replay", false);
        let _ = writeln!(self.log, "################ game events in the first 5 minutes");
        for (name, n) in &self.events {
            let _ = writeln!(self.log, "  {} x{}", name, n);
        }
        Ok(())
    }
}
