//! Apply a single versioned review/edit operation to the actual scene.
//! The file lock, CAS, snapshot and atomic rename are owned by the project store.
mod sound;
use serde::{Deserialize, Serialize};
use serde_json::{Value as V, json};
use std::collections::{BTreeMap, BTreeSet};
type Result<T> = std::result::Result<T, String>;
const MAX: i64 = 120_000 * 3600 * 24 * 7;

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct State {
    anchors: Vec<Anchor>,
    styles: Vec<Style>,
    comments: Vec<V>,
    names: BTreeMap<String, String>,
    #[serde(flatten)]
    extra: BTreeMap<String, V>,
}
#[derive(Serialize, Deserialize)]
struct Anchor {
    id: String,
    key: String,
    tick: i64,
    offsets: BTreeMap<String, i64>,
}
#[derive(Serialize, Deserialize)]
struct Style {
    id: String,
    members: BTreeSet<String>,
    values: BTreeMap<String, V>,
}

fn text(v: &V, limit: usize) -> Result<String> {
    v.as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.chars().count() <= limit)
        .map(String::from)
        .ok_or_else(|| format!("字段为空或超出 {limit} 字"))
}
fn ticks(v: &V) -> Result<i64> {
    v.as_i64()
        .filter(|n| (0..=MAX).contains(n))
        .ok_or_else(|| "非法时间或超出可编辑范围".into())
}
fn clip<'a>(scene: &'a V, paths: &BTreeMap<String, String>, id: &str) -> Result<&'a V> {
    Ok(scene
        .pointer(paths.get(id).ok_or("对象已删除")?)
        .ok_or("对象已删除")?)
}
fn lanes(scene: &V) -> Vec<String> {
    let mut lanes = vec!["/tracks/main/elements".to_owned()];
    for t in ["audio", "overlay"] {
        if let Some(list) = scene["tracks"][t].as_array() {
            lanes.extend((0..list.len()).map(|i| format!("/tracks/{t}/{i}/elements")));
        }
    }
    lanes
}
fn paths(scene: &V) -> Result<BTreeMap<String, String>> {
    let mut out = BTreeMap::new();
    for lane in lanes(scene) {
        let elements = scene
            .pointer(&lane)
            .and_then(V::as_array)
            .ok_or("轨道数据不完整")?;
        for (i, e) in elements.iter().enumerate() {
            if out
                .insert(text(&e["id"], 256)?, format!("{lane}/{i}"))
                .is_some()
            {
                return Err("同一场景存在重复对象编号，不能反推来源".into());
            }
        }
    }
    Ok(out)
}
fn validate_lanes(scene: &V, ids: &BTreeSet<String>) -> Result<()> {
    for lane in lanes(scene) {
        let mut spans = vec![];
        for e in scene
            .pointer(&lane)
            .and_then(V::as_array)
            .ok_or("轨道数据不完整")?
        {
            let t = ticks(&e["startTime"])?;
            let end = t + ticks(&e["duration"])?;
            let id = e["id"].as_str().ok_or("缺少对象编号")?;
            spans.push((t, end, id));
        }
        spans.sort();
        let mut last_end = 0;
        let mut changed_end = 0;
        for (start, end, id) in spans {
            if changed_end > start || (ids.contains(id) && last_end > start) {
                return Err("同轨对象将重叠，请调整偏移或先移至独立轨道".into());
            }
            last_end = last_end.max(end);
            if ids.contains(id) {
                changed_end = end;
            }
        }
    }
    Ok(())
}
fn apply_time(e: &mut V, edge: &str, delta: i64) -> Result<()> {
    let start = ticks(&e["startTime"])?;
    let duration = ticks(&e["duration"])?;
    let (a, b) = match edge {
        "move" => (start + delta, duration),
        "start" => (start + delta, duration - delta),
        "end" => (start, duration + delta),
        _ => return Err("未知边缘".into()),
    };
    if a < 0 || b <= 0 || a + b > MAX {
        return Err("起点不能为负，时长必须为正且在工程范围内".into());
    }
    if edge != "move" && matches!(e["type"].as_str(), Some("video" | "audio")) {
        if !e["retime"].is_null() || !e["speed"].is_null() {
            return Err("变速素材请用主时间线裁切".into());
        }
        let source = ticks(&e["sourceDuration"])?;
        let trim = ticks(&e["trimStart"])? + a - start;
        if trim < 0 || trim + b > source {
            return Err("裁切越过原素材边界".into());
        }
        e["trimStart"] = json!(trim);
        e["trimEnd"] = json!(source - trim - b);
    }
    e["startTime"] = json!(a);
    e["duration"] = json!(b);
    Ok(())
}
fn apply_values(e: &mut V, values: &BTreeMap<String, V>) -> Result<()> {
    let kind = text(&e["type"], 32)?;
    for (key, val) in values {
        let in_range = |lo: f64, hi: f64| val.as_f64().is_some_and(|n| n >= lo && n <= hi);
        let valid = match key.as_str() {
            "transform.positionX" | "transform.positionY" => {
                kind != "audio" && in_range(-100000., 100000.)
            }
            "opacity" => kind != "audio" && in_range(0., 1.),
            "volume" => matches!(kind.as_str(), "audio" | "video") && in_range(-60., 20.),
            "fontSize" => kind == "text" && in_range(1., 1000.),
            "content" => kind == "text" && text(val, 5000).is_ok(),
            "color" => {
                kind == "text"
                    && val.as_str().is_some_and(|s| {
                        s.len() == 7
                            && s.starts_with('#')
                            && s[1..].bytes().all(|b| b.is_ascii_hexdigit())
                    })
            }
            _ => false,
        };
        if !valid {
            return Err(format!("参数 {key} 不适用于该元素或数值越界"));
        }
        if !(e["params"].is_null() || e["params"].is_object()) {
            return Err("参数不是可编辑的对象".into());
        }
        e["params"][key] = val.clone();
    }
    Ok(())
}
fn review(state: &mut State, input: &V, scene: &V) -> Result<()> {
    let action = &input["edit"];
    let op = action["op"].as_str().ok_or("缺少批注操作")?;
    if op == "comment" {
        let tick = ticks(&action["tick"])?;
        let mut at = vec![];
        let mut last = 0;
        for path in paths(scene)?.values() {
            let e = scene.pointer(path).ok_or("缺少对象")?;
            let a = ticks(&e["startTime"])?;
            let b = a + ticks(&e["duration"])?;
            last = last.max(b);
            if a <= tick && tick < b {
                at.push(json!({"id":e["id"],"name":e["name"],"mediaId":e["mediaId"],"text":e["params"]["content"]}));
            }
        }
        if tick > last {
            return Err("批注超出当前时间线".into());
        }
        state.comments.push(
            json!({"id":text(&input["uid"],128)?,"text":text(&action["text"],2000)?,"tick":tick,
            "at":at,"revision":input["revision"],"resolved":false,"createdAt":input["now"]}),
        );
    } else {
        let id = text(&action["id"], 128)?;
        let idx = state
            .comments
            .iter()
            .position(|c| c["id"] == id)
            .ok_or("找不到该批注")?;
        let row = &mut state.comments[idx];
        match op {
            "removeComment" => {
                state.comments.remove(idx);
            }
            "editComment" => row["text"] = json!(text(&action["text"], 2000)?),
            "resolve" => {
                row["resolved"] = json!(action["resolved"].as_bool().ok_or("批注状态无效")?);
                row["checkedRevision"] = input["revision"].clone();
            }
            _ => return Err("未知批注操作".into()),
        }
    }
    Ok(())
}

