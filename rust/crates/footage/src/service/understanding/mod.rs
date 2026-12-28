//! Moirai owns evidence and reviewed ranges. Media providers only prepare pixels.
use super::*;
use crate::{
    label_review::Suggestion,
    tag_evidence::TagEvidence,
    tag_settings::{TagSettings, current},
};
use hypit::Index;
use rusqlite::{Connection, OptionalExtension};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

pub(super) mod actions;
pub(super) mod archive;
pub(super) mod catalog;
mod evidence;
mod history;
pub(super) mod inspect;
pub(super) mod managed;
pub(super) mod semantics;
#[cfg(test)]
mod tests;

const OBS: &str = "scene_observations_v1";

pub(super) fn router() -> Router<Shared> {
    Router::new()
        .merge(inspect::router())
        .merge(semantics::router())
        .merge(archive::router())
        .merge(managed::router())
        .route("/catalog", get(catalog::search))
        .route("/action-edits", post(actions::edit))
        .route(
            "/work-memory",
            get(history::inventory).post(history::store_rows),
        )
        .route("/sources/{id}/work-memory", post(history::link))
        .route("/sources/{id}/understanding", get(view).post(save))
        .route("/sources/{id}/evidence", post(evidence::make))
        .route(
            "/sources/{id}/evidence/{rev}/{number}",
            get(evidence::image),
        )
}

fn seconds(t: i64) -> f64 {
    t as f64 / TICKS as f64
}
fn optional<T: serde::de::DeserializeOwned>(
    db: &Connection,
    kind: &str,
    id: &str,
) -> Result<Option<T>> {
    let row: Option<String> = db
        .query_row(
            "SELECT body FROM records WHERE kind=?1 AND id=?2",
            [kind, id],
            |r| r.get(0),
        )
        .optional()?;
    row.map(|s| serde_json::from_str(&s).map_err(Into::into))
        .transpose()
}
fn context(db: &Connection, key: &str, revision: Option<&str>) -> Result<(Source, Index)> {
    let src = hypit::eligible(db, key)?;
    let idx = hypit::saved(db, &src)?.context("请先拆镜")?;
    ensure!(
        revision.is_none_or(|r| r == idx.revision),
        "revision_conflict"
    );
    Ok((src, idx))
}

