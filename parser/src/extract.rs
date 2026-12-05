// one Dark Carnival replay -> one JSON line: difficulty, progress, and per player the build
// and what the shop offered vs what was bought, round by round
use serde_json::{json, Map, Value};
use source2_demo::prelude::*;
use std::collections::{BTreeMap, BTreeSet};

const NO_HANDLE: u32 = 16777215;
const SAMPLE_TICKS: u32 = 30; // once a second
const MAX_PLAYERS: i64 = 4; // the mode is 4-player co-op

fn s(v: &str) -> String {
    v.to_string()
}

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
        FieldValue::Float(x) => Some(*x as i64),
        _ => None,
    }
}

/// A replicated vector's live length. Elements past it keep stale values after the vector
/// shrinks, so always loop to this, never "until a field is missing".
fn len(e: &Entity, name: &str) -> usize {
    get_i64(e, name).unwrap_or(0).max(0) as usize
}

/// Shop ids (item, recipe, augment) are zigzag-encoded; read as unsigned, the real id is half the raw value.
fn get_shop_id(e: &Entity, name: &str) -> Option<i64> {
    get_i64(e, name).map(|n| (n >> 1) ^ -(n & 1))
}

fn get_str(e: &Entity, name: &str) -> Option<String> {
    match e.get_property(name).ok()? {
        FieldValue::String(x) => Some(x.clone()),
        _ => None,
    }
}

fn get_f32(e: &Entity, name: &str) -> Option<f32> {
    match e.get_property(name).ok()? {
        FieldValue::Float(x) => Some(*x),
        _ => None,
    }
}

fn get_bool(e: &Entity, name: &str) -> bool {
    matches!(e.get_property(name), Ok(FieldValue::Boolean(true)))
}

/// Follows an entity handle, refusing a slot that has since been reused by another entity.
fn deref<'a>(ctx: &'a Context, handle: i64) -> Option<&'a Entity> {
    let h = handle as u32;
    if h == NO_HANDLE || h == 0 {
        return None;
    }
    let e = ctx.entities().get_by_handle(h as usize).ok()?;
    // the handle keeps only the low serial bits
    let serial_bits = h >> 14;
    if e.serial() & ((1 << 17) - 1) != serial_bits {
        return None;
    }
    Some(e)
}

/// Items and abilities are named through the EntityNames string table.
fn entity_name(ctx: &Context, e: &Entity) -> Option<String> {
    let idx = get_i64(e, "m_pEntity.m_nameStringTableIndex")?;
    if idx < 0 {
        return None;
    }
    let table = ctx.string_tables().get_by_name("EntityNames").ok()?;
    Some(table.get_row(idx as usize).ok()?.key().to_string())
}

/// Trimmed end-of-round snapshot; only the final state keeps everything.
fn round_summary(v: &Value) -> Value {
    let items: Vec<Value> = v["items"]
        .as_array()
        .map(|a| a.iter().map(|i| json!({ "slot": i["slot"], "item": i["item"] })).collect())
        .unwrap_or_default();
    json!({
        "items": items,
        "level": v["level"],
        "gold": v["gold"],
        "net_worth": v["net_worth"],
        "lives_left": v["lives_left"],
        "deaths": v["deaths"],
        "augments": v["items"].as_array().map(|a| a.iter()
            .flat_map(|i| i["sockets"].as_array().cloned().unwrap_or_default())
            .filter(|s| s.get("augment").is_some())
            .count()),
    })
}

#[derive(Default, Clone)]
struct ShopRound {
    offered: BTreeSet<i64>,
    bought: BTreeSet<i64>,
    scrolls_offered: BTreeSet<(i64, i64)>, // (augment id, level)
    scrolls_bought: BTreeSet<(i64, i64)>,
    lto_offered: BTreeSet<i64>,
    lto_bought: BTreeSet<i64>,
    rerolls: i64,
}

#[derive(Default)]
struct PlayerTrack {
    hero: String,
    // pre-run upgrades: type id -> total value of the nodes taken in that chain
    upgrades: BTreeMap<i64, f32>,
    upgrade_samples: u32,
    hero_npc: Option<String>,
    skill_order: Vec<String>,
    ability_levels: BTreeMap<String, i64>,
    points_spent: i64,
    shop: BTreeMap<i64, ShopRound>, // by round
    rounds: BTreeMap<i64, Value>,   // state at the end of each round
    last: Value,
    // what the player owned and had bought last second, for pairing shop ids with items
    owned: BTreeSet<u32>,
    bought_keys: BTreeSet<(usize, i64, i64)>, // (card index, part index or -1 for the card, id)
    dialogs: Vec<Value>,
}