pub fn edit(mut input: V) -> Result<V> {
    let mut scene = input["scene"].take();
    let index = paths(&scene)?;
    let mut state: State = if input["studio"].is_null() {
        State::default()
    } else {
        serde_json::from_value(input["studio"].take()).map_err(|_| "审片数据损坏，已停止写回")?
    };
    sound::expand_action(&state, &mut input["edit"]);
    let edit = &input["edit"];
    let op = text(&edit["op"], 32)?;
    let mut changed = BTreeSet::new();
    let mut span = None;
    match op.as_str() {
        "conformVoice" | "bindAction" => {
            span = Some(sound::apply(
                &mut state,
                &mut scene,
                &index,
                &input,
                &mut changed,
            )?);
        }
        "comment" | "removeComment" | "editComment" | "resolve" => {
            review(&mut state, &input, &scene)?
        }
        "alias" => {
            let id = text(&edit["id"], 256)?;
            if !["media:", "export:", "job:"]
                .iter()
                .any(|prefix| id.starts_with(prefix))
            {
                return Err("别名仅限素材、导出或任务".into());
            }
            state.names.insert(id, text(&edit["name"], 128)?);
        }
        "detach" => {
            let id = text(&edit["id"], 256)?;
            match edit["kind"].as_str() {
                Some("time") => {
                    for a in &mut state.anchors {
                        a.offsets.remove(&id);
                    }
                    state.anchors.retain(|a| a.offsets.len() > 1);
                }
                Some("params") => {
                    for s in &mut state.styles {
                        s.members.remove(&id);
                    }
                    state.styles.retain(|s| s.members.len() > 1);
                }
                _ => return Err("未知关联类型".into()),
            }
        }
        "time" | "params" | "rename" => {
            let id = text(&edit["id"], 256)?;
            let uid = text(&input["uid"], 128)?;
            let shared = edit["shared"] == true;
            changed.insert(id.clone());
            if shared {
                for member in edit["members"].as_array().ok_or("请指定共享对象")? {
                    changed.insert(text(member, 256)?);
                }
                if changed.len() < 2 || changed.len() > 500 {
                    return Err("共享范围需要 2 至 500 个对象".into());
                }
            }
            let base = clip(&scene, &index, &id)?;
            let mut delta = 0;
            let edge = edit["edge"].as_str().unwrap_or_default();
            let mut values = BTreeMap::<String, V>::new();
            if op == "time" {
                if shared && edge != "move" {
                    return Err("共享锚点只支持整体移动".into());
                }
                delta = ticks(&edit["tick"])?
                    - ticks(&base["startTime"])?
                    - if edge == "end" {
                        ticks(&base["duration"])?
                    } else {
                        0
                    };
                if shared {
                    let groups: Vec<_> = state
                        .anchors
                        .iter()
                        .filter(|a| a.offsets.keys().any(|m| changed.contains(m)))
                        .collect();
                    if groups.len() > 1 {
                        return Err("组内存在多个共享锚点，请先解除关联".into());
                    }
                    if let Some(a) = groups.first() {
                        if !a.offsets.keys().eq(changed.iter()) {
                            return Err("锚点成员不一致，请先解除旧关联".into());
                        }
                        for (key, offset) in &a.offsets {
                            if a.tick.checked_add(*offset)
                                != Some(ticks(&clip(&scene, &index, key)?["startTime"])?)
                            {
                                return Err("关联对象已单独调整，请核对并解除旧关联".into());
                            }
                        }
                    } else {
                        let anchor_tick = ticks(&base["startTime"])?;
                        let mut offsets = BTreeMap::new();
                        for m in &changed {
                            offsets.insert(
                                m.clone(),
                                ticks(&clip(&scene, &index, m)?["startTime"])? - anchor_tick,
                            );
                        }
                        state.anchors.push(Anchor {
                            id: uid,
                            key: text(&edit["key"], 160)?,
                            tick: anchor_tick,
                            offsets,
                        });
                    }
                }
                for a in &mut state.anchors {
                    if let Some(offset) = a.offsets.get_mut(&id) {
                        if shared {
                            a.tick = a.tick.checked_add(delta).ok_or("锚点时刻越界")?;
                            if a.tick < 0 {
                                return Err("共享锚点将移至零点之前".into());
                            }
                        } else if edge != "end" {
                            *offset = ticks(&edit["tick"])?
                                .checked_sub(a.tick)
                                .ok_or("相对偏移越界")?;
                        }
                    }
                }
            } else if op == "params" {
                values =
                    serde_json::from_value(edit["values"].clone()).map_err(|_| "无效的参数对象")?;
                if values.is_empty() {
                    return Err("请先修改参数".into());
                }
                if shared {
                    let mut found = false;
                    for style in &mut state.styles {
                        if style.members.is_disjoint(&changed) {
                            continue;
                        }
                        if style.members != changed || found {
                            return Err("参数关联存在歧义，请先解除旧关联".into());
                        }
                        for m in &changed {
                            let current = clip(&scene, &index, m)?;
                            for (key, v) in &style.values {
                                if values.contains_key(key) && current["params"][key] != *v {
                                    return Err(format!(
                                        "对象 {m} 的 {key} 已单独精修，请先解除关联"
                                    ));
                                }
                            }
                        }
                        style.values.extend(values.clone());
                        found = true;
                    }
                    if !found {
                        state.styles.push(Style {
                            id: uid,
                            members: changed.clone(),
                            values: values.clone(),
                        });
                    }
                }
            } else if shared {
                return Err("只允许修改单个对象名称".into());
            }

            let kind = text(&base["type"], 32)?;
            let (mut lo, mut hi) = (MAX, 0);
            for m in &changed {
                let path = index.get(m).ok_or("引用对象不存在")?;
                let track = path
                    .split("/elements/")
                    .next()
                    .and_then(|p| scene.pointer(p))
                    .ok_or("轨道不存在")?;
                if track["locked"] == true
                    || input["locked"]
                        .as_array()
                        .is_some_and(|ids| ids.iter().any(|v| v == m))
                {
                    return Err(format!("对象 {m} 已锁定，不能修改共享源"));
                }
                let e = scene.pointer_mut(path).ok_or("引用对象不存在")?;
                if op != "rename"
                    && (e["animations"].as_object().is_some_and(|a| !a.is_empty())
                        || ["transitionIn", "compound", "groupId", "linkGroupId"]
                            .iter()
                            .any(|k| !e[k].is_null())
                        || !matches!(
                            e["type"].as_str(),
                            Some("text" | "video" | "audio" | "image" | "graphic" | "sticker")
                        ))
                {
                    return Err("含关键帧或该类型无法安全反推，请使用主时间线编辑".into());
                }
                let start = ticks(&e["startTime"])?;
                lo = lo.min(start);
                hi = hi.max(start + ticks(&e["duration"])?);
                match op.as_str() {
                    "time" => apply_time(e, edge, delta)?,
                    "params" => {
                        if e["type"] != kind {
                            return Err("共享参数必须是同一类组件".into());
                        }
                        apply_values(e, &values)?;
                    }
                    "rename" => e["name"] = json!(text(&edit["name"], 128)?),
                    _ => unreachable!(),
                }
                let start = ticks(&e["startTime"])?;
                lo = lo.min(start);
                hi = hi.max(start + ticks(&e["duration"])?);
            }
            if op == "time" {
                validate_lanes(&scene, &changed)?;
            }
            span = Some([lo, hi]);
        }
        _ => return Err("未知的工程编辑操作".into()),
    }
    Ok(json!({"scene":scene,"studio":state,"changed":changed,"span":span}))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn request() -> V {
        json!({"uid":"edit","scene":{"id":"scene","tracks":{
        "main":{"elements":[{"id":"clip","type":"video","startTime":0,"duration":600,"trimStart":20,"trimEnd":100,"sourceDuration":720}]},
        "overlay":[{"elements":[{"id":"label","type":"text","startTime":50,"duration":120,"params":{"content":"A"}}]}],
        "audio":[]}},"edit":{"id":"clip","op":"time","edge":"end","tick":650}})
    }
    #[test]
    fn trimming_right_preserves_source_in_and_left_edge() {
        let mut cmd = request();
        let doc = edit(cmd.clone()).unwrap();
        let e = &doc["scene"]["tracks"]["main"]["elements"][0];
        assert_eq!(e["startTime"], 0);
        assert_eq!(e["trimStart"], 20);
        assert_eq!(e["trimEnd"], 50);
        assert_eq!(e["duration"], 650);
        cmd["edit"]["tick"] = json!(701);
        assert!(edit(cmd).unwrap_err().contains("原素材边界"));
    }
    #[test]
    fn ambiguous_bindings_are_read_only() {
        for key in [
            "compound",
            "transitionIn",
            "groupId",
            "linkGroupId",
            "animations",
        ] {
            let mut cmd = request();
            cmd["scene"]["tracks"]["main"]["elements"][0][key] = json!({"id":"other"});
            assert!(edit(cmd).unwrap_err().contains("主时间线"));
        }
        let mut cmd = request();
        cmd["scene"]["tracks"]["overlay"][0]["elements"][0]["id"] = json!("clip");
        assert!(edit(cmd).unwrap_err().contains("重复"));
    }
    #[test]
    fn changed_offsets_on_disk_cannot_be_clobbered_by_a_group_move() {
        let mut cmd = request();
        cmd["edit"] = json!({"op":"time","edge":"move","id":"clip","shared":true,"members":["label"],"tick":20,"key":"section"});
        let mut doc = edit(cmd.clone()).unwrap();
        assert_eq!(doc["studio"]["anchors"][0]["offsets"]["label"], 50);
        assert_eq!(
            doc["scene"]["tracks"]["overlay"][0]["elements"][0]["startTime"],
            70
        );
        doc["scene"]["tracks"]["overlay"][0]["elements"][0]["startTime"] = json!(69);
        cmd["scene"] = doc["scene"].take();
        cmd["studio"] = doc["studio"].take();
        cmd["edit"]["tick"] = json!(30);
        assert!(edit(cmd).unwrap_err().contains("单独调整"));
    }
}
