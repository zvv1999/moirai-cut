//! Edit review candidates only. Receipts and published releases stay immutable.
use super::*;
use crate::domain::ActionRange;
const BOUNDS: &str = "action_bounds_v1";
const LINKS: &str = "action_links_v1";
const OPS: &str = "action_edit_v1";
const GROUP: &str = "action_group_v1";
const SKU: &str = "sku_review_v1";
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct Origin {
    shot_id: String,
    revision: u64,
    receipt: String,
    start: i64,
    end: i64,
}
#[derive(Serialize, Deserialize)]
struct Links {
    op: String,
    origins: Vec<Origin>,
}
#[derive(Serialize, Deserialize)]
struct History {
    before: Vec<Shot>,
    after: Vec<String>,
    undone: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Command {
    action: String,
    shots: Vec<Pin>,
    #[serde(default)]
    at_ticks: Option<i64>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Pin {
    id: String,
    revision: u64,
    #[serde(default)]
    group: Option<String>,
}
fn origins(db: &Connection, s: &Shot) -> Result<Vec<Origin>> {
    if let Some(r) = optional::<Links>(db, LINKS, &s.id)? {
        return Ok(r.origins);
    }
    let original = if s.revision > 1 {
        optional::<Shot>(db, "shot_version", &format!("{}-r1", s.id))?
            .filter(|t| t.analysis_run_id == s.analysis_run_id)
    } else {
        None
    };
    let s = original.as_ref().unwrap_or(s);
    Ok(vec![Origin {
        shot_id: s.id.clone(),
        revision: s.revision,
        receipt: s.analysis_run_id.clone(),
        start: s.start_ticks,
        end: s.end_ticks,
    }])
}
pub(in crate::service) fn group(db: &Connection, s: &Shot) -> Result<String> {
    Ok(optional::<String>(db, GROUP, &s.id)?
        .filter(|g| !g.is_empty())
        .unwrap_or_else(|| format!("{}-{}-{}", s.source_id, s.start_ticks, s.end_ticks)))
}
pub(in crate::service) fn range(
    db: &Connection,
    s: &Shot,
    src: &Source,
    old: (i64, i64),
    range: Option<ActionRange>,
) -> Result<()> {
    if range.is_none() && old == (s.start_ticks, s.end_ticks) {
        return Ok(());
    }
    ensure!(!s.direct_upload, "直接导入的分镜保留完整范围");
    let prev = optional::<ActionRange>(db, BOUNDS, &s.id)?.unwrap_or(ActionRange {
        start: old.0,
        end: old.1,
    });
    let b = range.unwrap_or(ActionRange {
        start: prev.start.min(s.start_ticks),
        end: prev.end.max(s.end_ticks),
    });
    validate_range(b.start, b.end, src.duration_ticks)?;
    ensure!(
        b.start <= s.start_ticks && b.end >= s.end_ticks,
        "动作范围必须覆盖可用区间"
    );
    store::put(db, BOUNDS, &s.id, &b)?;
    store::put(
        db,
        "action_bounds_history_v1",
        &format!("{}:{}", s.id, s.revision),
        &b,
    )
}
pub(super) fn info(db: &Connection, s: &Shot) -> Result<Value> {
    let b = optional::<ActionRange>(db, BOUNDS, &s.id)?
        .filter(|b| b.start <= s.start_ticks && b.end >= s.end_ticks)
        .unwrap_or(ActionRange {
            start: s.start_ticks,
            end: s.end_ticks,
        });
    let link = optional::<Links>(db, LINKS, &s.id)?;
    let review = optional::<Value>(db, SKU, &s.id)?;
    Ok(
        json!({"bounds":b,"beforeTicks":s.start_ticks-b.start,"afterTicks":b.end-s.end_ticks,"group":group(db,s)?,"derived":link.is_some(),"origins":origins(db,s)?,"review":review}),
    )
}
pub(in crate::service) fn covered(db: &Connection, s: &Shot) -> Result<Vec<String>> {
    Ok(origins(db, s)?
        .into_iter()
        .map(|o| o.receipt)
        .filter(|id| !id.is_empty())
        .collect())
}
pub(in crate::service) fn review(
    db: &Connection,
    s: &mut Shot,
    review: Option<crate::domain::SkuReview>,
) -> Result<()> {
    let Some(choice) = review else { return Ok(()) };
    let evidence = choice.evidence.trim();
    ensure!(
        !evidence.is_empty() && evidence.len() <= 1200 && !evidence.chars().any(char::is_control),
        "请填写商品判断的可见依据"
    );
    ensure!(choice.products.len() <= 16, "商品数量过多");
    let (actor, confidence) = if let Some(agent) = &choice.agent {
        ensure!(
            s.revision == 2
                && s.status == "draft"
                && optional::<Value>(db, SKU, &s.id)?.is_none()
                && optional::<Value>(db, "label_confirmation", &s.id)?.is_none(),
            "自动确认只接受未经编辑的新候选"
        );
        ensure!(
            (95..=100).contains(&agent.confidence)
                && agent.neutral == choice.products.is_empty()
                && (s.start_ticks..s.end_ticks).contains(&agent.at_ticks),
            "自动审核缺少商品依据或置信度不足"
        );
        if matches!(s.input_mode.as_str(), "breakdown" | "ffmpeg" | "work") {
            semantics::verify(db, s, &choice, agent)?;
        } else {
            ensure!(agent.receipt_id == s.analysis_run_id, "分镜来源不符");
            let idx: Value = store::get(db, "work_source_index_v1", &s.analysis_run_id)?;
            let src: Source = store::get(db, "source", &s.source_id)?;
            let row = &idx["row"];
            ensure!(
                row["cardSha256"] == agent.card_sha256
                    && row["originalSha256"] == src.sha256
                    && row["receiptId"] == agent.receipt_id
                    && idx["sampleTicks"]
                        .as_array()
                        .is_some_and(|ts| ts.contains(&json!(agent.at_ticks)))
                    && row["originalStartTicks"]
                        .as_i64()
                        .is_some_and(|a| a <= s.start_ticks)
                    && row["originalEndTicks"]
                        .as_i64()
                        .is_some_and(|b| b >= s.end_ticks)
                    && (s.start_ticks..s.end_ticks).contains(&agent.at_ticks),
                "画面证据与原片、时间或分镜范围不一致"
            );
        }
        ("Agent 画面复核", f64::from(agent.confidence) / 100.)
    } else {
        ("人工核对", 1.)
    };
    let mut seen = BTreeSet::new();
    let mut matches = vec![];
    for pin in &choice.products {
        ensure!(seen.insert(pin.id.clone()), "请勿重复选择同一商品");
        let p: Product = store::get(db, "product", &pin.id)?;
        ensure!(
            p.revision == pin.revision && p.alias == pin.alias,
            "商品档案已更新，请重新核对"
        );
        matches.push(products::ProductMatch {
            product_id: p.id,
            alias: p.alias,
            confidence,
            evidence: format!("{actor} · {evidence}"),
            mentions: vec![],
        });
    }
    products::apply_matches(s, matches)?;
    s.product_recognition_status = if s.product_matches.is_empty() {
        "unmatched"
    } else {
        "matched"
    }
    .into();
    let record = json!({"agent":choice.agent,"products":choice.products,"evidence":evidence,"revision":s.revision,"at":now(),"start":s.start_ticks,"end":s.end_ticks});
    store::put(db, SKU, &s.id, &record)?;
    store::put(
        db,
        "sku_review_history_v1",
        &format!("{}:{}", s.id, s.revision),
        &record,
    )
}
fn editable(db: &Connection, s: &Shot) -> Result<()> {
    ensure!(
        !s.direct_upload
            && s.status == "draft"
            && s.output_sha256.is_none()
            && s.published_path.is_none(),
        "只能拆合待审核、未发布的原片分镜"
    );
    ensure!(
        optional::<Value>(db, "label_confirmation", &s.id)?.is_none(),
        "已确认分镜不可拆合"
    );
    Ok(())
}
fn commit(db: &Connection, c: Command) -> Result<Value> {
    ensure!((1..=100).contains(&c.shots.len()), "请选择分镜");
    let mut ids = BTreeSet::new();
    let mut before = Vec::new();
    let grouping = matches!(c.action.as_str(), "group" | "ungroup");
    for p in &c.shots {
        ensure!(ids.insert(p.id.clone()), "重复的分镜");
        let s = store::get::<Shot>(db, "shot", &p.id)?;
        ensure!(
            s.revision == p.revision && s.status != "deleted",
            "revision_conflict"
        );
        if let Some(expected) = &p.group {
            ensure!(*expected == group(db, &s)?, "动作分组已更新，请刷新");
        }
        if grouping {
            ensure!(
                !matches!(
                    s.status.as_str(),
                    "publishing" | "rendering" | "tagging" | "recognizing" | "rejected"
                ),
                "分镜尚不可分组"
            );
        } else {
            editable(db, &s)?;
        }
        before.push(s);
    }
    let jobs = store::list::<Job>(db, "job")?;
    ensure!(
        !jobs.iter().any(|j| ids.contains(&j.target_id)
            && (matches!(j.status.as_str(), "running" | "queued")
                || (!grouping && j.kind == "publish" && j.status == "succeeded"))),
        "存在进行中任务或历史发布，不能替换分镜"
    );
    before.sort_by_key(|t| t.start_ticks);
    let first = &before[0];
    let src: Source = store::get(db, "source", &first.source_id)?;
    ensure!(src.status != "deleted", "原片不可用");
    let op = id();
    if grouping {
        let key = if c.action == "group" {
            ensure!(before.len() > 1, "请至少选择两个分镜");
            op.clone()
        } else {
            String::new()
        };
        for t in &before {
            store::put(db, GROUP, &t.id, &key)?;
        }
        store::put(
            db,
            "action_groups_v1",
            &op,
            &json!({"shots":ids,"group":key,"at":now()}),
        )?;
        return Ok(json!({"ids":ids,"group":key}));
    }
    ensure!(
        before.iter().all(|t| t.source_id == src.id),
        "仅可合并同一原片的相邻区间"
    );
    if c.action == "undo" {
        ensure!(before.len() == 1, "从一个派生分镜撤销");
        let link = optional::<Links>(db, LINKS, &first.id)?.context("找不到可撤销的操作")?;
        let mut h: History = store::get(db, OPS, &link.op)?;
        ensure!(!h.undone, "已经撤销");
        for child in &h.after {
            let mut t = store::get::<Shot>(db, "shot", child)?;
            ensure!(
                t.status == "draft" && t.revision == 1 && !jobs.iter().any(|j| j.target_id == t.id),
                "后续分镜已变更，不能撤销"
            );
            t.status = "deleted".into();
            t.revision += 1;
            audit(db, &t, "undo_action")?;
            store::put(db, "shot", child, &t)?;
        }
        for mut old in h.before.clone() {
            let saved: Shot = store::get(db, "shot", &old.id)?;
            ensure!(
                saved.status == "deleted" && saved.revision == old.revision + 1,
                "revision_conflict"
            );
            old.revision = saved.revision + 1;
            audit(db, &old, "restore_action")?;
            store::put(db, "shot", &old.id, &old)?;
        }
        h.undone = true;
        store::put(db, OPS, &link.op, &h)?;
        return Ok(json!({"ids":h.before.iter().map(|s|&s.id).collect::<Vec<_>>()}));
    }
    let ranges = match c.action.as_str() {
        "split" if before.len() == 1 => {
            let t = c.at_ticks.context("缺少分割位置")?;
            ensure!(t > first.start_ticks && t < first.end_ticks, "切点超出分镜");
            vec![(first.start_ticks, t), (t, first.end_ticks)]
        }
        "merge" if before.len() >= 2 => {
            let tolerance = (TICKS as f64 / src.fps.max(1.)).ceil() as i64;
            ensure!(
                before
                    .windows(2)
                    .all(|a| (a[1].start_ticks - a[0].end_ticks).abs() <= tolerance),
                "只可合并相邻且无明显重叠的分镜"
            );
            ensure!(
                before.iter().all(|t| t.recipe == first.recipe
                    && t.keep_original_audio == first.keep_original_audio
                    && t.is_featured == first.is_featured),
                "画面方案或人工标记不同，请先核对"
            );
            vec![(first.start_ticks, before.last().unwrap().end_ticks)]
        }
        _ => anyhow::bail!("分镜操作或数量不正确"),
    };
    let mut lineage = Vec::new();
    for t in &before {
        for o in origins(db, t)? {
            if !lineage.iter().any(|old: &Origin| old.shot_id == o.shot_id) {
                lineage.push(o);
            }
        }
    }
    let all = store::list::<Shot>(db, "shot")?;
    let mut after = vec![];
    for (index, (start, end)) in ranges.iter().enumerate() {
        validate_range(*start, *end, src.duration_ticks)?;
        ensure!(
            !all.iter().any(|s| s.source_id == src.id
                && s.status != "deleted"
                && !ids.contains(&s.id)
                && s.start_ticks == *start
                && s.end_ticks == *end),
            "已有相同原片区间"
        );
        let mut s = first.clone();
        s.id = id();
        s.revision = 1;
        s.created_at = now();
        s.start_ticks = *start;
        s.end_ticks = *end;
        s.analysis_run_id = op.clone();
        s.input_mode = "action-edit".into();
        s.model_id.clear();
        s.product_matches.clear();
        s.tags.retain(|x| !s.product_tags.contains(x));
        s.product_tags.clear();
        s.product_recognition_status = "unmatched".into();
        s.labels_need_review = true;
        s.tag_evidence.clear();
        s.output_path = None;
        s.quality_issues.clear();
        s.error = None;
        s.name = format!(
            "{} · {}",
            first.name.chars().take(100).collect::<String>(),
            if ranges.len() > 1 {
                format!("片段 {}", index + 1)
            } else {
                "合并".into()
            }
        );
        s.evidence = format!(
            "人工调整范围 · {} 个原始证据区间，请重新核对商品、动作和标签",
            lineage.len()
        );
        if before.len() > 1 {
            s.description = before
                .iter()
                .map(|t| t.description.as_str())
                .collect::<Vec<_>>()
                .join(" / ")
                .chars()
                .take(3900)
                .collect();
            s.details.action = before
                .iter()
                .map(|t| t.details.action.as_str())
                .collect::<Vec<_>>()
                .join(" / ")
                .chars()
                .take(120)
                .collect();
            s.tags.retain(|x| before.iter().all(|t| t.tags.contains(x)));
            s.roles.clear();
            s.analyzed_tags.clear();
            s.holiday_tags.clear();
            s.has_holiday = false;
            s.unsupported_claims = before
                .iter()
                .flat_map(|t| t.unsupported_claims.iter().cloned())
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect();
            ensure!(s.unsupported_claims.len() <= 40, "限制条目过多，请先整理");
        }
        let related = lineage.clone();
        store::put(
            db,
            LINKS,
            &s.id,
            &Links {
                op: op.clone(),
                origins: related,
            },
        )?;
        audit(db, &s, &c.action)?;
        store::put(db, "shot", &s.id, &s)?;
        after.push(s.id);
    }
    for mut t in before.clone() {
        t.status = "deleted".into();
        t.revision += 1;
        audit(db, &t, "replaced_by_action")?;
        store::put(db, "shot", &t.id, &t)?;
    }
    store::put(
        db,
        OPS,
        &op,
        &History {
            before,
            after: after.clone(),
            undone: false,
        },
    )?;
    Ok(json!({"ids":after,"operation":op}))
}
pub(super) async fn edit(
    State(app): State<Shared>,
    Json(c): Json<Command>,
) -> ApiResult<Json<Value>> {
    ensure_api(!crate::edge::coordinator(), "动作操作请使用本机素材库")?;
    blocking(move || app.db.transaction(|db| commit(db, c).map(Json))).await
}

#[cfg(test)]
mod test {
    use super::*;
    use crate::store::Store;
    use std::path::Path;
    #[test]
    fn split_protects_receipts_and_rejects_stale_writes() -> Result<()> {
        let store = Store::open(Path::new(":memory:"))?;
        let (rev, dictionary) = store.transaction(super::super::tests::init)?;
        super::super::tests::submit(&store, super::super::tests::data(&rev, &dictionary))?;
        let t = store
            .list::<Shot>("shot")?
            .into_iter()
            .find(|s| s.start_ticks == 0)
            .unwrap();
        let input =
            json!({"action":"split","shots":[{"id":t.id,"revision":t.revision}],"atTicks":TICKS});
        let call = |v: Value| store.transaction(|db| commit(db, serde_json::from_value(v)?));
        let out = call(input.clone())?;
        assert!(call(input).is_err());
        let key = out["ids"][0].as_str().unwrap();
        let a = store.get::<Shot>("shot", key)?;
        assert_eq!(a.end_ticks, TICKS);
        assert!(a.product_matches.is_empty() && a.labels_need_review);
        assert_eq!(
            store.transaction(|db| covered(db, &a))?,
            vec![t.analysis_run_id]
        );
        let restored = call(json!({"action":"undo","shots":[{"id":key,"revision":a.revision}]}))?;
        assert_eq!(restored["ids"][0], t.id);
        assert_eq!(store.get::<Shot>("shot", &t.id)?.revision, t.revision + 2);
        Ok(())
    }
    #[test]
    fn grouping_preserves_shot_version_and_reduces_selection() -> Result<()> {
        let store = Store::open(Path::new(":memory:"))?;
        let (rev, dictionary) = store.transaction(super::super::tests::init)?;
        super::super::tests::submit(&store, super::super::tests::data(&rev, &dictionary))?;
        let all = store.list::<Shot>("shot")?;
        let pins = all
            .iter()
            .map(|t| json!({"id":t.id,"revision":t.revision}))
            .collect::<Vec<_>>();
        store.transaction(|db| {
            commit(
                db,
                serde_json::from_value(json!({"action":"group","shots":pins}))?,
            )
        })?;
        for t in &all {
            assert_eq!(t.revision, store.get::<Shot>("shot", &t.id)?.revision);
        }
        for (distinct, expected) in [(true, 1), (false, 2)] {
            let result = store.transaction(|db| {
                catalog::lookup(db, &serde_json::from_value(json!({"distinct":distinct}))?)
            })?;
            assert_eq!(result["independentActions"], 1);
            assert_eq!(result["total"], expected);
        }
        Ok(())
    }
}

// A reviewed window may begin or end between frames. Never extend it to
// include unreviewed material when the media worker quantizes a cut.
fn contained_frames(frames: &[i64], start: i64, end: i64, at: i64) -> Result<(i64, i64)> {
    let lo = frames
        .iter()
        .copied()
        .find(|&t| t >= start)
        .context("审核区间缺少入帧")?;
    let hi = frames
        .iter()
        .copied()
        .rev()
        .find(|&t| t <= end)
        .context("审核区间缺少出帧")?;
    ensure!((lo..hi).contains(&at), "逐帧修正后不含审核证据，需复核");
    Ok((lo, hi))
}

pub(in crate::service) fn align_review(
    db: &Connection,
    s: &Shot,
    frames: &[i64],
) -> Result<Option<(i64, i64, Value)>> {
    let Some(mut review) = optional::<Value>(db, SKU, &s.id)? else {
        return Ok(None);
    };
    let Some(at) = review["agent"]["atTicks"].as_i64() else {
        return Ok(None);
    };
    if review["start"] != s.start_ticks
        || review["end"] != s.end_ticks
        || review["agent"]["receiptId"] != s.analysis_run_id
    {
        return Ok(None);
    }
    let (a, b) = contained_frames(frames, s.start_ticks, s.end_ticks, at)?;
    review["start"] = json!(a);
    review["end"] = json!(b);
    Ok(Some((a, b, review)))
}

pub(in crate::service) fn record_alignment(
    db: &Connection,
    s: &Shot,
    mut review: Value,
) -> Result<()> {
    if let Some(old) = optional::<Value>(db, SKU, &s.id)? {
        if old == review {
            return Ok(());
        }
        ensure!(
            old["agent"] == review["agent"]
                && old["products"] == review["products"]
                && old["evidence"] == review["evidence"],
            "审核证据已变化"
        );
        review["alignedFrom"] = json!([old["start"], old["end"]]);
        review["revision"] = json!(s.revision);
        store::put(db, SKU, &s.id, &review)?;
        store::put(
            db,
            "sku_review_history_v1",
            &format!("{}:{}", s.id, s.revision),
            &review,
        )?;
    }
    Ok(())
}

#[test]
fn aligned_evidence_never_grows_and_must_keep_its_frame() {
    let frames = [0, 4004, 8008, 12012, 16016];
    assert_eq!(
        contained_frames(&frames, 1, 15999, 8008).unwrap(),
        (4004, 12012)
    );
    assert_eq!(
        contained_frames(&frames, 4004, 16016, 8008).unwrap(),
        (4004, 16016)
    );
    assert!(contained_frames(&frames, 1, 15999, 1).is_err());
    assert!(contained_frames(&frames, 1, 15999, 12012).is_err());
}