#[derive(Default)]
pub struct Extract {
    difficulty: Option<i64>,
    round: i64,
    max_round: i64,
    stars: Vec<i64>,
    players: BTreeMap<i64, PlayerTrack>, // by slot, 0-3
    // (shop id, item name) seen together: a part flipped to bought as that item appeared.
    // shop ids are not the usual item ids
    id_pairs: BTreeMap<(i64, String), u32>,
    // (npc entity index, slot) -> stock of each option last second; a 1 -> 0 drop is a pick
    npc_stock: BTreeMap<(u32, i64), Vec<i64>>,
}

impl Extract {
    /// The upgrade tree is applied as one modifier_dark_carnival_game_mode_modifier per
    /// upgrade type. The entry keeps the type id in its attack_speed field and the chain's
    /// total value in custom_float_values[0].
    fn upgrades_of(ctx: &Context, hero_index: u32) -> BTreeMap<i64, f32> {
        use source2_demo::proto::{CDotaModifierBuffTableEntry, Message};
        let mut out = BTreeMap::new();
        let Ok(names) = ctx.string_tables().get_by_name("ModifierNames") else { return out };
        let Some(class) = names.iter().position(|r| r.key() == "modifier_dark_carnival_game_mode_modifier") else { return out };
        let Ok(active) = ctx.string_tables().get_by_name("ActiveModifiers") else { return out };
        for row in active.iter() {
            let Some(v) = row.value() else { continue };
            let Ok(m) = CDotaModifierBuffTableEntry::decode(v) else { continue };
            if m.modifier_class != Some(class as i32) || m.parent.unwrap_or(NO_HANDLE) & 0x3fff != hero_index {
                continue;
            }
            if let (Some(id), Some(&value)) = (m.attack_speed, m.custom_float_values.first()) {
                out.insert(id as i64, value);
            }
        }
        out
    }

