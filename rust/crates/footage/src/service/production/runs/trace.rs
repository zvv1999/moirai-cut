//! Read through immutable plan and publication records. Never substitute the current edit for a historical range.
use super::*;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Campaign {
    channel: String,
    from: u64,
    to: u64,
    project_revision: u64,
}
pub(super) fn validate(
    db: &Connection,
    run: &Run,
    creative: &str,
    c: &Campaign,
    metrics: &BTreeMap<String, f64>,
) -> Result<()> {
    ensure!(
        label(&c.channel)
            && c.channel.len() <= 120
            && c.from > 0
            && c.to >= c.from
            && c.to <= 253402300799,
        "请检查投放渠道和统计周期"
    );
    ensure!(
        run.delivery
            .as_ref()
            .is_some_and(|d| d.project_revision == c.project_revision)
            && run.gaps.is_empty(),
        "交付版本不一致或分镜不完整"
    );
    ensure!(
        !metrics.is_empty() && metrics.values().all(|v| v.is_finite() && *v >= 0.),
        "至少需要一项有效投放数据"
    );
    for ev in feedback(db, run)? {
        let old = &ev["event"];
        ensure!(
            old["creativeId"] != creative || old["campaign"] != serde_json::to_value(c)?,
            "同一渠道、创意和周期已经记录"
        );
    }
    Ok(())
}
fn feedback(db: &Connection, r: &Run) -> Result<Vec<Value>> {
    let mut out = vec![];
    for n in 1..=r.revision {
        let ev: Value = store::get(db, LOG, &format!("{}:{n}", r.id))?;
        if ev["event"]["event"] == "feedback" {
            out.push(ev);
        }
    }
    Ok(out)
}
fn plans(db: &Connection) -> Result<Vec<Run>> {
    let mut all = store::list::<Run>(db, RUN)?;
    all.sort_by_key(|r| std::cmp::Reverse(r.at));
    Ok(all)
}
fn native(db: &Connection, r: &Run) -> Result<Value> {
    if !r.cuts.iter().any(|c| c.release_id.starts_with("preview-")) {
        let template = get_version(db, &r.input.rule)?;
        let mut links = json!({});
        if let Some(d) = &template.content.derivation {
            links["recipe"] = json!({"sourceRule":d.pin});
        }
        links["illustrations"] = json!(
            template
                .content
                .slots
                .iter()
                .filter(|slot| slot.purpose == "情境示意")
                .map(|slot| &slot.key)
                .collect::<Vec<_>>()
        );
        return Ok(links);
    }
    Ok(optional::<Value>(db,"director_plan_v1",&r.input.request_id)?.unwrap_or_default()["native"].take())
}
fn pins_for(r: &Run, n: &Value) -> Result<Vec<Pin>> {
    let mut list = vec![r.input.rule.clone()];
    for p in &r.input.assets {
        if !list.contains(p) {
            list.push(p.clone())
        }
    }
    if n["recipe"]["sourceRule"].is_object() {
        let p: Pin = serde_json::from_value(n["recipe"]["sourceRule"].clone())?;
        if !list.contains(&p) {
            list.push(p);
        }
    }
    Ok(list)
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::service::production) struct Filter {
    shot_id: String,
    task_id: String,
}