struct Policy {
    products: Vec<Product>,
    settings: TagSettings,
    digest: String,
}
fn policy(db: &Connection) -> Result<Policy> {
    let products = store::list::<Product>(db, "product")?;
    let settings = current(db)?;
    let summary = products::summary(&products);
    let digest = format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&(&settings, summary))?)
    );
    Ok(Policy {
        products,
        settings,
        digest,
    })
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Action {
    start_seconds: f64,
    end_seconds: f64,
    name: String,
    description: String,
    #[serde(default)]
    details: ShotDetails,
    evidence: String,
    #[serde(default)]
    supported_claims: Vec<String>,
    #[serde(default)]
    unsupported_claims: Vec<String>,
    #[serde(default)]
    editing_notes: String,
    #[serde(default)]
    tag_evidence: Vec<TagEvidence>,
    #[serde(default)]
    matches: Vec<Value>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Observation {
    segment: usize,
    #[serde(default)]
    unusable_reason: String,
    actions: Vec<Action>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Submission {
    revision: String,
    dictionary_id: String,
    observations: Vec<Observation>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResultLink {
    shot_id: String,
    start_ticks: i64,
    end_ticks: i64,
    suggestion: bool,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    at: u64,
    dictionary_id: String,
    input: Observation,
    links: Vec<ResultLink>,
    evidence_digests: Vec<String>,
}

fn record_id(index: &Index, n: usize) -> String {
    format!("{}:{n}", index.revision)
}

fn describe(db: &Connection, key: &str) -> Result<Value> {
    let (src, idx) = context(db, key, None)?;
    let policy = policy(db)?;
    let mut saved = BTreeMap::new();
    let mut pending = vec![];
    let mut stale = vec![];
    for n in 0..idx.segments.len() {
        if let Some(r) = optional::<Record>(db, OBS, &record_id(&idx, n))? {
            if r.dictionary_id != policy.digest {
                stale.push(n)
            }
            saved.insert(n, serde_json::to_value(r)?);
        } else if let Some(id) = &idx.segments[n].shot_id
            && let Some(shot) = optional::<Shot>(db, "shot", id)?
            && shot.status != "deleted"
            && shot.start_ticks == idx.segments[n].start_ticks
            && shot.end_ticks == idx.segments[n].end_ticks
            && let semantic = semantics::read(db, &src, &shot, &policy)?
            && semantic["method"].is_string()
            && semantic["method"] != "work-source"
        {
            // Project the current reading into the source view. No second editable record.
            if semantic["dictionaryChanged"] == true {
                stale.push(n);
            }
            let r = &semantic["reading"];
            let suggestion = optional::<Suggestion>(db, "analysis_suggestion", id)?
                .is_some_and(|v| v.base_revision == shot.revision);
            saved.insert(n, json!({
                "at":semantic["at"], "dictionaryId":semantic["dictionaryId"],
                "semanticKey":semantic["key"], "semanticRevision":semantic["revision"],
                "input":{"segment":n, "unusableReason":"", "actions":[{
                    "name":r["action"], "description":r["intent"], "evidence":r["evidence"],
                    "startSeconds":seconds(shot.start_ticks), "endSeconds":seconds(shot.end_ticks),
                    "editingNotes":r["replace"], "unsupportedClaims":r["avoid"]
                }]},
                "links":[{"shotId":id,"startTicks":shot.start_ticks,
                    "endTicks":shot.end_ticks,"suggestion":suggestion}]
            }));
        } else {
            pending.push(n)
        }
    }
    let windows = evidence::windows(&idx);
    let words = inspect::words_for(db, &src.sha256)?;
    let spoken = idx
        .segments
        .iter()
        .map(|s| inspect::spoken(&words, s.start_ticks, s.end_ticks))
        .collect::<Vec<_>>();
    let mut sheets = Vec::new();
    for w in &windows {
        if let Some(sheet) = evidence::existing(db, &idx.revision, w)? {
            sheets.push(sheet);
        }
    }
    Ok(
        json!({"sourceId":key,"sourceSha256":src.sha256,"name":src.name,"productHint":src.product,
        "revision":idx.revision,"segments":idx.segments,"ticksPerSecond":TICKS,
        "windows":windows,"sheets":sheets,"observations":saved,"pending":pending,"dictionaryChanged":stale,
        "priorObservations":history::records(db,&src.sha256)?,
        "material":inspect::summary(db,&src)?,"speechBySegment":spoken,
        "dictionaryId":policy.digest,"tagSettings":policy.settings,"products":products::summary(&policy.products)}),
    )
}

async fn view(State(app): State<Shared>, ApiPath(key): ApiPath<String>) -> ApiResult<Json<Value>> {
    blocking(move || Ok(Json(app.db.transaction(|db| describe(db, &key))?))).await
}

fn build_shot(
    src: &Source,
    idx: &Index,
    segment: usize,
    frames: &[i64],
    input: &Action,
    policy: &Policy,
) -> Result<Shot> {
    let range = &idx.segments[segment];
    ensure!(
        input.start_seconds.is_finite()
            && input.end_seconds.is_finite()
            && input.start_seconds >= 0.
            && input.start_seconds < input.end_seconds
            && input.start_seconds >= seconds(range.start_ticks) - 0.0005
            && input.end_seconds <= seconds(range.end_ticks) + 0.0005,
        "动作时间必须使用原片绝对秒数且位于镜头内"
    );
    let snapped = |s: f64| {
        model::snap(frames, (s * TICKS as f64).round() as i64)
            .clamp(range.start_ticks, range.end_ticks)
    };
    let start = snapped(input.start_seconds);
    let end = snapped(input.end_seconds);
    validate_range(start, end, src.duration_ticks)?;
    ensure!(
        !input.name.trim().is_empty()
            && input.name.len() <= 512
            && !input.description.trim().is_empty()
            && input.description.len() <= 16000
            && !input.evidence.trim().is_empty()
            && input.evidence.len() <= 8000,
        "请提供名称、画面描述和可见依据"
    );
    input.details.validate()?;
    ensure!(
        input.supported_claims.len() + input.unsupported_claims.len() <= 32
            && input.editing_notes.len() <= 4000
            && input
                .supported_claims
                .iter()
                .chain(&input.unsupported_claims)
                .all(|s| s.len() <= 1000 && !s.trim().is_empty()),
        "卖点或剪辑说明无效"
    );
    let mut shot = manual_shot(src);
    shot.start_ticks = start;
    shot.end_ticks = end;
    shot.name = input.name.trim().to_owned();
    shot.description = input.description.trim().to_owned();
    shot.details = input.details.clone();
    shot.evidence = input.evidence.clone();
    shot.unsupported_claims = input.unsupported_claims.clone();
    shot.input_mode = "work".into();
    shot.model_id = "work-vision".into();
    shot.analysis_run_id = record_id(idx, segment);
    let mut tags: Vec<_> = input
        .tag_evidence
        .iter()
        .map(|item| item.tag.clone())
        .collect();
    let mut holidays = tags.clone();
    policy.settings.retain_configured(&mut tags);
    policy.settings.retain_holidays(&mut holidays);
    ensure!(tags.len() <= 40 && holidays.len() <= 30, "标签数量过多");
    let mut evidence = input.tag_evidence.clone();
    for tag in &mut evidence {
        ensure!(
            tag.start_seconds >= input.start_seconds
                && tag.end_seconds <= input.end_seconds
                && tag.start_seconds < tag.end_seconds,
            "标签证据超出动作范围"
        );
        tag.start_seconds = tag.start_seconds.max(seconds(start));
        tag.end_seconds = tag.end_seconds.min(seconds(end));
        ensure!(tag.start_seconds < tag.end_seconds, "标签证据不足一帧");
    }
    shot.tag_evidence = crate::tag_evidence::normalize(
        evidence,
        &tags,
        &holidays,
        seconds(start),
        seconds(end),
        0.,
    );
    ensure!(
        shot.tag_evidence.len() == input.tag_evidence.len(),
        "标签未配置或证据无效，请核对标签词典"
    );
    shot.analyzed_tags = tags.clone();
    shot.tags = tags;
    shot.has_holiday = !holidays.is_empty();
    shot.holiday_tags = holidays;
    let matches = products::parse_matches(
        &json!({"matches":input.matches}).to_string(),
        &policy.products,
    )?;
    shot.product_recognition_status = if policy.products.is_empty() {
        "unconfigured"
    } else if matches.is_empty() {
        "unmatched"
    } else {
        "matched"
    }
    .into();
    products::apply_matches(&mut shot, matches)?;
    Ok(shot)
}

fn commit(db: &Connection, key: &str, req: Submission, frames: &[i64]) -> Result<Value> {
    let (src, idx) = context(db, key, Some(&req.revision))?;
    let policy = policy(db)?;
    ensure!(
        policy.digest == req.dictionary_id,
        "商品或标签配置已变化，请重新读取配置再提交"
    );
    ensure!(
        !req.observations.is_empty() && req.observations.len() <= 24,
        "每次提交 1 到 24 个镜头"
    );
    let windows = evidence::windows(&idx);
    let shots = store::list::<Shot>(db, "shot")?
        .into_iter()
        .filter(|s| s.source_id == key && s.status != "deleted")
        .collect::<Vec<_>>();
    let mut ids = vec![];
    let mut created = 0;
    let mut reused = 0;
    let mut suggestions = 0;
    let mut seen = BTreeSet::new();
    for input in req.observations {
        let n = input.segment;
        ensure!(
            n < idx.segments.len() && seen.insert(n),
            "镜头编号重复或不存在"
        );
        let id = record_id(&idx, n);
        if let Some(old) = optional::<Record>(db, OBS, &id)? {
            ensure!(
                serde_json::to_value(&old.input)? == serde_json::to_value(&input)?,
                "该镜头已有理解结果，请从分镜审核页修改"
            );
            ids.extend(old.links.into_iter().map(|r| r.shot_id));
            reused += 1;
            continue;
        }
        ensure!(
            input.unusable_reason.len() <= 2000
                && input.actions.len() <= 128
                && input.actions.is_empty() != input.unusable_reason.trim().is_empty(),
            "请提交动作片段，或明确说明本镜头没有可用画面的依据"
        );
        let sheets = windows
            .iter()
            .filter(|w| w.segment == n)
            .map(|w| {
                evidence::existing(db, &idx.revision, w)?.context("请先读取该镜头的全部证据图")
            })
            .collect::<Result<Vec<_>>>()?;
        let mut links = vec![];
        let mut ranges = BTreeSet::new();
        for a in &input.actions {
            let mut shot = build_shot(&src, &idx, n, frames, a, &policy)?;
            let (start_ticks, end_ticks) = (shot.start_ticks, shot.end_ticks);
            ensure!(
                ranges.insert((start_ticks, end_ticks)),
                "同一镜头内有重复动作范围"
            );
            ensure!(
                sheets.iter().any(|s| s
                    .times
                    .iter()
                    .any(|&time| time >= seconds(start_ticks) && time < seconds(end_ticks))),
                "动作范围内没有实际采样帧，请先核对证据"
            );
            let previous = shots
                .iter()
                .find(|s| s.start_ticks == start_ticks && s.end_ticks == end_ticks);
            let suggestion = previous.is_some();
            if let Some(old) = previous {
                ensure!(
                    optional::<Suggestion>(db, "analysis_suggestion", &old.id)?.is_none(),
                    "已有待处理的打标建议，请先在分镜页处理"
                );
                shot.id = old.id.clone();
                store::put(
                    db,
                    "analysis_suggestion",
                    &shot.id,
                    &Suggestion {
                        base_revision: old.revision,
                        shot: shot.clone(),
                    },
                )?;
                suggestions += 1;
            } else {
                audit(db, &shot, "work_observation")?;
                store::put(db, "shot", &shot.id, &shot)?;
                created += 1;
            }
            ids.push(shot.id.clone());
            links.push(ResultLink {
                shot_id: shot.id,
                start_ticks,
                end_ticks,
                suggestion,
            });
        }
        store::put(
            db,
            OBS,
            &id,
            &Record {
                at: now(),
                dictionary_id: policy.digest.clone(),
                input,
                links,
                evidence_digests: sheets.into_iter().map(|s| s.digest).collect(),
            },
        )?;
    }
    Ok(json!({"created":created,"suggestions":suggestions,"reused":reused,"shotIds":ids}))
}

async fn save(
    State(app): State<Shared>,
    ApiPath(key): ApiPath<String>,
    Json(req): Json<Submission>,
) -> ApiResult<Json<Value>> {
    ensure_api(!crate::edge::coordinator(), "请在本机素材库中操作")?;
    blocking(move || {
        let (source, _) = app
            .db
            .transaction(|db| context(db, &key, Some(&req.revision)))?;
        crate::service::understanding::managed::original(&app, &source)?;
        let frames = app.media.frame_times(&source)?;
        Ok(Json(
            app.db.transaction(|db| commit(db, &key, req, &frames))?,
        ))
    })
    .await
}
