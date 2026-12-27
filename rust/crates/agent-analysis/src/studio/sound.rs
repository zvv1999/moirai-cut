// Keep media, transcript provenance and all word-bound elements in one scene CAS.
use super::*;

pub(super) fn expand_action(state: &State, edit: &mut V) {
    if edit["op"] != "time" || edit["edge"] != "move" || edit["shared"] == true {
        return;
    }
    let Some(video) = edit["id"].as_str() else {
        return;
    };
    if let Some(anchor) = state
        .anchors
        .iter()
        .find(|a| a.id.starts_with("action-") && a.key == video && a.offsets.contains_key(video))
    {
        edit["shared"] = json!(true);
        edit["members"] = json!(anchor.offsets.keys().collect::<Vec<_>>());
    }
}

fn editable<'a>(
    scene: &'a mut V,
    index: &BTreeMap<String, String>,
    input: &V,
    id: &str,
    span: &mut [i64; 2],
) -> Result<&'a mut V> {
    let path = index.get(id).ok_or("关联对象不存在")?;
    let track = path
        .split("/elements/")
        .next()
        .and_then(|p| scene.pointer(p))
        .ok_or("轨道不存在")?;
    if track["locked"] == true
        || input["locked"]
            .as_array()
            .is_some_and(|ids| ids.iter().any(|v| v == id))
    {
        return Err(format!("关联对象 {id} 已锁定"));
    }
    let e = scene.pointer_mut(path).ok_or("关联对象已删除")?;
    if e["locked"] == true
        || e["animations"].as_object().is_some_and(|o| !o.is_empty())
        || ["transitionIn", "compound", "groupId", "linkGroupId"]
            .iter()
            .any(|k| !e[k].is_null())
    {
        return Err("对象已锁定或含关键帧、转场、组合，请在时间线调整".into());
    }
    let start = ticks(&e["startTime"])?;
    span[0] = span[0].min(start);
    span[1] = span[1].max(start + ticks(&e["duration"])?);
    Ok(e)
}

fn update(e: &mut V, start: i64, span: &mut [i64; 2]) -> Result<()> {
    apply_time(e, "move", start - ticks(&e["startTime"])?)?;
    span[0] = span[0].min(start);
    span[1] = span[1].max(start + ticks(&e["duration"])?);
    Ok(())
}

fn bind_action(
    state: &mut State,
    scene: &mut V,
    index: &BTreeMap<String, String>,
    input: &V,
    changed: &mut BTreeSet<String>,
    span: &mut [i64; 2],
) -> Result<()> {
    let q = &input["edit"];
    let video = text(&q["videoId"], 256)?;
    let audio = text(&q["effectId"], 256)?;
    let v = editable(scene, index, input, &video, span)?;
    let start = ticks(&v["startTime"])?;
    let offset = q["offsetTicks"]
        .as_i64()
        .filter(|t| (-1_200_000..=MAX).contains(t))
        .ok_or("音效偏移无效")?;
    if v["type"] != "video" || offset >= ticks(&v["duration"])? {
        return Err("动作必须落在关联画面内，预入不超过 10 秒".into());
    }
    let s = editable(scene, index, input, &audio, span)?;
    if s["type"] != "audio" {
        return Err("请选择独立音效".into());
    }
    if state.anchors.iter().any(|a| {
        (a.offsets.contains_key(&video) || a.offsets.contains_key(&audio))
            && !(a.id.starts_with("action-") && a.key == video && a.offsets.contains_key(&video))
    }) {
        return Err("该对象已有其他锚点，请先解除".into());
    }
    update(s, start + offset, span)?;
    changed.insert(audio.clone());
    if let Some(existing) = state
        .anchors
        .iter_mut()
        .find(|a| a.id.starts_with("action-") && a.key == video && a.offsets.contains_key(&video))
    {
        if existing.tick != start {
            return Err("动作位置已改变，请重新关联".into());
        }
        existing.offsets.insert(audio, offset);
    } else {
        state.anchors.push(Anchor {
            id: format!("action-{}", text(&input["uid"], 128)?),
            key: video.clone(),
            tick: start,
            offsets: BTreeMap::from([(video, 0), (audio, offset)]),
        });
    }
    Ok(())
}