    fn find<'a>(ctx: &'a Context, class: &str) -> Option<&'a Entity> {
        ctx.entities().get_by_class_name(class).ok()
    }

    fn sample(&mut self, ctx: &Context) {
        let Some(rules) = Self::find(ctx, "CDOTAGamerulesProxy") else { return };
        if let Some(d) = get_i64(rules, "m_pGameRules.m_nCustomGameDifficulty") {
            self.difficulty = Some(d);
        }
        let Some(mode) = Self::find(ctx, "CDOTA_DarkCarnival_GameMode") else { return };

        let round = get_i64(mode, "m_nCurrentRoundNumber").unwrap_or(0);
        if round != self.round {
            // the state we sampled last is how the previous round ended
            for p in self.players.values_mut() {
                if !p.last.is_null() {
                    p.rounds.insert(self.round, p.last.clone());
                }
            }
            self.round = round;
            self.max_round = self.max_round.max(round);
        }

        let sockets = self.sockets(ctx, mode);
        let heroes: Vec<&Entity> = ctx
            .entities()
            .iter()
            .filter(|e| e.class().name().starts_with("CDOTA_Unit_Hero_"))
            .filter(|e| !get_bool(e, "m_bIsIllusion") && get_i64(e, "m_hReplicatingOtherHeroModel") == Some(NO_HANDLE as i64))
            .collect();

        let pr = Self::find(ctx, "CDOTA_PlayerResource");
        for hero in heroes {
            // player ids go 0, 2, 4, 6 but the per-player arrays are by slot; match on the slot's hero
            let Some(slot) = pr.and_then(|pr| {
                (0..MAX_PLAYERS).find(|&i| {
                    get_i64(pr, &format!("m_vecPlayerTeamData.{:04}.m_hSelectedHero", i))
                        .and_then(|h| deref(ctx, h))
                        .map(|e| e.index())
                        == Some(hero.index())
                })
            }) else {
                continue;
            };
            let pid = slot;
            let state = self.player_state(ctx, mode, hero, pid, &sockets);
            let track = self.players.entry(pid).or_default();
            track.hero = hero.class().name().trim_start_matches("CDOTA_Unit_Hero_").to_string();
            if track.hero_npc.is_none() {
                track.hero_npc = entity_name(ctx, hero);
            }
            // the modifiers go on as the hero spawns; the first half minute covers it
            if track.upgrade_samples < 30 {
                track.upgrade_samples += 1;
                for (id, value) in Self::upgrades_of(ctx, hero.index()) {
                    track.upgrades.insert(id, value);
                }
            }
            self.ability_changes(ctx, hero, pid);
            let new_keys = self.shop_sample(mode, pid);
            self.learn_ids(ctx, hero, pid, new_keys);
            if let Some(t) = self.players.get_mut(&pid) {
                t.last = state;
            }
        }

        self.dialogs(ctx);

        self.stars = (0..len(mode, "m_vecRoundProgress"))
            .map(|i| get_i64(mode, &format!("m_vecRoundProgress.{:04}.m_nStarsEarned", i)).unwrap_or(-1))
            .collect();
    }

    /// item handle -> [(socket, augment name, level, eldritch id)], from the affix manager
    fn sockets(&self, ctx: &Context, mode: &Entity) -> BTreeMap<u32, Vec<Value>> {
        let mut out = BTreeMap::new();
        let Some(mgr) = get_i64(mode, "m_hAffixManager").and_then(|h| deref(ctx, h)) else { return out };
        for i in 0..len(mgr, "m_vecItemState") {
            let Some(item_h) = get_i64(mgr, &format!("m_vecItemState.{:04}.m_hItem", i)) else { continue };
            let mut list = Vec::new();
            for j in 0..len(mgr, &format!("m_vecItemState.{:04}.m_vecSocketState", i)) {
                let Some(aff_h) = get_i64(mgr, &format!("m_vecItemState.{:04}.m_vecSocketState.{:04}.m_hAffix", i, j)) else { continue };
                if let Some(aff) = deref(ctx, aff_h) {
                    list.push(json!({
                        "socket": j,
                        "augment": entity_name(ctx, aff),
                        "level": get_i64(aff, "m_iLevel"),
                        "eldritch": get_i64(aff, "m_nEldritchAffixID").filter(|&x| x > 1),
                        "imbued": get_i64(aff, "m_nImbuedAbility").filter(|&x| x > 1),
                    }));
                } else {
                    list.push(json!({ "socket": j }));
                }
            }
            out.insert(item_h as u32, list);
        }
        out
    }

    fn player_state(&self, ctx: &Context, mode: &Entity, hero: &Entity, pid: i64, sockets: &BTreeMap<u32, Vec<Value>>) -> Value {
        let pd = |field: &str| format!("m_vecPlayerData.{:04}.{}", pid, field);

        let mut items = Vec::new();
        for slot in 0..17 {
            let Some(h) = get_i64(hero, &format!("m_Inventory.m_hItems.{:04}", slot)) else { continue };
            let Some(item) = deref(ctx, h) else { continue };
            let mut v = Map::new();
            v.insert(s("slot"), json!(slot));
            v.insert(s("item"), json!(entity_name(ctx, item)));
            if let Some(t) = get_f32(item, "m_flPurchaseTime") {
                v.insert(s("bought_at"), json!(t.round()));
            }
            if let Some(list) = sockets.get(&(h as u32)) {
                v.insert(s("sockets"), json!(list));
            }
            items.push(Value::Object(v));
        }

        let relics: Vec<Value> = (0..len(mode, &pd("m_vecRelics")))
            .filter_map(|i| get_i64(mode, &pd(&format!("m_vecRelics.{:04}.m_hRelic", i))).map(|h| (i, h)))
            .filter_map(|(i, h)| {
                let relic = deref(ctx, h)?;
                Some(json!({
                    "relic": entity_name(ctx, relic),
                    "level": get_i64(relic, "m_iLevel"),
                    "eldritch": get_i64(mode, &pd(&format!("m_vecRelics.{:04}.m_unEldritchModifierID", i))).filter(|&x| x > 0),
                }))
            })
            .collect();

        let mut abilities = Map::new();
        for i in 0..len(hero, "m_vecAbilities") {
            let Some(h) = get_i64(hero, &format!("m_vecAbilities.{:04}", i)) else { continue };
            if let Some(a) = deref(ctx, h) {
                let lvl = get_i64(a, "m_iLevel").unwrap_or(0);
                if lvl > 0 {
                    if let Some(name) = entity_name(ctx, a) {
                        abilities.insert(name, json!(lvl));
                    }
                }
            }
        }

        let pr = Self::find(ctx, "CDOTA_PlayerResource");
        let team = |field: &str| pr.and_then(|p| get_i64(p, &format!("m_vecPlayerTeamData.{:04}.{}", pid, field)));
        let data = Self::find(ctx, "CDOTA_DataRadiant");
        let gold = |field: &str| data.and_then(|d| get_i64(d, &format!("m_vecDataTeam.{:04}.{}", pid, field)));

        json!({
            "level": get_i64(hero, "m_iCurrentLevel"),
            "deaths": team("m_iDeaths"),
            "net_worth": gold("m_iNetWorth"),
            "gold": gold("m_iReliableGold").zip(gold("m_iUnreliableGold")).map(|(a, b)| a + b),
            "items": items,
            "relics": relics,
            "abilities": abilities,
            "lives_left": get_i64(mode, &pd("m_nRespawnsLeft")),
            "lives_bought": get_i64(mode, &pd("m_nLivesPuchased")),
            "tomes_bought": get_i64(mode, &pd("m_nTomesPuchased")),
            "rerolls_bought": get_i64(mode, &pd("m_nRerollsPurchased")),
            "shop_rolls": get_i64(mode, &pd("m_nShopRollCount")),
            "shard": get_bool(mode, &pd("m_bShardPurchased")),
            "scepter": get_bool(mode, &pd("m_bScepterPurchased")),
            "souvenir": get_i64(mode, &pd("m_nSelectedSouvenir")).filter(|&x| x > 1),
            "tickets": get_i64(mode, &pd("m_nCarnivalTickets")),
            "gold_debt": get_i64(mode, &pd("m_nGoldDebt")),
        })
    }

    fn ability_changes(&mut self, ctx: &Context, hero: &Entity, pid: i64) {
        let track = self.players.get_mut(&pid).unwrap();
        // innate, "stop" sub-abilities and shard/scepter grants level up without a skill point;
        // only spent points count, visible abilities first
        let total = get_i64(hero, "m_iTotalAbilityPoints").unwrap_or(0);
        let left = get_i64(hero, "m_iAbilityPoints").unwrap_or(0);
        let spent_now = (total - left).max(track.points_spent);
        let mut budget = spent_now - track.points_spent;
        track.points_spent = spent_now;
        let mut ups: Vec<(bool, String, i64)> = Vec::new();
        for i in 0..len(hero, "m_vecAbilities") {
            let Some(h) = get_i64(hero, &format!("m_vecAbilities.{:04}", i)) else { continue };
            let Some(a) = deref(ctx, h) else { continue };
            let lvl = get_i64(a, "m_iLevel").unwrap_or(0);
            let Some(name) = entity_name(ctx, a) else { continue };
            let before = track.ability_levels.get(&name).copied().unwrap_or(0);
            if lvl > before {
                ups.push((get_bool(a, "m_bHidden"), name.clone(), lvl - before));
            }
            if lvl != before {
                track.ability_levels.insert(name, lvl);
            }
        }
        ups.sort_by_key(|u| u.0);
        for (_, name, gained) in ups {
            let n = gained.min(budget);
            budget -= n;
            for _ in 0..n {
                track.skill_order.push(name.clone());
            }
        }
    }

    /// Event NPCs replicate each player's options and their stock. Taking an option drops its
    /// stock to 0, which is how picks show up in a replay (the click itself isn't recorded).
    fn dialogs(&mut self, ctx: &Context) {
        let npcs: Vec<&Entity> = ctx
            .entities()
            .iter()
            .filter(|e| e.class().name().contains("FunhouseEventNPC_") && !e.class().name().ends_with("Shopkeeper"))
            .collect();
        for npc in npcs {
            let kind = npc.class().name().rsplit('_').next().unwrap_or("").to_string();
            for slot in 0..len(npc, "m_vecPlayerEventOptions").min(MAX_PLAYERS as usize) {
                let base = format!("m_vecPlayerEventOptions.{:04}.m_vecEventOptions", slot);
                let n = len(npc, &base);
                let mut stock = Vec::with_capacity(n);
                let mut options = Vec::with_capacity(n);
                for i in 0..n {
                    let f = |field: &str| format!("{}.{:04}.{}", base, i, field);
                    stock.push(get_i64(npc, &f("m_nStock")).unwrap_or(0));
                    if get_bool(npc, &f("m_bDismiss")) {
                        options.push(Value::Null);
                        continue;
                    }
                    // souvenir and augment options name the item in their tooltip token
                    let desc = get_str(npc, &f("m_sOptionDesc")).unwrap_or_default();
                    let item = desc.strip_prefix("#DOTA_Tooltip_Ability_").map(|x| x.to_string());
                    let name = get_str(npc, &f("m_sOptionName")).filter(|x| !x.is_empty());
                    options.push(json!({
                        "option": name.or(item.clone()).unwrap_or(desc),
                        "item": item,
                        "cost": get_i64(npc, &f("m_nGoldCost")).filter(|&x| x > 0),
                        "reward": get_i64(npc, &f("m_nGoldReward")).filter(|&x| x > 0),
                    }));
                }
                let key = (npc.index(), slot as i64);
                let before = self.npc_stock.insert(key, stock.clone()).unwrap_or_default();
                if before.len() != stock.len() {
                    continue; // first look, or the options were rebuilt
                }
                let picked: Vec<usize> = (0..stock.len()).filter(|&i| before[i] > 0 && stock[i] == 0).collect();
                if picked.is_empty() {
                    continue;
                }
                let round = self.round;
                if let Some(track) = self.players.get_mut(&(slot as i64)) {
                    for i in picked {
                        if options[i].is_null() {
                            continue;
                        }
                        track.dialogs.push(json!({
                            "round": round,
                            "npc": kind,
                            "offered": options.iter().filter(|o| !o.is_null()).collect::<Vec<_>>(),
                            "picked": options[i],
                        }));
                    }
                }
            }
        }
    }

    fn learn_ids(&mut self, ctx: &Context, hero: &Entity, pid: i64, new_keys: Vec<(usize, i64, i64)>) {
        let mut owned = BTreeMap::new();
        for slot in 0..17 {
            let Some(h) = get_i64(hero, &format!("m_Inventory.m_hItems.{:04}", slot)) else { continue };
            if let Some(item) = deref(ctx, h) {
                if let Some(name) = entity_name(ctx, item) {
                    owned.insert(h as u32, name);
                }
            }
        }
        let track = self.players.get_mut(&pid).unwrap();
        let first = track.owned.is_empty();
        let appeared: Vec<String> = owned
            .iter()
            .filter(|(h, _)| !track.owned.contains(h))
            .map(|(_, n)| n.clone())
            .collect();
        track.owned = owned.keys().copied().collect();
        // Only one purchase in the second keeps the pairing unambiguous.
        if first || new_keys.len() != 1 || appeared.len() != 1 {
            return;
        }
        let (_, _, id) = new_keys[0];
        *self.id_pairs.entry((id, appeared[0].clone())).or_default() += 1;
    }

    /// Records this second's shop; returns the parts and cards that became bought since last time.
    fn shop_sample(&mut self, mode: &Entity, pid: i64) -> Vec<(usize, i64, i64)> {
        let pd = |field: String| format!("m_vecPlayerData.{:04}.{}", pid, field);
        let round = self.round;
        let track = self.players.get_mut(&pid).unwrap();
        let mut keys = BTreeSet::new();
        let shop = track.shop.entry(round).or_default();
        shop.rerolls = get_i64(mode, &pd(s("m_nShopRollCount"))).unwrap_or(0);
        for i in 0..len(mode, &pd(s("m_vecShopItems"))) {
            let Some(id) = get_shop_id(mode, &pd(format!("m_vecShopItems.{:04}.m_nItemID", i))) else { continue };
            if id <= 0 {
                continue;
            }
            shop.offered.insert(id);
            // a card counts as bought once any of its parts was bought
            let mut any = get_bool(mode, &pd(format!("m_vecShopItems.{:04}.m_bBought", i)));
            if any {
                keys.insert((i, -1, id));
            }
            for j in 0..len(mode, &pd(format!("m_vecShopItems.{:04}.m_vecComponents", i))) {
                if get_bool(mode, &pd(format!("m_vecShopItems.{:04}.m_vecComponents.{:04}.m_bBought", i, j))) {
                    any = true;
                    let part = get_shop_id(mode, &pd(format!("m_vecShopItems.{:04}.m_vecComponents.{:04}.m_nItemID", i, j))).unwrap_or(0);
                    keys.insert((i, j as i64, part));
                }
            }
            if any {
                shop.bought.insert(id);
            }
        }
        for i in 0..len(mode, &pd(s("m_vecEnchantmentScrollOffers"))) {
            let Some(id) = get_shop_id(mode, &pd(format!("m_vecEnchantmentScrollOffers.{:04}.m_nItemID", i))) else { continue };
            let lvl = get_i64(mode, &pd(format!("m_vecEnchantmentScrollOffers.{:04}.m_nAffixLevel", i))).unwrap_or(0);
            shop.scrolls_offered.insert((id, lvl));
            if get_bool(mode, &pd(format!("m_vecEnchantmentScrollOffers.{:04}.m_bBought", i))) {
                shop.scrolls_bought.insert((id, lvl));
            }
        }
        for i in 0..len(mode, &pd(s("m_vecLimitedTimeOffers"))) {
            let Some(id) = get_shop_id(mode, &pd(format!("m_vecLimitedTimeOffers.{:04}.m_nItemID", i))) else { continue };
            shop.lto_offered.insert(id);
            if get_bool(mode, &pd(format!("m_vecLimitedTimeOffers.{:04}.m_bBought", i))) {
                shop.lto_bought.insert(id);
            }
        }
        // a re-roll clears the flags
        let new: Vec<_> = keys.difference(&track.bought_keys).copied().collect();
        track.bought_keys = keys;
        // a whole card bought shows up as the card key plus its parts; the card is the combined item
        if new.iter().any(|k| k.1 == -1) {
            return new.into_iter().filter(|k| k.1 == -1).collect();
        }
        new
    }

    pub fn finish(&self, match_id: &str, info: &source2_demo::proto::CDemoFileInfo) -> Value {
        let game = info.game_info.as_ref().and_then(|g| g.dota.as_ref());
        let players: Vec<Value> = self
            .players
            .iter()
            .map(|(pid, t)| {
                let shop: Vec<Value> = t
                    .shop
                    .iter()
                    .filter(|(_, r)| !r.offered.is_empty() || !r.scrolls_offered.is_empty())
                    .map(|(round, r)| {
                        json!({
                            "round": round,
                            "rerolls": r.rerolls,
                            "offered": r.offered, "bought": r.bought,
                            "scrolls_offered": r.scrolls_offered, "scrolls_bought": r.scrolls_bought,
                            "lto_offered": r.lto_offered, "lto_bought": r.lto_bought,
                        })
                    })
                    .collect();
                json!({
                    "slot": pid,
                    "hero": t.hero_npc.clone().unwrap_or_else(|| t.hero.clone()),
                    "skill_order": t.skill_order,
                    "upgrades": t.upgrades.iter().map(|(id, v)| (id.to_string(), json!(v))).collect::<Map<_, _>>(),
                    "final": t.last,
                    "rounds": t.rounds.iter().map(|(r, v)| (r.to_string(), round_summary(v))).collect::<Map<_, _>>(),
                    "shop": shop,
                    "dialogs": t.dialogs,
                })
            })
            .collect();
        json!({
            "match_id": match_id,
            "difficulty": self.difficulty,
            "max_round": self.max_round,
            "stars": self.stars,
            "winner": game.and_then(|g| g.game_winner),
            "duration": info.playback_time.map(|t| t.round()),
            "players": players,
            "id_pairs": self.id_pairs.iter().map(|((id, name), n)| json!([id, name, n])).collect::<Vec<_>>(),
        })
    }
}

#[observer]
#[uses_entities]
#[uses_string_tables]
impl Extract {
    #[on_tick_end]
    fn tick(&mut self, ctx: &Context) -> ObserverResult {
        if ctx.tick() % SAMPLE_TICKS == 0 {
            self.sample(ctx);
        }
        Ok(())
    }

    #[on_stop]
    fn stop(&mut self, ctx: &Context) -> ObserverResult {
        self.sample(ctx);
        Ok(())
    }
}
