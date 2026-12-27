//! Same production records as the editor. Raw evidence can only enter an
//! internal preview. Nothing here creates a release or confirms a product.
use super::*;
mod select;
use select::choose;
const PLAN: &str = "director_plan_v1";
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Decision {
    field: String,
    value: String,
    source: String,
    reason: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    actor: String,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::service::production) struct Request {
    request_id: String,
    name: String,
    sku: String,
    folders: Vec<String>,
    #[serde(default)]
    base_task: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    repair_task: String,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    replace: BTreeSet<usize>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    avoid_labels: BTreeMap<usize, BTreeSet<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    brief_pin: Option<Pin>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    rule_pin: Option<Pin>,
    #[serde(default)]
    lock_numbers: Vec<usize>,
    #[serde(default)]
    exclusions: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    supplements: BTreeMap<usize, String>,
    #[serde(default)]
    edits: BTreeMap<usize, String>,
    #[serde(default)]
    script: Vec<String>,
    #[serde(default)]
    source_hashes: BTreeSet<String>,
    #[serde(default)]
    brief: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    decisions: Vec<Decision>,
    #[serde(default)]
    kind: String,
    draft: Value,
}
pub(in crate::service::production) async fn plan(
    State(app): State<Shared>,
    Json(r): Json<Request>,
) -> ApiResult<Json<Value>> {
    local()?;
    blocking(move || app.db.transaction(|db| make(db, r).map(Json))).await
}
fn clock(s: &Value) -> Result<(i64, i64)> {
    let tr = &s["target_timerange"];
    let start = tr
        .get("start")
        .map_or(Some(0), Value::as_i64)
        .context("时间码无效")?;
    let length = tr["duration"].as_i64().context("时长无效")?;
    ensure!(
        (0..=86_400_000_000).contains(&start) && (1..=86_400_000_000).contains(&length),
        "时间超界"
    );
    let a = (start * 120 + 500) / 1000;
    Ok((a, ((start + length) * 120 + 500) / 1000 - a))
}
fn caption(seg: &Value, m: &Value) -> Result<Value> {
    let (a, d) = clock(seg)?;
    let c: Value = serde_json::from_str(m["content"].as_str().context("字幕为空")?)?;
    let text = c["text"].as_str().context("字幕不可读")?;
    ensure!(label(text), "字幕缺失或过长");
    let source = &m["words"];
    let mut words = vec![];
    let mut cursor = 0;
    for (i, t) in source["text"].as_array().into_iter().flatten().enumerate() {
        let (Some(start), Some(end), Some(w)) = (
            source["start_time"][i].as_i64(),
            source["end_time"][i].as_i64(),
            t.as_str(),
        ) else {
            continue;
        };
        if w.is_empty() || start < 0 || end <= start || end > 3600000 || start * 120 >= d {
            continue;
        }
        // Jianying duplicates the entire sentence on each cut. Keep only its visible slice.
        if let Some(j) = text[cursor..].find(w) {
            cursor += j + w.len();
            words.push(json!({"text":w,"startTicks":a+start*120,"endTicks":a+(end*120).min(d),"source":"project-words"}));
        }
    }
    Ok(
        json!({"key":seg["id"],"startTicks":a,"durationTicks":d,"text":text,"words":words,
        "kind":"caption","y":seg["clip"]["transform"]["y"]}),
    )
}
fn extract(d: &Value) -> Result<(Vec<Value>, Vec<Value>, Vec<Value>)> {
    let mut subs = vec![];
    let mut audio = vec![];
    let mut ignored = vec![];
    for (i, t) in d["tracks"].as_array().context("无轨道")?.iter().enumerate() {
        let k = t["type"].as_str().unwrap_or_default();
        if k == "video" {
            continue;
        }
        let mats = &d["materials"][format!("{k}s")];
        for s in t["segments"].as_array().context("轨道内容缺失")? {
            if s["visible"] == false || t["attribute"].as_i64().unwrap_or(0) & 2 != 0 {
                continue;
            }
            let m = mats
                .as_array()
                .into_iter()
                .flatten()
                .find(|m| m["id"] == s["material_id"]);
            if k == "text" {
                subs.push(caption(s, m.context("字幕引用失效")?)?);
                continue;
            }
            let (a, duration) = clock(s)?;
            if k != "audio" {
                ignored.push(json!({"track":i,"type":k,"at":a,"cause":"缺少独立可编辑源组件"}));
                continue;
            }
            let mat = m.context("音频引用失效")?;
            let kind = match mat["type"].as_str() {
                Some("text_to_audio" | "record" | "voiceover") => "narration",
                Some("sound" | "sound_effect") => "effect",
                _ => {
                    ignored.push(json!({"track":i,"type":mat["type"],"at":a,"cause":"未指定复用的音乐或未知音源"}));
                    continue;
                }
            };
            let volume = s["volume"].as_f64().unwrap_or(1.);
            if volume == 0. {
                continue;
            }
            let file = mat["path"]
                .as_str()
                .context("工程缺少声音资源")?
                .rsplit(['/', '\\'])
                .next()
                .unwrap_or_default();
            ensure!(
                label(file) && (0.0..=64.0).contains(&volume),
                "资源或音量无效"
            );
            audio.push(json!({"key":s["id"],"track":i,"kind":kind,"startTicks":a,"durationTicks":duration,
                "name":mat["name"],"file":file,"source":s["source_timerange"],"speed":s["speed"].as_f64().unwrap_or(1.),
                "gain":volume,"resourceId":s["material_id"]}));
        }
    }
    subs.sort_by_key(|v| v["startTicks"].as_i64());
    audio.sort_by_key(|v| v["startTicks"].as_i64());
    Ok((subs, audio, ignored))
}
fn provenance(r: &Request, sections: &[Value]) -> Result<Value> {
    ensure!(r.decisions.len() <= 100, "制作决定过多");
    for d in &r.decisions {
        ensure!(
            matches!(
                d.field.as_str(),
                "audio" | "duration" | "shots" | "script" | "style" | "selection" | "locks"
            ) && matches!(
                d.source.as_str(),
                "user" | "reference" | "inferred" | "default"
            ) && label(&d.value)
                && label(&d.reason)
                && (d.actor.is_empty() || label(&d.actor)),
            "制作决定缺来源、取值或原因"
        );
    }
    let end = sections
        .last()
        .and_then(|s| {
            s["startTicks"]
                .as_i64()?
                .checked_add(s["durationTicks"].as_i64()?)
        })
        .context("制作决定缺少镜头区间")?;
    let timing = if r.draft["origin"]["editorial"].is_object() {
        "policy"
    } else if r.draft["origin"]["brand"].is_object() {
        "brand"
    } else {
        "reference"
    };
    Ok(json!({
        "version":1,"declared":r.decisions,"brief":r.brief,"parentTask":r.base_task,
        "observed":{"timingSource":timing,"shots":sections.len(),"durationTicks":end,
            "locks":r.lock_numbers,"edits":r.edits,"sku":r.sku},
        "selection":sections.iter().map(|s|json!({"key":s["key"],"query":s["purpose"],
            "source":if s["inferred"]==true {"inferred"} else {"explicit"}})).collect::<Vec<_>>()
    }))
}
fn make(db: &Connection, mut r: Request) -> Result<Value> {
    ensure!(
        valid(&r.request_id)
            && label(&r.name)
            && label(&r.sku)
            && !r.folders.is_empty()
            && r.folders
                .iter()
                .all(|f| label(f) && !f.contains(['/', '\\'])),
        "缺请求编号、SKU 或素材目录"
    );
    ensure!(
        matches!(
            r.kind.as_str(),
            "" | "reference" | "variation" | "script" | "video"
        ),
        "未知任务模式"
    );
    // Cargo can enable serde_json/preserve_order when building the whole kit.
    // Reordering an object must not invalidate a reviewed timeline or its locks.
    let prior_order_hash = digest(&r)?;
    r.draft.sort_all_objects();
    let brief = r
        .brief_pin
        .as_ref()
        .map(|pin| super::super::brief::read_pin(db, pin, true))
        .transpose()?;
    if let Some(entry) = &brief {
        ensure!(entry["sku"] == r.sku, "制作要求与目标商品不一致");
    }
    let request_hash = digest(&r)?;
    if let Some(v) = optional::<Value>(db, PLAN, &r.request_id)? {
        ensure!(
            v["run"]["requestHash"] == request_hash || v["run"]["requestHash"] == prior_order_hash,
            "同一请求的输入已变化，请新建版本"
        );
        let run: Run = store::get(db, RUN, v["run"]["id"].as_str().context("任务号丢失")?)?;
        let mut result = v;
        result["run"] = json!(run);
        return Ok(result);
    }
    ensure!(
        optional::<String>(db, REQUEST, &r.request_id)?.is_none(),
        "请求编号已使用"
    );
    let (mut slots, mut facts) = parse_tracks(&r.draft)?;
    ensure!(
        slots[0].start_ticks == 0
            && slots
                .windows(2)
                .all(|w| w[1].start_ticks == w[0].start_ticks + w[0].duration_ticks),
        "主轨含空隙，请先在剪映补齐"
    );
    let (mut subs, audio, ignored) = extract(&r.draft)?;
    if !r.script.is_empty() {
        ensure!(
            r.script.len() == subs.len() && r.script.iter().all(|s| label(s)),
            "改写脚本需逐段对应，重新配音后方可有声交付"
        );
        for (s, t) in subs.iter_mut().zip(&r.script) {
            if s["text"] != *t {
                s["words"] = json!([]);
                s["text"] = json!(t);
                s["needsVoice"] = json!(true)
            }
        }
    }
    facts["parent"] = r.draft["origin"].clone();
    if r.kind == "video" {
        facts["kind"] = json!("video");
    }
    let policy = editorial::realization(db, &r.draft, &r.sku, &slots, &subs)?;
    let reference_id = if policy.is_some() {
        ensure!(
            r.rule_pin.is_none()
                && r.edits.is_empty()
                && r.lock_numbers.is_empty()
                && r.supplements.is_empty()
                && r.repair_task.is_empty()
                && r.base_task.is_empty(),
            "规则生成独立计划，修改请调整本次脚本条件"
        );
        String::new()
    } else {
        let key = digest(&facts)?;
        store::put(db, reference::FACTS, &key, &facts)?;
        key
    };
    let pinned = r
        .rule_pin
        .as_ref()
        .map(|pin| get_version(db, pin))
        .transpose()?;
    if let Some(a) = &pinned {
        ensure!(
            matches!(a.kind.as_str(), "rule" | "template")
                && a.content.target.is_none()
                && a.content.script.is_none()
                && a.content.slots.len() == slots.len(),
            "该规则请走已发布制作或核对镜头数"
        );
        for (i, (s, t)) in slots.iter().zip(&a.content.slots).enumerate() {
            ensure!(
                s.start_ticks == t.start_ticks
                    && s.duration_ticks == t.duration_ticks
                    && t.claim.is_empty()
                    && t.caption.is_empty(),
                "规则时长、字幕或权益变化，请走已发布制作，不能覆盖原工程同期声"
            );
            if t.locked && !r.lock_numbers.contains(&(i + 1)) {
                r.lock_numbers.push(i + 1);
            }
            ensure!(
                !t.locked || !r.edits.contains_key(&(i + 1)),
                "不能覆盖锁定镜头"
            );
        }
    }
    let mut sections = vec![];
    for (n, slot) in slots.iter_mut().enumerate() {
        let a = slot.start_ticks;
        let end = a + slot.duration_ticks;
        let mut words = vec![];
        let mut lines = vec![];
        for s in &subs {
            let start = s["startTicks"].as_i64().unwrap();
            if start >= end || start + s["durationTicks"].as_i64().unwrap() <= a {
                continue;
            }
            lines.push(s["text"].as_str().unwrap());
            words.extend(
                s["words"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|w| w["startTicks"].as_i64().is_some_and(|b| b >= a && b < end))
                    .cloned(),
            );
        }
        let text = lines.join(" ");
        let purpose = if n == 0 {
            "开场"
        } else if n + 1
            == r.draft["tracks"][facts["track"].as_u64().unwrap() as usize]["segments"]
                .as_array()
                .unwrap()
                .len()
        {
            "收尾"
        } else {
            "展示"
        };
        slot.query = r
            .edits
            .get(&(n + 1))
            .cloned()
            .unwrap_or_else(|| select::purpose(&text, purpose));
        slot.purpose = purpose.into();
        if let Some(a) = &pinned {
            let saved = &a.content.slots[n];
            if !r.edits.contains_key(&(n + 1)) && !saved.query.is_empty() {
                slot.query.clone_from(&saved.query);
            }
            if !saved.purpose.is_empty() {
                slot.purpose.clone_from(&saved.purpose);
            }
            slot.locked = saved.locked;
        }
        if let Some(ref plan) = policy {
            slot.query = plan["shots"][n]["query"].as_str().context("缺意图")?.into();
            slot.purpose = plan["shots"][n]["role"].as_str().context("缺段落")?.into();
        }
        sections.push(json!({"key":slot.key,"startTicks":a,"durationTicks":slot.duration_ticks,
           "caption":text,"words":words,"purpose":slot.query,"inferred":policy.is_none() && !r.edits.contains_key(&(n+1)) && pinned.as_ref().is_none_or(|a|a.content.slots[n].query.is_empty())}));
    }
    ensure!(
        r.edits
            .keys()
            .chain(&r.lock_numbers)
            .all(|n| *n > 0 && *n <= slots.len()),
        "镜头序号越界"
    );
    let mut decisions = provenance(&r, &sections)?;
    if let (Some(pin), Some(entry)) = (&r.brief_pin, brief) {
        decisions["briefPin"] = json!(pin);
        decisions["briefValues"] = entry["values"].clone();
        decisions["briefDigest"] = entry["digest"].clone();
        decisions["attribution"] = entry["attribution"].clone();
    }
    if !r.repair_task.is_empty() {
        decisions["repairOf"] = json!(r.repair_task);
        decisions["replaced"] = json!(r.replace);
    }
    ensure!(
        r.supplements.keys().all(|n| *n > 0
            && *n <= slots.len()
            && !r.lock_numbers.contains(n)
            && !(*n == 1 && r.draft["origin"]["sync"].is_object())),
        "补镜不能覆盖锁镜或同期声"
    );
    let (origins, cuts) = choose(db, &r, &slots, &facts, policy.as_ref())?;
    let rule_key = if policy.is_some() {
        format!("instance-{}", &request_hash[..28])
    } else {
        format!("rule-{}", &digest(&(&reference_id, &slots))?[..28])
    };
    let same = pinned
        .as_ref()
        .map(|a| digest(&a.content.slots))
        .transpose()?;
    let fingerprint = digest(&slots)?;
    let rule = if let Some(a) = pinned.filter(|_| same.as_ref() == Some(&fingerprint)) {
        a
    } else {
        match optional::<Asset>(db, "creative_head_v1", &rule_key)? {
            Some(a) if digest(&a.content.slots)? == digest(&slots)? => a,
            Some(_) => anyhow::bail!("母版已有人工变更，需显式指定版本"),
            None => assets::update(
                db,
                assets::Edit {
                    id: rule_key,
                    base_revision: 0,
                    name: format!("{} · 镜位模板", r.name),
                    kind: "template".into(),
                    content: assets::Content {
                        slots,
                        reference_id: reference_id.clone(),
                        notes: "工程切点与语义目的。跨商品使用须替换口播、字幕和权益。".into(),
                        ..Default::default()
                    },
                },
            )?,
        }
    };
    let input: Input = serde_json::from_value(
        json!({"requestId":r.request_id,"name":r.name,"mode":"preview",
        "reviewSourceProduct":r.sku,"rule":{"id":rule.id,"revision":rule.revision},"baseTask":r.base_task,"lockNumbers":r.lock_numbers}),
    )?;
    let run = Run {
        id: id(),
        project_id: id(),
        at: now(),
        revision: 1,
        input,
        request_hash,
        cuts,
        gaps: vec![],
        status: "ready".into(),
        project_revision: 0,
        external: BTreeMap::new(),
        delivery: None,
    };
    let mut native = json!({"version":1,"title":r.name,"brief":r.brief,"kind":r.kind,"sections":sections,"origins":origins,"issues":ignored,"audio":audio,
        "decisions":decisions,"outputs":[],"recipe":{"sku":r.sku,"folders":r.folders,"rule":rule.id,"ruleRevision":rule.revision,"sourceRule":r.rule_pin,"locks":r.lock_numbers,"edits":r.edits,"parent":r.base_task,"clock":TICKS},
        "reference":{"id":reference_id,"fps":facts["fps"],"sha256":facts["sha256"],"origin":facts["parent"]},"captions":subs});
    if let Some(plan) = policy {
        native["recipe"]["sourceRule"] = r.draft["origin"]["editorial"]["pin"].clone();
        native["recipe"]["structure"] = plan["sections"].clone();
        native["recipe"]["scope"] = "独立编排".into();
    }
    let out = json!({"run":run,"rule":rule,"assets":[],"native":native});
    receipt(
        db,
        &run,
        json!({"event":"direct","referenceId":reference_id,"kind":r.kind,"decisions":decisions}),
    )?;
    store::put(db, REQUEST, &r.request_id, &run.id)?;
    store::put(db, PLAN, &r.request_id, &out)?;
    Ok(out)
}

