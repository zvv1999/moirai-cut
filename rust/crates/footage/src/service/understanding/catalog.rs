use super::*;

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub(in crate::service) struct Filter {
    q: String,
    meaning: String,
    tier: String,
    source_id: String,
    distinct: bool,
    speech: String,
    product_id: String,
    candidate_id: String,
    suggested_tag: String,
    source_product: String,
    action: String,
    tag: String,
    published_only: bool,
    min_seconds: f64,
    max_seconds: Option<f64>,
    featured: bool,
    offset: usize,
    limit: Option<usize>,
}

pub(super) async fn search(
    State(app): State<Shared>,
    Query(filter): Query<Filter>,
) -> ApiResult<Json<Value>> {
    blocking(move || Ok(Json(app.db.transaction(|db| lookup(db, &filter))?))).await
}

pub(in crate::service) fn lookup(db: &Connection, f: &Filter) -> Result<Value> {
    ensure!(
        f.min_seconds.is_finite()
            && f.min_seconds >= 0.
            && f.max_seconds
                .is_none_or(|v| v.is_finite() && v >= f.min_seconds),
        "时长范围无效"
    );
    query(db, f, None)
}
pub(in crate::service) fn desk(
    db: &Connection,
    s: &crate::service::Search,
    allowed: &[Shot],
) -> Result<Value> {
    let mut f = Filter {
        meaning: s.q.clone().unwrap_or_default(),
        product_id: s.sku.clone().unwrap_or_default(),
        tier: s.tier.clone().unwrap_or_default(),
        source_id: s.source.clone().unwrap_or_default(),
        distinct: s.distinct.unwrap_or_default(),
        speech: s.speech.clone().unwrap_or_default(),
        featured: s.featured.unwrap_or_default(),
        min_seconds: s.min.unwrap_or_default(),
        max_seconds: s.max,
        ..Filter::default()
    };
    ensure!(
        f.min_seconds >= 0.
            && f.min_seconds.is_finite()
            && f.max_seconds
                .is_none_or(|v| v >= f.min_seconds && v.is_finite()),
        "时长范围无效"
    );
    if let Some((k, v)) = s.more.as_deref().and_then(|v| v.split_once(':')) {
        match k {
            "candidateId" => f.candidate_id = v.into(),
            "sourceProduct" => f.source_product = v.into(),
            "action" => f.action = v.into(),
            "suggestedTag" => f.suggested_tag = v.into(),
            _ => anyhow::bail!("未知筛选项"),
        }
    }
    query(db, &f, Some(allowed))
}
fn query(db: &Connection, f: &Filter, allowed: Option<&[Shot]>) -> Result<Value> {
    let compact = allowed.is_some();
    ensure!(
        matches!(
            f.tier.as_str(),
            "" | "exact" | "related" | "weak" | "all" | "recommended"
        ),
        "未知检索方式"
    );
    let limit = f.limit.unwrap_or(60);
    ensure!((1..=200).contains(&limit), "每页支持 1 到 200 条记录");
    let sources = store::list::<Source>(db, "source")?
        .into_iter()
        .filter(|s| s.status != "deleted")
        .map(|s| (s.id.clone(), s))
        .collect::<BTreeMap<_, _>>();
    let releases = store::list::<Job>(db, "job")?
        .into_iter()
        .filter(|j| j.kind == "publish" && j.status == "succeeded")
        .map(|j| ((j.target_id, j.revision + 1), j.id))
        .collect::<BTreeMap<_, _>>();
    let mut group: BTreeMap<String, (String, usize, usize)> = BTreeMap::new();
    let mut hints = BTreeMap::<String, usize>::new();
    let mut suggestions = BTreeMap::<String, usize>::new();
    let mut candidates = BTreeMap::<String, (String, usize)>::new();
    let mut actions = BTreeMap::<String, usize>::new();
    let mut items = Vec::new();
    let mut total = 0;
    let mut pending = 0;
    let query = f.q.to_lowercase();
    let p = policy(db)?;
    let meaning = f.meaning.trim();
    ensure!(meaning.len() <= 1600, "语义查询过长");
    let speech = f.speech.trim().to_lowercase();
    let mut tiers = BTreeMap::<&str, usize>::new();
    let mut seen = BTreeSet::new();
    let mut transcripts = BTreeMap::new();
    let all;
    let rows = if let Some(v) = allowed {
        v
    } else {
        all = store::list::<Shot>(db, "shot")?;
        &all
    };
    for shot in rows {
        let Some(src) = sources.get(&shot.source_id) else {
            continue;
        };
        if shot.status == "deleted" || (f.featured && !shot.is_featured) {
            continue;
        }
        let release_id = (shot.status == "published" && !shot.labels_need_review)
            .then(|| releases.get(&(shot.id.clone(), shot.revision)))
            .flatten();
        if f.published_only && release_id.is_none() {
            continue;
        }
        if !f.source_id.is_empty() && f.source_id != src.id {
            continue;
        }
        let duration = seconds(shot.end_ticks - shot.start_ticks);
        if duration < f.min_seconds || f.max_seconds.is_some_and(|v| duration > v) {
            continue;
        }
        if !f.tag.is_empty() && !shot.tags.contains(&f.tag) && !shot.holiday_tags.contains(&f.tag) {
            continue;
        }
        let detail = &shot.details;
        let text = [
            shot.name.as_str(),
            &shot.description,
            &detail.subject,
            &detail.action,
            &detail.scene,
            &detail.composition,
            &detail.camera,
            &detail.mood,
            &shot.evidence,
        ]
        .into_iter()
        .chain(shot.tags.iter().map(String::as_str))
        .chain(shot.holiday_tags.iter().map(String::as_str))
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
        if !query.split_whitespace().all(|q| text.contains(q)) {
            continue;
        }
        let mut load_spoken = || -> Result<String> {
            let words = match transcripts.entry(src.sha256.as_str()) {
                std::collections::btree_map::Entry::Occupied(v) => v.into_mut(),
                std::collections::btree_map::Entry::Vacant(v) => {
                    v.insert(inspect::words_for(db, &src.sha256)?)
                }
            };
            Ok(inspect::spoken(words, shot.start_ticks, shot.end_ticks))
        };
        let spoken = if speech.is_empty() {
            None
        } else {
            let text = load_spoken()?;
            if !text.to_lowercase().contains(&speech) {
                continue;
            }
            Some(text)
        };
        // A directory name or free-form tag is never evidence of product identity.
        let info = actions::info(db, shot)?;
        let review = &info["review"];
        let current = review.is_null()
            || (review["start"] == shot.start_ticks
                && review["end"] == shot.end_ticks
                && review["products"].as_array().is_some_and(|all| {
                    all.iter().all(|m| {
                        p.products
                            .iter()
                            .any(|p| p.id == m["id"] && p.revision == m["revision"])
                    })
                }));
        let matches: Vec<_> = shot
            .product_matches
            .iter()
            .filter(|m| {
                current
                    && (!shot.labels_need_review || review.is_object())
                    && shot.product_recognition_status == "matched"
                    && m.confidence >= 0.85
                    && shot.tags.contains(&m.alias)
            })
            .collect();
        if matches.is_empty() {
            pending += 1
        }
        for m in &matches {
            let g = group
                .entry(m.product_id.clone())
                .or_insert_with(|| (m.alias.clone(), 0, 0));
            g.1 += 1;
            g.2 += usize::from(release_id.is_some());
        }
        let hint = src.product.trim();
        if !hint.is_empty() {
            *hints.entry(hint.into()).or_default() += 1;
        }
        let semantic = semantics::read(db, src, shot, &p)?;
        let mut candidate = f.candidate_id.is_empty();
        let mut tagged = f.suggested_tag.is_empty();
        if let Some(a) = semantic["candidates"].as_array() {
            for v in a {
                if let (Some(id), Some(alias)) = (v["productId"].as_str(), v["alias"].as_str()) {
                    candidates
                        .entry(id.into())
                        .or_insert_with(|| (alias.into(), 0))
                        .1 += 1;
                    candidate |= f.candidate_id == id;
                }
            }
        }
        if let Some(tags) = semantic["suggestedTags"].as_array() {
            for tag in tags.iter().filter_map(Value::as_str) {
                *suggestions.entry(tag.into()).or_default() += 1;
                tagged |= f.suggested_tag == tag;
            }
        }
        if !candidate || !tagged {
            continue;
        }
        if !f.source_product.is_empty() && hint != f.source_product {
            continue;
        }
        if f.product_id == "unmatched" {
            if !matches.is_empty() {
                continue;
            }
        } else if !f.product_id.is_empty() && !matches.iter().any(|m| m.product_id == f.product_id)
        {
            continue;
        }
        let action = detail.action.trim();
        if !action.is_empty() {
            *actions.entry(action.into()).or_default() += 1;
        }
        if !f.action.is_empty() && action != f.action {
            continue;
        }
        let matched = semantics::score(&semantic, meaning);
        let literal = !meaning.is_empty()
            && meaning
                .split_whitespace()
                .all(|q| text.contains(&q.to_lowercase()));
        let tier = if meaning.is_empty() || literal {
            "exact"
        } else if let Some((n, _)) = &matched {
            if *n >= 80 { "related" } else { "weak" }
        } else {
            continue;
        };
        *tiers.entry(tier).or_default() += 1;
        if !meaning.is_empty()
            && match f.tier.as_str() {
                "all" => false,
                "" | "recommended" => tier == "weak",
                other => other != tier,
            }
        {
            continue;
        }

        let action_group = info["group"].as_str().context("缺少动作编号")?;
        let new_group = seen.insert(action_group.to_string());
        if meaning.is_empty() && f.distinct && !new_group {
            continue;
        }
        total += 1;
        if !compact && meaning.is_empty() && (total <= f.offset || items.len() == limit) {
            continue;
        }
        let (score, mut why) = matched.unwrap_or_default();
        if literal {
            why = format!("文字包含「{}」", meaning);
        }
        if compact {
            items.push(json!({"id":shot.id,"revision":shot.revision,"tier":tier,"semanticScore":score,"semanticReason":why,
              "action":info,"releaseId":release_id,"candidateSkus":semantic["candidates"],"suggestedTags":semantic["suggestedTags"],
              "reading":semantic["reading"],"matched":matches,"key":semantic["key"],"atTicks":semantic["atTicks"]}));
            continue;
        }
        let observation = if shot.input_mode == "work" {
            optional::<Record>(db,OBS,&shot.analysis_run_id)?.and_then(|r|{
                r.links.iter().zip(r.input.actions.iter()).find(|(l,_)|l.shot_id==shot.id&&l.start_ticks==shot.start_ticks&&l.end_ticks==shot.end_ticks)
                    .map(|(_,a)|json!({"supportedClaims":a.supported_claims,"editingNotes":a.editing_notes,"observedAt":r.at}))
            })
        } else {
            None
        };
        let spoken = match spoken {
            Some(value) => value,
            None => load_spoken()?,
        };
        items.push(json!({"id":shot.id,"name":shot.name,"description":shot.description,"details":detail,
            "tier":tier,"actionGroup":action_group,"actionInfo":info,"semantic":semantic,"semanticScore":score,"semanticReason":why,
            "spoken":spoken,"transcript":optional::<Value>(db,inspect::HEAD,&src.sha256)?,
            "startTicks":shot.start_ticks,"endTicks":shot.end_ticks,"durationSeconds":duration,
            "tags":shot.tags,"holidayTags":shot.holiday_tags,"evidence":shot.evidence,"tagEvidence":shot.tag_evidence,
            "unsupportedClaims":shot.unsupported_claims,"observation":observation,"productMatches":matches,
            "sourceId":src.id,"sourceName":src.name,"productHint":src.product,"sourceSha256":src.sha256,
            "revision":shot.revision,"status":shot.status,"releaseId":release_id,"featured":shot.is_featured,
            "keepOriginalAudio":shot.keep_original_audio,"labelsNeedReview":shot.labels_need_review}));
    }
    let groups:Vec<Value>=group.into_iter().map(|(id,(alias,count,published))|json!({"productId":id,"alias":alias,"count":count,"published":published})).collect();
    if !meaning.is_empty() {
        items.sort_by_key(|v| {
            (
                match v["tier"].as_str() {
                    Some("exact") => 0,
                    Some("related") => 1,
                    _ => 2,
                },
                std::cmp::Reverse(v["semanticScore"].as_i64()),
                v["id"].as_str().unwrap_or_default().to_owned(),
            )
        });
        if f.distinct {
            let mut selected = BTreeSet::new();
            items.retain(|v| {
                selected.insert(
                    v[if compact { "action" } else { "actionInfo" }]["group"]
                        .as_str()
                        .unwrap_or_default()
                        .to_owned(),
                )
            });
            total = items.len();
        }
        if !compact {
            items = items.into_iter().skip(f.offset).take(limit).collect();
        }
    }
    Ok(
        json!({"tiers":tiers,"independentActions":seen.len(),"groups":groups,"unmatched":pending,"sourceProducts":hints,"actions":actions,"suggestedTags":suggestions,
            "candidateGroups":candidates.into_iter().map(|(id,(alias,count))|json!({"productId":id,"alias":alias,"count":count})).collect::<Vec<_>>(),
            "total":total,"items":items,"ticksPerSecond":TICKS}),
    )
}
