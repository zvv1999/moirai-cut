//! Index matched source-time evidence even when the external original is offline.
//! These records are never releases and cannot be used to confirm an SKU.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
const INDEX: &str = "work_source_index_v1";
const CARD: &str = "work_source_card_v1";
const READ: &str = "work_source_reading_v1";
const REV: &str = "work_source_revision_v1";
const RANGE: &str = "work_source_range_v1";
pub(super) fn router() -> Router<Shared> {
    Router::new()
        .route("/work-archive", get(search).post(link))
        .route("/work-archive/shortlist", post(shortlist))
        .route("/work-archive/readings", post(write))
        .route("/work-archive/cards/{hash}", get(image))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Match {
    sample_ticks: Vec<i64>,
    sha256: String,
    receipt_id: String,
    file: String,
    card: String,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Item {
    #[serde(default)]
    sample_ticks: Vec<i64>,
    file: String,
    row: history::Row,
}
#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Reading {
    action: String,
    text: String,
    frame: u8,
    role: String,
    intent: String,
    terms: Vec<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Edit {
    receipt_id: String,
    card_sha256: String,
    base_revision: u64,
    reading: Reading,
}
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Search {
    meaning: String,
    folder: String,
    pending_only: bool,
    offset: usize,
    limit: Option<usize>,
}
fn safe(v: &str) -> bool {
    !v.trim().is_empty() && v.len() <= 1800 && !v.contains('\0')
}
fn bind(db: &Connection, items: Vec<Match>) -> Result<Value> {
    ensure!((1..=16).contains(&items.len()), "每组最多关联 16 张证据图");
    let mut created = 0;
    let total = items.len();
    for m in items {
        ensure!(
            safe(&m.file)
                && !m.file.contains(['\\', ':'])
                && m.file.split('/').all(|p| safe(p) && !p.starts_with('.')),
            "请使用素材根目录内的相对名称"
        );
        let row = history::records(db, &m.sha256)?
            .into_iter()
            .find(|r| {
                r.receipt_id == m.receipt_id
                    && r.original_sha256 == m.sha256
                    && r.media_sha256 == m.sha256
                    && r.original_start_ticks == r.from_ticks
                    && r.original_end_ticks == r.to_ticks
            })
            .context("原片与 Agent 回执不匹配")?;
        ensure!(
            m.sample_ticks.is_empty()
                || (m.sample_ticks.len() == 3
                    && m.sample_ticks.windows(2).all(|w| w[0] <= w[1])
                    && m.sample_ticks
                        .iter()
                        .all(|v| (row.from_ticks..=row.to_ticks).contains(v))),
            "采样时间超出回执范围"
        );
        let bytes = STANDARD.decode(&m.card)?;
        ensure!(
            bytes.len() <= 524288
                && bytes.starts_with(&[0xff, 0xd8, 0xff])
                && format!("{:x}", Sha256::digest(&bytes)) == row.card_sha256,
            "证据图校验失败"
        );
        if let Some(old) = optional::<Item>(db, INDEX, &m.receipt_id)? {
            ensure!(old.row == row, "关联的时间或内容已变");
            ensure!(
                old.sample_ticks.is_empty() || old.sample_ticks == m.sample_ticks,
                "回执的采样时间已变更"
            );
            if old.file == m.file && old.sample_ticks == m.sample_ticks {
                continue;
            }
        }
        store::put(db, CARD, &row.card_sha256, &m.card)?;
        store::put(
            db,
            INDEX,
            &m.receipt_id,
            &Item {
                file: m.file,
                row,
                sample_ticks: m.sample_ticks,
            },
        )?;
        created += 1;
    }
    Ok(json!({"linked":created,"reused":total-created}))
}
fn save(db: &Connection, rows: Vec<Edit>) -> Result<Value> {
    ensure!(
        (1..=100).contains(&rows.len()),
        "请提交 1 至 100 条复核结果"
    );
    let mut seen = BTreeSet::new();
    let mut created = 0;
    for e in rows {
        let id = e.receipt_id;
        let item: Item = store::get(db, INDEX, &id)?;
        let r = e.reading;
        ensure!(
            seen.insert(id.clone())
                && item.row.card_sha256 == e.card_sha256
                && safe(&r.action)
                && safe(&r.intent)
                && r.text.len() <= 1024
                && (1..=3).contains(&r.frame)
                && matches!(
                    r.role.as_str(),
                    "开场" | "过程" | "展示" | "收尾" | "过渡" | "证明"
                )
                && (1..=16).contains(&r.terms.len())
                && r.terms.iter().all(|q| safe(q)),
            "回执、画面依据或字段无效"
        );
        let old = optional::<Value>(db, READ, &id)?.unwrap_or(Value::Null);
        if old["reading"] == serde_json::to_value(&r)? {
            continue;
        }
        let rev = old["revision"].as_u64().unwrap_or(0);
        ensure!(rev == e.base_revision, "revision_conflict");
        let v = json!({"receiptId":id,"cardSha256":e.card_sha256,"revision":rev+1,"reading":r,"at":now()});
        store::put(db, READ, &id, &v)?;
        store::put(db, REV, &format!("{}:{}", id, rev + 1), &v)?;
        if rev > 0 {
            let p = policy(db)?;
            for current in store::list::<Shot>(db, "shot")?.into_iter().filter(|s| {
                s.input_mode == "work-import"
                    && s.analysis_run_id == id
                    && matches!(s.status.as_str(), "draft" | "review" | "tag_review")
            }) {
                if optional::<Suggestion>(db, "analysis_suggestion", &current.id)?.is_some() {
                    continue;
                }
                let src: Source = store::get(db, "source", &current.source_id)?;
                let evidence = reuse(db, &src, &current, &p)?;
                if !evidence["atTicks"].is_i64() {
                    continue;
                }
                let mut proposed = current.clone();
                history::apply_reading(&mut proposed, &evidence, &p)?;
                proposed.product_recognition_status = current.product_recognition_status;
                store::put(
                    db,
                    "analysis_suggestion",
                    &current.id,
                    &Suggestion {
                        base_revision: current.revision,
                        shot: proposed,
                    },
                )?;
            }
        }
        created += 1;
    }
    Ok(json!({"created":created,"reused":seen.len()-created}))
}
pub(super) fn remember_range(db: &Connection, t: &Shot, row: &history::Row) -> Result<()> {
    if t.input_mode == "work-import"
        && t.analysis_run_id == row.receipt_id
        && row.media_sha256 == row.original_sha256
    {
        store::put(
            db,
            RANGE,
            &t.id,
            &(row.receipt_id.as_str(), t.start_ticks, t.end_ticks),
        )?;
    }
    Ok(())
}
// An exact original, receipt and snapped interval are required. Edits invalidate this match.
pub(super) fn reuse(db: &Connection, s: &Source, t: &Shot, p: &Policy) -> Result<Value> {
    if t.input_mode != "work-import"
        || optional::<(String, i64, i64)>(db, RANGE, &t.id)?
            != Some((t.analysis_run_id.clone(), t.start_ticks, t.end_ticks))
    {
        return Ok(Value::Null);
    }
    let Some(item) = optional::<Item>(db, INDEX, &t.analysis_run_id)? else {
        return Ok(Value::Null);
    };
    if s.sha256 != item.row.original_sha256 {
        return Ok(Value::Null);
    }
    let Some(record) = optional::<Value>(db, READ, &t.analysis_run_id)? else {
        return Ok(Value::Null);
    };
    let r: Reading = serde_json::from_value(record["reading"].clone())?;
    let tags = semantics::suggestions(&[], &r.terms, &[&r.action], &p.settings);
    let at = item
        .sample_ticks
        .get(usize::from(r.frame) - 1)
        .filter(|v| (t.start_ticks..t.end_ticks).contains(v));
    Ok(
        json!({"method":"work-source","key":t.analysis_run_id,"revision":record["revision"],"reading":r,"framing":item.row.framing,"atTicks":at,"suggestedTags":tags,"dictionaryChanged":false,"candidates":[]}),
    )
}
// Reuse a four-frame reading only for a verified subclip of the same receipt.
// Its evidence time refers to the subclip, not to frame numbers on the archive card.
fn subclips(db: &Connection, p: &Policy) -> Result<BTreeMap<String, Value>> {
    let mut map = BTreeMap::new();
    for t in store::list::<Shot>(db, "shot")? {
        if t.input_mode != "work-import" || t.status == "deleted" {
            continue;
        }
        let s: Source = store::get(db, "source", &t.source_id)?;
        if s.status == "deleted" {
            continue;
        }
        let v = semantics::read(db, &s, &t, p)?;
        if v.is_null() || v["method"] == "work-source" {
            continue;
        }
        for row in history::records(db, &s.sha256)? {
            if row.receipt_id == t.analysis_run_id
                && (t.start_ticks - row.from_ticks).abs() <= TICKS / 12
                && (t.end_ticks - row.to_ticks).abs() <= TICKS / 12
            {
                map.insert(row.receipt_id,json!({"shotId":t.id,"key":v["key"],"revision":v["revision"],"reading":v["reading"],"suggestedTags":v["suggestedTags"]}));
            }
        }
    }
    Ok(map)
}
pub(in crate::service) fn for_director(db: &Connection) -> Result<Value> {
    collect(db, &Search::default(), usize::MAX)
}
fn lookup(db: &Connection, f: Search) -> Result<Value> {
    let limit = f.limit.unwrap_or(24);
    ensure!(
        (1..=100).contains(&limit) && f.meaning.len() <= 1600,
        "页长或查询不合规"
    );
    collect(db, &f, limit)
}
fn collect(db: &Connection, f: &Search, limit: usize) -> Result<Value> {
    let p = policy(db)?;
    let existing = subclips(db, &p)?;
    let mut files = BTreeSet::new();
    let mut folders = BTreeMap::<String, usize>::new();
    let mut items = Vec::new();
    let mut detailed = 0;
    let mut reviewed = 0;
    let index = store::list::<Item>(db, INDEX)?;
    let count = index.len();
    for item in index {
        let row = item.row;
        files.insert(row.original_sha256.clone());
        let folder = item.file.split_once('/').map_or("根目录", |v| v.0);
        *folders.entry(folder.into()).or_default() += 1;
        let saved = optional::<Value>(db, READ, &row.receipt_id)?.unwrap_or(Value::Null);
        let mut v = if let Some(clip) = existing.get(&row.receipt_id) {
            detailed += 1;
            clip.clone()
        } else if saved.is_object() {
            reviewed += 1;
            let r: Reading = serde_json::from_value(saved["reading"].clone())?;
            let tags = semantics::suggestions(&[], &r.terms, &[&r.action], &p.settings);
            json!({"reading":r,"suggestedTags":tags,"atTicks":item.sample_ticks.get(usize::from(r.frame)-1)})
        } else {
            json!({})
        };
        if (!f.folder.is_empty() && folder != f.folder)
            || (f.pending_only && v["reading"].is_object())
        {
            continue;
        }
        v["baseRevision"] = json!(saved["revision"].as_u64().unwrap_or(0));
        v["sampleTicks"] = json!(item.sample_ticks);
        v["file"] = json!(item.file);
        v["source"] = json!(row);
        if !f.meaning.trim().is_empty() {
            let Some((score, why)) = semantics::score(&v, f.meaning.trim()) else {
                continue;
            };
            v["score"] = json!(score);
            v["why"] = json!(why);
        }
        items.push(v);
    }
    items.sort_by(|a, b| {
        b["score"]
            .as_i64()
            .cmp(&a["score"].as_i64())
            .then_with(|| a["file"].as_str().cmp(&b["file"].as_str()))
            .then_with(|| {
                a["source"]["fromTicks"]
                    .as_i64()
                    .cmp(&b["source"]["fromTicks"].as_i64())
            })
    });
    Ok(
        json!({"count":count,"sources":files.len(),"folders":folders,"reviewed":reviewed,"detailed":detailed,"pending":count-detailed-reviewed,"total":items.len(),"items":items.into_iter().skip(f.offset).take(limit).collect::<Vec<_>>()}),
    )
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Brief {
    #[serde(default)]
    folder: String,
    slots: Vec<Slot>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Slot {
    query: String,
    duration_ticks: i64,
}

// Select source ranges for review, never release IDs. Assign the scarcest queries first.
fn propose(db: &Connection, brief: Brief) -> Result<Value> {
    ensure!(
        (1..=32).contains(&brief.slots.len()) && brief.folder.len() <= 1024,
        "需要 1 至 32 个镜头"
    );
    let page = collect(
        db,
        &Search {
            folder: brief.folder.clone(),
            ..Search::default()
        },
        usize::MAX,
    )?;
    let all = page["items"].as_array().context("缺少原片索引")?;
    let mut lists = Vec::new();
    for slot in &brief.slots {
        ensure!(
            safe(&slot.query)
                && slot.query.len() <= 1600
                && (1..=TICKS * 3600).contains(&slot.duration_ticks),
            "选镜条件不合规"
        );
        let mut by_source = BTreeMap::new();
        for v in all {
            let s = &v["source"];
            let from = s["originalStartTicks"].as_i64().context("原片起点缺失")?;
            let to = s["originalEndTicks"].as_i64().context("原片终点缺失")?;
            if to - from < slot.duration_ticks {
                continue;
            }
            let Some((score, why)) = semantics::score(v, &slot.query) else {
                continue;
            };
            let hash = s["originalSha256"].as_str().context("原片摘要缺失")?;
            if score < 80 {
                continue;
            }
            let entry = by_source.entry(hash).or_insert((score, why.clone(), v));
            if score > entry.0 {
                *entry = (score, why, v)
            }
        }
        let mut options = by_source.into_iter().collect::<Vec<_>>();
        options.sort_by_key(|(_, item)| std::cmp::Reverse(item.0));
        lists.push(options);
    }
    let mut order = (0..lists.len()).collect::<Vec<_>>();
    order.sort_by_key(|&i| lists[i].len());
    let mut used = BTreeSet::new();
    let mut rows = vec![Value::Null; lists.len()];
    let mut gaps = Vec::new();
    for i in order {
        let slot = &brief.slots[i];
        let mut row = json!({"index":i+1,"query":slot.query,"durationTicks":slot.duration_ticks,"matchingSources":lists[i].len()});
        if let Some((_, (score, why, v))) = lists[i].iter().find(|(hash, _)| used.insert(*hash)) {
            let s = &v["source"];
            let from = s["originalStartTicks"].as_i64().context("缺少原片起点")?;
            let to = s["originalEndTicks"].as_i64().context("缺少原片终点")?;
            let anchor = v["atTicks"].as_i64().unwrap_or(from + (to - from) / 2);
            let start = (anchor - slot.duration_ticks / 2).clamp(from, to - slot.duration_ticks);
            row["candidate"] = json!({"file":v["file"],"originalSha256":s["originalSha256"],"receiptId":s["receiptId"],"cardSha256":s["cardSha256"],"score":score,"reason":why,"action":v["reading"]["action"],"startTicks":start,"endTicks":start+slot.duration_ticks,"evidenceTicks":v["atTicks"]});
        } else {
            gaps.push(i + 1);
        }
        rows[i] = row;
    }
    gaps.sort_unstable();
    Ok(
        json!({"status":"review","ticksPerSecond":TICKS,"folder":brief.folder,"inspected":all.len(),"pending":page["pending"],"slots":rows,"gaps":gaps}),
    )
}
async fn shortlist(State(app): State<Shared>, Json(brief): Json<Brief>) -> ApiResult<Json<Value>> {
    blocking(move || app.db.transaction(|db| propose(db, brief)).map(Json)).await
}
async fn link(State(app): State<Shared>, Json(batch): Json<Vec<Match>>) -> ApiResult<Json<Value>> {
    ensure_api(!crate::edge::coordinator(), "仅本机可关联原片")?;
    blocking(move || app.db.transaction(|db| bind(db, batch)).map(Json)).await
}
async fn write(State(app): State<Shared>, Json(rows): Json<Vec<Edit>>) -> ApiResult<Json<Value>> {
    ensure_api(!crate::edge::coordinator(), "仅本机可写入复核记录")?;
    blocking(move || app.db.transaction(|db| save(db, rows)).map(Json)).await
}
async fn search(State(app): State<Shared>, Query(f): Query<Search>) -> ApiResult<Json<Value>> {
    blocking(move || app.db.transaction(|db| lookup(db, f)).map(Json)).await
}
async fn image(State(app): State<Shared>, ApiPath(k): ApiPath<String>) -> ApiResult<Response> {
    blocking(move || {
        let card: String = app.db.transaction(|db| store::get(db, CARD, &k))?;
        let bytes = STANDARD.decode(card)?;
        ensure!(format!("{:x}", Sha256::digest(&bytes)) == k, "证据图不完整");
        Ok((
            [
                (header::CONTENT_TYPE, "image/jpeg"),
                (header::CACHE_CONTROL, "private, no-store"),
            ],
            bytes,
        )
            .into_response())
    })
    .await
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn an_archive_record_requires_verified_pixels_and_never_creates_a_release() -> Result<()> {
        let db = Store::open(Path::new(":memory:"))?;
        let bytes = [0xff, 0xd8, 0xff, 42];
        let k = format!("{:x}", Sha256::digest(bytes));
        let src = "a".repeat(64);
        let id = "b".repeat(64);
        let row: history::Row = serde_json::from_value(
            json!({"mediaSha256":src,"originalSha256":src,"receiptId":id,"cardSha256":k,"fromTicks":0,"toTicks":120000,"originalStartTicks":0,"originalEndTicks":120000,"label":"动作","framing":"中景"}),
        )?;
        db.transaction(|c| store::put(c, "work_history_v2", &src, &vec![row]))?;
        let link = |file: &str, card: &[u8]| {
            db.transaction(|c| {
                bind(
                    c,
                    vec![Match {
                        file: file.into(),
                        sample_ticks: vec![12000, 60000, 108000],
                        sha256: src.clone(),
                        receipt_id: id.clone(),
                        card: STANDARD.encode(card),
                    }],
                )
            })
        };
        assert!(link("../a.mp4", &bytes).is_err());
        assert!(link("a.mp4", &bytes[..3]).is_err());
        assert_eq!(link("样本/甲.mp4", &bytes)?["linked"], 1);
        assert_eq!(link("样本/甲.mp4", &bytes)?["reused"], 1);
        let save_one = |action: &str| {
            db.transaction(|c| {
                save(
                    c,
                    vec![Edit {
                        receipt_id: id.clone(),
                        card_sha256: k.clone(),
                        base_revision: 0,
                        reading: Reading {
                            action: action.into(),
                            text: "".into(),
                            intent: "展示".into(),
                            role: "过程".into(),
                            terms: vec!["揭盖".into()],
                            frame: 2,
                        },
                    }],
                )
            })
        };
        assert_eq!(save_one("手开壶盖")?["created"], 1);
        assert_eq!(save_one("手开壶盖")?["reused"], 1);
        assert!(save_one("改写").is_err());
        let view = db.transaction(|c| {
            lookup(
                c,
                Search {
                    meaning: "揭盖".into(),
                    ..Search::default()
                },
            )
        })?;
        assert_eq!(view["total"], 1);
        assert_eq!(view["pending"], 0);
        let shortlist = |folder: &str| {
            db.transaction(|c|propose(c,serde_json::from_value(json!({"folder":folder,"slots":[
           {"query":"揭盖","durationTicks":60000},{"query":"揭盖","durationTicks":60000},{"query":"揭盖","durationTicks":120001}
        ]}))?))
        };
        let review = shortlist("样本")?;
        assert_eq!(review["status"], "review");
        assert_eq!(review["slots"][0]["candidate"]["startTicks"], 30000);
        assert_eq!(review["slots"][0]["candidate"]["endTicks"], 90000);
        assert_eq!(review["gaps"], json!([2, 3]));
        assert_eq!(shortlist("其他")?["gaps"], json!([1, 2, 3]));
        assert!(db.list::<Shot>("shot")?.is_empty());
        db.transaction(|c|{
            let mut original:Source=serde_json::from_value(json!({"id":"material","name":"a.mp4","product":"hint","batch":"qa","sha256":src,"path":"raw","durationTicks":TICKS,"width":360,"height":640,"fps":30.,"colorTransfer":"bt709","rotation":0,"status":"review","createdAt":1}))?;
            let mut shot=manual_shot(&original);
            shot.input_mode="work-import".into();
            shot.analysis_run_id=id.clone();
            shot.start_ticks=0;
            shot.end_ticks=TICKS;
            let settings=policy(c)?;
            assert!(reuse(c,&original,&shot,&settings)?.is_null());
            remember_range(c,&shot,&history::records(c,&src)?[0])?;
            let reused=semantics::read(c,&original,&shot,&settings)?;
            assert_eq!(reused["atTicks"],60000);
            assert_eq!(reused["reading"]["action"],"手开壶盖");
            assert!(semantics::score(&reused,"揭盖").is_some());
            shot.start_ticks=1;
            assert!(semantics::read(c,&original,&shot,&settings)?.is_null());
            shot.start_ticks=0;
            original.sha256="c".repeat(64);
            assert!(semantics::read(c,&original,&shot,&settings)?.is_null());
            Ok(())
        })?;
        Ok(())
    }
}