fn usage(db: &Connection, f: Filter) -> Result<Value> {
    let imported = legacy::Library::load(db)?;
    let sources = store::list::<Source>(db, "source")?
        .into_iter()
        .map(|s| (s.id.clone(), s))
        .collect::<BTreeMap<_, _>>();
    let shots = store::list::<Shot>(db, "shot")?;
    let mut reverse: BTreeMap<(&str, String), Vec<&Shot>> = BTreeMap::new();
    for s in &shots {
        if s.status == "deleted" {
            continue;
        }
        if let Some(src) = sources.get(&s.source_id) {
            for rid in understanding::actions::covered(db, s)? {
                reverse.entry((&src.sha256, rid)).or_default().push(s);
            }
        }
    }
    let mut list = vec![];
    for r in plans(db)? {
        if !f.task_id.is_empty() && r.id != f.task_id {
            continue;
        }
        let n = native(db, &r)?;
        let mut active = pins_for(&r, &n)?;
        if r.input.rule.id.starts_with("instance-") && n["recipe"]["sourceRule"].is_object() {
            active.retain(|p| !p.id.starts_with("instance-"))
        }
        let reference = get_version(db, &r.input.rule)?.content.reference_id;
        let mut cuts = vec![];
        let mut matched = f.shot_id.is_empty();
        for (i, c) in r.cuts.iter().enumerate() {
            let origin = n["origins"]
                .as_array()
                .and_then(|a| {
                    a.iter().find(|v| {
                        v["key"] == c.key && v["receipt"] == c.shot_id && v["sha256"] == c.source_id
                    })
                })
                .unwrap_or(&Value::Null);
            let preview = c.release_id.starts_with("preview-");
            let release = if preview {
                None
            } else {
                optional::<Job>(db, "job", &c.release_id)?.filter(|j| {
                    j.kind == "publish" && j.status == "succeeded" && j.target_id == c.shot_id
                })
            };
            let frozen = match release {
                Some(j) => optional::<Shot>(
                    db,
                    "shot_version",
                    &format!("{}-r{}", c.shot_id, j.revision + 1),
                )?,
                None => None,
            };
            let from = if preview {
                origin["fromTicks"].as_i64()
            } else {
                frozen.as_ref().map(|s| s.start_ticks + c.trim_start)
            };
            let to = from.map(|v| v + c.source_duration.unwrap_or(c.duration_ticks));
            let mut ids = BTreeSet::new();
            if preview && !origin.is_null() {
                let direct = reverse.get(&(c.source_id.as_str(), c.shot_id.clone()));
                let matched = direct.or_else(|| {
                    if origin["sync"] == true || origin["generated"] == true {
                        return None;
                    }
                    let receipt = imported.receipt(&c.source_id, &c.shot_id, from?, to?)?;
                    reverse.get(&(c.source_id.as_str(), receipt.to_owned()))
                });
                if let Some(active) = matched {
                    for s in active {
                        if from
                            .zip(to)
                            .is_some_and(|(a, b)| a < s.end_ticks && b > s.start_ticks)
                        {
                            ids.insert(s.id.clone());
                        }
                    }
                }
            } else if !preview {
                ids.insert(c.shot_id.clone());
            }
            matched |= ids.contains(&f.shot_id);
            let src = if preview {
                sources.values().find(|s| s.sha256 == c.source_id)
            } else {
                sources.get(&c.source_id)
            };
            cuts.push(json!({"key":c.key,"order":i+1,"startTicks":c.start_ticks,"durationTicks":c.duration_ticks,"fromTicks":from,"endTicks":to,"locked":c.locked,
 "shotIds":ids,"sourceId":src.map(|s|&s.id),"sourceName":src.map(|s|s.name.as_str()).or_else(||origin["file"].as_str().and_then(|v|v.rsplit(['/', '\\']).next())),
 "originKind":if origin["sync"]==true{"sync"}else if origin["generated"]==true || n["illustrations"].as_array().is_some_and(|keys|keys.contains(&json!(c.key))){"generated"}else if preview{"observation"}else{"release"},"releaseId":c.release_id,"shotRevision":frozen.as_ref().map(|s|s.revision),
 "receipt":origin["receipt"],"reason":c.reason,"alternatives":origin["alternatives"],"elementId":c.element_id,"keepOriginalAudio":c.keep_original_audio}));
        }
        if !matched {
            continue;
        }
        let display: Vec<_> = active
            .iter()
            .cloned()
            .map(|p| imported.display_pin(p))
            .collect();
        list.push(json!({"id":r.id,"at":r.at,"revision":r.revision,"name":r.input.name,"mode":r.input.mode,"projectId":r.project_id,"projectRevision":r.project_revision,
 "pins":display,"referenceId":imported.reference(&reference),"sourcePins":active,"sourceReferenceId":reference,"sku":n["recipe"]["sku"].as_str().unwrap_or(&r.input.product_id),"status":r.status,"cuts":cuts,"gaps":r.gaps,
 "delivery":r.delivery,"feedback":feedback(db,&r)?}));
    }
    Ok(json!({"runs":list,"ticksPerSecond":TICKS}))
}
pub(in crate::service::production) async fn list(
    State(app): State<Shared>,
    Query(filter): Query<Filter>,
) -> ApiResult<Json<Value>> {
    blocking(move || app.db.transaction(|db| Ok(Json(usage(db, filter)?)))).await
}
fn directory(db: &Connection) -> Result<Value> {
    let imported = legacy::Library::load(db)?;
    let mut uses: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut items = vec![];
    for r in plans(db)? {
        for pin in pins_for(&r, &native(db, &r)?)? {
            let pin = imported.display_pin(pin);
            uses.entry(format!("{}:{}", pin.id, pin.revision))
                .or_default()
                .insert(r.id.clone());
        }
    }
    let mut versions = store::list::<Asset>(db, "creative_revision_v1")?;
    versions.sort_by_key(|a| std::cmp::Reverse((a.at, a.revision)));
    for a in versions {
        if a.id.starts_with("instance-") {
            continue;
        }
        if imported.duplicate(&a.id, a.revision).is_some() {
            continue;
        }
        let content = &a.content;
        let reference = imported.reference(&content.reference_id);
        let used = uses
            .get(&format!("{}:{}", a.id, a.revision))
            .cloned()
            .unwrap_or_default();
        let font = content
            .style
            .as_ref()
            .map(|s| s.font_sha256.as_str())
            .unwrap_or("");
        for id in [font, reference] {
            if !id.is_empty() {
                uses.entry(id.to_owned())
                    .or_default()
                    .extend(used.iter().cloned());
            }
        }
        items.push(json!({"id":a.id,"revision":a.revision,"name":a.name,"kind":assets::template_type(&a),"at":a.at,"sha256":a.sha256,"tasks":used,
 "notes":content.notes,"slotCount":content.slots.len(),"referenceId":reference,"style":content.style,"component":content.component,"grant":content.grant}));
    }
    for (kind, ty) in [
        ("brand_font_v1", "font"),
        ("motion_component_v1", "motion"),
        (reference::FACTS, "reference"),
    ] {
        let mut stmt =
            db.prepare("SELECT id,body FROM records WHERE kind=?1 ORDER BY rowid DESC")?;
        let records = stmt.query_map([kind], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        for row in records {
            let (key, body) = row?;
            let v: Value = serde_json::from_str(&body)?;
            if kind == reference::FACTS && imported.reference(&key) != key {
                continue;
            }
            let title = (kind == reference::FACTS)
                .then(|| imported.title(&key))
                .flatten();
            let name = title
                .or(v["family"].as_str())
                .or(v["title"].as_str())
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    format!(
                        "{} · {} × {} · {}",
                        v["kind"].as_str().unwrap_or("参考"),
                        v["width"],
                        v["height"],
                        key.chars().take(8).collect::<String>()
                    )
                });
            let used = uses.get(&key).cloned().unwrap_or_default();
            items.push(json!({"id":key,"name":name,"revision":1,"kind":ty,"fixed":true,"sha256":v["sha256"],"at":v["created"],"tasks":used,"notes":v["kind"],"slotCount":v["track"].as_array().map_or(0,Vec::len)}));
        }
    }
    let mut policies = editorial::directory(db, &uses)?;
    policies.extend(items);
    Ok(json!({"items":policies}))
}
pub(in crate::service::production) async fn assets(
    State(app): State<Shared>,
) -> ApiResult<Json<Value>> {
    blocking(move || app.db.transaction(|db| Ok(Json(directory(db)?)))).await
}