fn conform(
    state: &mut State,
    scene: &mut V,
    index: &BTreeMap<String, String>,
    input: &V,
    changed: &mut BTreeSet<String>,
    span: &mut [i64; 2],
) -> Result<()> {
    let q = &input["edit"];
    let voice = text(&q["voiceId"], 256)?;
    let caption = text(&q["captionId"], 256)?;
    let duration = ticks(&q["durationTicks"])?;
    let words = q["words"]
        .as_array()
        .filter(|w| (1..=128).contains(&w.len()))
        .ok_or("缺少逐词证据")?;
    let sha = text(&q["sha256"], 64)?;
    if sha.len() != 64 || !sha.bytes().all(|x| x.is_ascii_hexdigit()) || duration == 0 {
        return Err("录音摘要或长度错误".into());
    }
    let content = text(&q["text"], 320)?;
    let normalize = |s: &str| {
        s.chars()
            .filter(|c| c.is_alphanumeric())
            .flat_map(char::to_lowercase)
            .collect::<String>()
    };
    let mut heard = String::new();
    let mut prev = 0;
    for word in words {
        let start = ticks(&word["startTicks"])?;
        let end = ticks(&word["endTicks"])?;
        if start < prev || end <= start || end > duration {
            return Err("词时重叠或越过音频".into());
        }
        heard.push_str(&text(&word["text"], 320)?);
        prev = end;
    }
    if normalize(&content).is_empty() || normalize(&heard) != normalize(&content) {
        return Err("新语音与文案不符".into());
    }
    let audio = editable(scene, index, input, &voice, span)?;
    let start = ticks(&audio["startTime"])?;
    if audio["type"] != "audio"
        || !audio["retime"].is_null()
        || !audio["speed"].is_null()
        || audio["sourceType"] == "url"
    {
        return Err("请选择未变速的本地口播".into());
    }
    audio["mediaId"] = json!(text(&q["mediaId"], 256)?);
    audio["sourceDuration"] = json!(duration);
    audio["duration"] = json!(duration);
    audio["trimStart"] = json!(0);
    audio["trimEnd"] = json!(0);
    update(audio, start, span)?;
    let label = editable(scene, index, input, &caption, span)?;
    let first = ticks(&words[0]["startTicks"])?;
    apply_values(label, &BTreeMap::from([("content".into(), json!(content))]))?;
    label["duration"] = json!(prev - first);
    update(label, start + first, span)?;
    changed.extend([voice.clone(), caption.clone()]);
    let events = q["events"]
        .as_array()
        .filter(|x| x.len() <= 128)
        .ok_or("关联对象数量超限")?;
    for event in events {
        let id = text(&event["id"], 256)?;
        if !changed.insert(id.clone()) {
            return Err("同一对象被多次绑定".into());
        }
        let e = editable(scene, index, input, &id, span)?;
        if !matches!(
            (event["kind"].as_str(), e["type"].as_str()),
            (Some("effect"), Some("audio"))
                | (Some("video"), Some("video" | "image"))
                | (Some("caption" | "emphasis"), Some("text"))
                | (
                    Some("card"),
                    Some("image" | "video" | "text" | "graphic" | "sticker")
                )
        ) {
            return Err("关联类型与对象不符".into());
        }
        update(e, ticks(&event["startTicks"])?, span)?;
    }
    // A video may own effects even if the caller only named its keyword.
    for a in state
        .anchors
        .iter_mut()
        .filter(|a| a.offsets.keys().any(|m| changed.contains(m)))
        .collect::<Vec<_>>()
    {
        if a.id.starts_with("action-") && changed.contains(&a.key) && a.offsets.contains_key(&a.key)
        {
            a.tick = ticks(&clip(scene, index, &a.key)?["startTime"])?;
            for (member, offset) in &a.offsets {
                let target = a.tick.checked_add(*offset).ok_or("锚点越界")?;
                if changed.insert(member.clone()) {
                    update(editable(scene, index, input, member, span)?, target, span)?;
                } else if ticks(&clip(scene, index, member)?["startTime"])? != target {
                    return Err("动作音效与词时冲突".into());
                }
            }
        } else {
            if a.offsets.keys().any(|id| !changed.contains(id)) {
                return Err("关联组不完整，请补齐或解除旧锚点".into());
            }
            let id = a.offsets.keys().next().ok_or("锚点为空")?;
            a.tick = ticks(&clip(scene, index, id)?["startTime"])?;
            for (member, offset) in &mut a.offsets {
                *offset = ticks(&clip(scene, index, member)?["startTime"])? - a.tick;
            }
        }
    }
    let bindings = state
        .extra
        .entry("voiceBindings".to_owned())
        .or_insert(json!({}))
        .as_object_mut()
        .ok_or("换音记录损坏")?;
    if bindings
        .iter()
        .any(|(id, v)| id != &caption && v["voiceId"] == voice)
    {
        return Err("该录音已关联其他字幕".into());
    }
    bindings.insert(caption.clone(),json!({"voiceId":voice,"captionId":caption,"key":text(&q["key"],128)?,"text":content,
       "mediaId":q["mediaId"],"words":words,"startTicks":start,"durationTicks":duration,"events":events,
       "sha256":sha,"authorization":text(&q["authorization"],512)?,"source":text(&q["source"],128)?}));
    Ok(())
}

pub(super) fn apply(
    state: &mut State,
    scene: &mut V,
    index: &BTreeMap<String, String>,
    input: &V,
    changed: &mut BTreeSet<String>,
) -> Result<[i64; 2]> {
    let mut span = [MAX, 0];
    if input["edit"]["op"] == "bindAction" {
        bind_action(state, scene, index, input, changed, &mut span)?
    } else {
        conform(state, scene, index, input, changed, &mut span)?
    }
    validate_lanes(scene, changed)?;
    Ok(span)
}
