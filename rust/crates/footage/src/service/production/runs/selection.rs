use super::*;
fn align(slots: &mut [Slot], words: &[Alignment]) -> Result<()> {
    if words.is_empty() {
        return Ok(());
    }
    let mut cursor = 0;
    let mut end = 0;
    for s in slots.iter_mut() {
        let first = words.get(cursor).context("脚本缺少字词时间")?;
        ensure!(first.key == s.key, "请按规则顺序为每镜绑定字词时间");
        let mut caption = String::new();
        while let Some(w) = words.get(cursor).filter(|w| w.key == s.key) {
            ensure!(
                w.start_ticks >= end && w.end_ticks > w.start_ticks && label(&w.text),
                "口播字词重叠或时间无效"
            );
            end = w.end_ticks;
            caption.push_str(&w.text);
            cursor += 1;
        }
        s.start_ticks = first.start_ticks;
        s.duration_ticks = end - first.start_ticks;
        s.caption = caption;
    }
    ensure!(cursor == words.len(), "存在未绑定字词");
    validate_slots(slots)
}
pub(super) fn eligible(db: &Connection, sku: &str) -> Result<Vec<Value>> {
    let mut items = vec![];
    loop {
        let page = catalog::lookup(
            db,
            &serde_json::from_value(
                json!({"publishedOnly":true,"productId":sku,"limit":200,"offset":items.len()}),
            )?,
        )?;
        let next = page["items"].as_array().context("分镜查询失败")?;
        items.extend(next.iter().cloned());
        if next.len() < 200 {
            break;
        }
    }
    Ok(items)
}
pub(super) fn build(
    db: &Connection,
    input: &Input,
    rule: &Asset,
    assets: &[Asset],
) -> Result<(Vec<Cut>, Vec<Value>)> {
    let mut slots = rule.content.slots.clone();
    align(&mut slots, &input.words)?;
    if input.mode == "script" {
        ensure!(
            slots.iter().all(|s| label(&s.caption)),
            "脚本模式需要逐镜文案或对齐后的字词"
        )
    }
    let previous: Option<Run> = if input.base_task.is_empty() {
        None
    } else {
        Some(store::get(db, RUN, &input.base_task)?)
    };
    if let Some(r) = &previous {
        ensure!(r.input.mode != "preview", "试剪不能用作正式制作的基础任务");
        ensure!(
            r.gaps.is_empty() && r.status != "cancelled",
            "基础制作任务不完整或已取消"
        );
    }
    let mut lock = BTreeSet::new();
    for &n in &input.lock_numbers {
        let s = previous
            .as_ref()
            .and_then(|p| n.checked_sub(1).and_then(|i| p.cuts.get(i)))
            .context("锁定序号不在基础任务中")?;
        ensure!(
            slots.iter().any(|s2| s2.key == s.key),
            "新版本删除了锁定镜头"
        );
        lock.insert(s.key.clone());
    }
    ensure!(
        input
            .choices
            .keys()
            .all(|k| slots.iter().any(|s| &s.key == k)),
        "所选镜头锚点不存在"
    );
    ensure!(
        input
            .source_offsets
            .iter()
            .all(|(k, v)| input.choices.contains_key(k) && *v >= 0),
        "逐镜入点须绑定已选的发布分镜且不能为负"
    );
    for (key, duration) in &input.source_durations {
        let slot = slots
            .iter()
            .find(|s| &s.key == key)
            .context("变速锚点不存在")?;
        ensure!(
            input.source_offsets.contains_key(key)
                && *duration > 0
                && *duration <= slot.duration_ticks
                && i128::from(*duration) * 100 >= i128::from(slot.duration_ticks) * 65,
            "仅支持已指定入点的无声画面以 0.65 至 1 倍速度播放"
        );
    }
    let allowed: BTreeSet<_> = assets
        .iter()
        .filter(|a| a.kind == "rights")
        .filter_map(|a| a.content.grant.as_ref().map(|g| g.asset_ref.as_str()))
        .collect();
    let mut catalog = eligible(db, &input.product_id)?;
    let context: BTreeSet<_> = input.context_keys.iter().collect();
    ensure!(
        slots
            .iter()
            .filter(|s| s.purpose == "情境示意")
            .all(|s| context.contains(&s.key)),
        "合成示意镜不得承担商品证明"
    );
    let mut neutral = BTreeSet::new();
    if !context.is_empty() {
        ensure!(
            input.mode != "preview"
                && !input.product_id.is_empty()
                && context.len() < slots.len()
                && context.len() == input.context_keys.len()
                && context.iter().all(|key| slots.iter().any(|s| &s.key == *key
                    && s.claim.is_empty()
                    && !jobs::requires_capture(&s.purpose, &s.claim))),
            "无商品画面仅可作为明确指定的非证明性辅助镜头"
        );
        for item in eligible(db, "unmatched")? {
            let Some(id) = item["id"].as_str() else {
                continue;
            };
            let Some(review) = optional::<Value>(db, "sku_review_v1", id)? else {
                continue;
            };
            if review["agent"]["neutral"] != true
                || review["start"] != item["startTicks"]
                || review["end"] != item["endTicks"]
                || !review["products"].as_array().is_some_and(Vec::is_empty)
            {
                continue;
            }
            if let Some(release) = item["releaseId"].as_str() {
                neutral.insert(release.to_owned());
                catalog.push(item);
            }
        }
    }
    let capture = |s: &Slot| jobs::requires_capture(&s.purpose, &s.claim);
    let derived = if slots.iter().any(capture) {
        jobs::derived_video_hashes(db)?
    } else {
        BTreeSet::new()
    };
    let allowed_origin = |s: &Slot, item: &Value| {
        let auxiliary = item["releaseId"]
            .as_str()
            .is_some_and(|id| neutral.contains(id));
        (auxiliary == context.contains(&s.key))
            && (!capture(s)
                || item["sourceSha256"]
                    .as_str()
                    .is_some_and(|sha| !derived.contains(sha)))
    };
    let usable: Vec<_> = catalog
        .iter()
        .filter_map(|s| {
            let rid = s["releaseId"].as_str()?;
            if input.mode == "preview"
                && (s["productHint"] != input.review_source_product
                    || !s["semantic"].is_object()
                    || s["semantic"]["dictionaryChanged"] != false
                    || s["productMatches"].as_array().is_none_or(|m| !m.is_empty()))
            {
                return None;
            }
            if !allowed.is_empty() && !allowed.contains(rid) {
                return None;
            }
            let words = json!([
                s["name"],
                s["description"],
                s["details"],
                s["tags"],
                s["holidayTags"],
                s["evidence"]
            ])
            .to_string()
            .to_lowercase();
            Some((rid, s, words))
        })
        .collect();
    let mut cuts = vec![];
    let mut gaps = vec![];
    let mut used = BTreeMap::<String, usize>::new();
    let mut used_groups = BTreeSet::new();
    for s in &slots {
        if (lock.contains(&s.key) || s.locked)
            && let Some(c) = previous
                .as_ref()
                .and_then(|r| r.cuts.iter().find(|c| c.key == s.key))
        {
            if let Some(group) = usable
                .iter()
                .find(|(rid, _, _)| *rid == c.release_id)
                .and_then(|(_, item, _)| item["actionGroup"].as_str())
            {
                used_groups.insert(group.to_owned());
            }
            *used.entry(c.release_id.clone()).or_default() += 1
        }
    }
    for s in &slots {
        let old = previous
            .as_ref()
            .and_then(|r| r.cuts.iter().find(|c| c.key == s.key));
        let chosen = input.choices.get(&s.key);
        if lock.contains(&s.key) || s.locked {
            let mut frozen = old.context("锁定项必须能定位到原版本的片段")?.clone();
            ensure!(
                chosen.is_none_or(|r| r == &frozen.release_id)
                    && s.start_ticks == frozen.start_ticks
                    && s.duration_ticks == frozen.duration_ticks
                    && input
                        .source_offsets
                        .get(&s.key)
                        .is_none_or(|t| *t == frozen.trim_start)
                    && input.source_durations.get(&s.key).is_none_or(
                        |t| *t == frozen.source_duration.unwrap_or(frozen.duration_ticks)
                    )
                    && s.caption == frozen.caption,
                "锁定镜头 {} 与新规则或字词时间冲突",
                s.key
            );
            ensure!(
                usable
                    .iter()
                    .any(|(r, item, _)| *r == frozen.release_id && allowed_origin(s, item)),
                "锁定镜头已下架、SKU 不匹配或缺少授权"
            );
            frozen.locked = true;
            cuts.push(frozen);
            continue;
        }
        let playback = input.source_durations.get(&s.key).copied();
        let source_ticks = playback.unwrap_or(s.duration_ticks);
        let terms = s.query.to_lowercase();
        let previous_scene = cuts
            .last()
            .and_then(|c: &Cut| usable.iter().find(|(r, _, _)| *r == c.release_id))
            .map(|(_, v, _)| &v["semantic"]["reading"]);
        let best = usable
            .iter()
            .filter_map(|(rid, item, haystack)| {
                let sem = &item["semantic"];
                let matched =
                    understanding::semantics::score(sem, &terms).filter(|(score, _)| *score >= 80);
                if !allowed_origin(s, item)
                    || chosen.is_some_and(|selected| selected != rid)
                    || (!input.allow_repeat
                        && (used.contains_key(*rid)
                            || used_groups.contains(item["actionGroup"].as_str()?)))
                    || (matched.is_none()
                        && !terms.split_whitespace().all(|part| haystack.contains(part)))
                {
                    return None;
                }
                if input.mode == "variation" && old.is_some_and(|c| c.release_id == *rid) {
                    return None;
                }
                if !s.claim.is_empty()
                    && (item["unsupportedClaims"]
                        .as_array()
                        .is_some_and(|a| a.contains(&json!(s.claim)))
                        || !item["observation"]["supportedClaims"]
                            .as_array()
                            .is_some_and(|a| a.contains(&json!(s.claim))))
                {
                    return None;
                }
                let extra =
                    item["endTicks"].as_i64()? - item["startTicks"].as_i64()? - source_ticks;
                if extra < 0 || (playback.is_some() && item["keepOriginalAudio"] == true) {
                    return None;
                }
                let purpose = understanding::semantics::score(sem, &s.purpose);
                let next = previous_scene
                    .and_then(|p| p["after"].as_str())
                    .and_then(|q| understanding::semantics::score(sem, q));
                let quality = sem["reading"]["quality"].as_i64().unwrap_or_default();
                let relevance = matched.as_ref().map_or(0, |v| v.0) * 3
                    + purpose.as_ref().map_or(0, |v| v.0)
                    + next.map_or(0, |v| v.0 / 4)
                    + quality / 5;
                let why = matched.or(purpose).map_or_else(
                    || sem["reading"]["intent"].as_str().unwrap_or("").to_owned(),
                    |v| v.1,
                );
                Some((
                    (
                        used.get(*rid).copied().unwrap_or_default(),
                        -relevance,
                        extra,
                        *rid,
                    ),
                    *item,
                    why,
                ))
            })
            .min_by_key(|(key, _, _)| *key);
        let Some(((_, neg_score, extra, rid), item, why)) = best else {
            gaps.push(json!({"key":s.key,"purpose":s.purpose,"query":s.query,"claim":s.claim,"durationTicks":s.duration_ticks,"reason":"没有同时满足发布、商品、授权、时长、证据和去重条件的分镜"}));
            continue;
        };
        let at = input.source_offsets.get(&s.key).copied();
        ensure!(
            at.is_none_or(|t| t <= extra),
            "所选入点超出已发布片段 {}",
            s.key
        );
        *used.entry(rid.to_owned()).or_default() += 1;
        if let Some(group) = item["actionGroup"].as_str() {
            used_groups.insert(group.to_owned());
        }
        cuts.push(Cut {
            key: s.key.clone(),
            element_id: id(),
            release_id: rid.into(),
            shot_id: item["id"].as_str().context("缺少分镜编号")?.into(),
            source_id: item["sourceId"].as_str().context("缺少原片编号")?.into(),
            start_ticks: s.start_ticks,
            duration_ticks: s.duration_ticks,
            source_duration: playback,
            trim_start: match at {
                Some(ticks) => ticks,
                None => optional::<Value>(
                    db,
                    "sku_review_v1",
                    item["id"].as_str().context("缺少分镜")?,
                )?
                .and_then(|r| r["agent"]["atTicks"].as_i64())
                .or_else(|| item["semantic"]["atTicks"].as_i64())
                .map_or(0, |v| {
                    (v - item["startTicks"].as_i64().unwrap_or(0) - s.duration_ticks / 2)
                        .clamp(0, extra)
                }),
            },
            caption: s.caption.clone(),
            locked: false,
            keep_original_audio: item["keepOriginalAudio"] == true,
            reason: if item["semantic"].is_object() {
                format!(
                    "{} · {} · 得分 {} · {} · 证据 {} v{}",
                    s.purpose,
                    why,
                    -neg_score,
                    item["semantic"]["reading"]["evidence"]
                        .as_str()
                        .unwrap_or(""),
                    item["semantic"]["key"].as_str().unwrap_or(""),
                    item["semantic"]["revision"]
                )
            } else {
                format!("{} {}", s.purpose, item["evidence"].as_str().unwrap_or(""))
            },
        });
    }
    Ok((cuts, gaps))
}