fn parse_tracks(draft: &Value) -> Result<(Vec<super::super::assets::Slot>, Value)> {
    let track = draft["origin"]
        .get("mainTrack")
        .map(|v| v.as_u64().context("无效主轨编号"))
        .transpose()?
        .map(usize::try_from)
        .transpose()?;
    reference::parse(draft, track)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn extraction_never_guesses_products() {
        assert_eq!(select::purpose("一次按压", "展示"), "一次按压");
        assert_eq!(select::purpose("回购", "开场"), "回购");
    }
    #[test]
    fn decision_evidence_distinguishes_instruction_from_effect() {
        let mut request: Request=serde_json::from_value(json!({"requestId":"v3","name":"test","sku":"b","baseTask":"old","folders":["a"],"draft":{},"decisions":[{"field":"duration","value":"15s","source":"user","actor":"editor","reason":"需要短版"}]})).unwrap();
        let rows = [
            json!({"key":"s1","startTicks":0,"durationTicks":120000,"purpose":"开场","inferred":true}),
        ];
        let p = provenance(&request, &rows).unwrap();
        assert_eq!(p["parentTask"], "old");
        assert_eq!(p["observed"]["durationTicks"], 120000);
        assert_eq!(p["declared"][0]["value"], "15s");
        assert_eq!(p["selection"][0]["source"], "inferred");
        request.decisions[0].source = "untrusted".into();
        assert!(provenance(&request, &rows).is_err());
    }
    #[test]
    fn project_word_evidence_discards_other_cuts_and_unaligned_words() {
        let sub = json!({"id":"a","target_timerange":{"start":1000000,"duration":500000}});
        let m = json!({"content":"{\"text\":\"岩茶\"}","words":{"text":["其他","岩","茶","。"],"start_time":[0,0,205,500],"end_time":[0,200,530,530]}});
        let row = caption(&sub, &m).unwrap();
        assert_eq!(row["words"].as_array().unwrap().len(), 2);
        assert_eq!(row["words"][0]["startTicks"], 120000);
        assert_eq!(row["words"][1]["endTicks"], 180000);
    }
    #[test]
    fn multitrack_reference_requires_a_valid_main_and_preserves_other_track_facts() {
        let segment = json!({"target_timerange":{"duration":1000000,"start":0}});
        let track = json!({"type":"video","segments":[segment]});
        let mut doc = json!({"tracks":[track.clone(), track],"origin":{}});
        assert!(parse_tracks(&doc).is_err());
        doc["origin"]["mainTrack"] = json!(1);
        let (slots, facts) = parse_tracks(&doc).unwrap();
        assert_eq!(slots[0].key, "t1-s1");
        assert_eq!(facts["tracks"].as_array().unwrap().len(), 2);
        doc["origin"]["mainTrack"] = json!(2);
        assert!(parse_tracks(&doc).is_err());
    }

    #[test]
    fn reference_order_has_no_effect_on_idempotency() {
        let request = |draft: Value| {
            serde_json::from_value::<Request>(
                json!({"requestId":"v1","sku":"a","name":"one","folders":["root"],"draft":draft}),
            )
            .unwrap()
        };
        let mut a = request(json!({"a":{"q":4,"o":2},"b":3}));
        let mut b = request(json!({"b":3,"a":{"o":2,"q":4}}));
        a.draft.sort_all_objects();
        b.draft.sort_all_objects();
        assert_eq!(digest(&a).unwrap(), digest(&b).unwrap());
        b.draft["a"]["o"] = json!(9);
        assert_ne!(digest(&a).unwrap(), digest(&b).unwrap());
    }
}
