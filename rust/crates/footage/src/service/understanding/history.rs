//! Read-only Agent v2 receipt migration. Never infer a product from a path or batch.
use super::*;
const KIND: &str = "work_history_v2";
#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Row {
    pub media_sha256: String,
    pub original_sha256: String,
    pub receipt_id: String,
    pub card_sha256: String,
    pub from_ticks: i64,
    pub to_ticks: i64,
    pub original_start_ticks: i64,
    pub original_end_ticks: i64,
    pub label: String,
    pub framing: String,
}
fn hash(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}
pub(super) fn records(db: &Connection, sha: &str) -> Result<Vec<Row>> {
    Ok(optional::<Vec<Row>>(db, KIND, sha)?.unwrap_or_default())
}
fn merge(db: &Connection, rows: Vec<Row>) -> Result<Value> {
    ensure!(
        !rows.is_empty() && rows.len() <= 2000,
        "请分批导入，每批最多 2000 条历史记录"
    );
    let mut added = 0;
    let mut reused = 0;
    for r in rows {
        ensure!(
            [
                &r.media_sha256,
                &r.original_sha256,
                &r.receipt_id,
                &r.card_sha256
            ]
            .iter()
            .all(|s| hash(s))
                && !r.label.trim().is_empty()
                && !r.framing.trim().is_empty()
                && r.label.len() <= 255
                && r.framing.len() <= 255
                && r.original_start_ticks >= 0
                && r.original_end_ticks > r.original_start_ticks
                && r.from_ticks >= 0
                && r.to_ticks > r.from_ticks,
            "历史识别凭据或区间无效"
        );
        let sha = r.media_sha256.clone();
        let mut entries = records(db, &sha)?;
        if let Some(old) = entries.iter().find(|x| {
            x.receipt_id == r.receipt_id && x.from_ticks == r.from_ticks && x.to_ticks == r.to_ticks
        }) {
            ensure!(*old == r, "同一历史凭据存在不同内容，已停止写入");
            reused += 1;
            continue;
        }
        entries.push(r);
        store::put(db, KIND, &sha, &entries)?;
        added += 1
    }
    Ok(json!({"added":added,"reused":reused}))
}
pub(super) async fn inventory(State(app): State<Shared>) -> ApiResult<Json<Value>> {
    blocking(move || {
        let all = app.db.list::<Vec<Row>>(KIND)?;
        Ok(Json(
            json!({"mediaCount":all.len(),"observations":all.iter().map(Vec::len).sum::<usize>()}),
        ))
    })
    .await
}
pub(super) async fn store_rows(
    State(app): State<Shared>,
    Json(rows): Json<Vec<Row>>,
) -> ApiResult<Json<Value>> {
    ensure_api(!crate::edge::coordinator(), "请在本机导入历史记录")?;
    blocking(move || app.db.transaction(|db| merge(db, rows).map(Json))).await
}
pub(super) async fn link(
    State(app): State<Shared>,
    ApiPath(key): ApiPath<String>,
) -> ApiResult<Json<Value>> {
    ensure_api(!crate::edge::coordinator(), "请在本机操作")?;
    blocking(move || {
        let src = app.db.transaction(|db| hypit::eligible(db, &key))?;
        crate::service::understanding::managed::original(&app, &src)?;
        let rows = app.db.transaction(|db| records(db, &src.sha256))?;
        if rows.is_empty() {
            return Ok(Json(json!({"matched":0,"created":0,"shotIds":[]})));
        }
        let frames = app.media.frame_times(&src)?;
        app.db.transaction(|db| {
            let source = hypit::eligible(db, &key)?;
            ensure!(source.sha256 == src.sha256, "revision_conflict");
            associate(db, &source, &rows, &frames).map(Json)
        })
    })
    .await
}

pub(super) fn apply_reading(t: &mut Shot, v: &Value, dictionary: &Policy) -> Result<()> {
    let r = &v["reading"];
    let field = |id: &str| r[id].as_str().unwrap_or("").to_owned();
    ensure!(
        v["atTicks"]
            .as_i64()
            .is_some_and(|tick| (t.start_ticks..t.end_ticks).contains(&tick)),
        "证据帧不在当前范围"
    );
    t.details.action = field("action");
    for (key, entry) in [
        ("subject", &mut t.details.subject),
        ("scene", &mut t.details.scene),
        ("camera", &mut t.details.camera),
    ] {
        if !field(key).is_empty() {
            *entry = field(key);
        }
    }
    t.details.validate()?;
    let terms: Vec<String> = serde_json::from_value(r["terms"].clone())?;
    t.description = format!(
        "{} · {} · {}",
        field("action"),
        field("intent"),
        terms.join("、")
    );
    while t.description.len() > 15000 {
        t.description.pop();
    }
    let text = field("text");
    let mut basis = format!(
        "{} · 第 {} 帧 · 原片 {:.3} 秒 · {}",
        t.evidence,
        r["frame"],
        seconds(v["atTicks"].as_i64().unwrap()),
        field("evidence")
    );
    if !text.is_empty() {
        basis.push_str(&format!(" · 画面文字 {}", text));
    }
    while basis.len() > 7900 {
        basis.pop();
    }
    t.evidence = basis;
    let mut tags = semantics::suggestions(
        &t.tags,
        &terms,
        &[
            &t.details.action,
            &t.details.subject,
            &t.details.scene,
            &t.details.camera,
        ],
        &dictionary.settings,
    );
    for tag in v["suggestedTags"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        if !tags.iter().any(|a| a == tag) {
            tags.push(tag.into());
        }
    }
    dictionary.settings.retain_configured(&mut tags);
    tags.truncate(40);
    t.analyzed_tags = tags.clone();
    t.tags = tags;
    // A sampled frame is a point observation, not interval-wide tag evidence.
    t.tag_evidence
        .retain(|e| t.tags.contains(&e.tag) || t.holiday_tags.contains(&e.tag));
    t.product_recognition_status = if dictionary.products.is_empty() {
        "unconfigured"
    } else {
        "unmatched"
    }
    .into();
    Ok(())
}

pub(super) fn associate(
    db: &Connection,
    src: &Source,
    rows: &[Row],
    frames: &[i64],
) -> Result<Value> {
    let dictionary = policy(db)?;
    let mut existing = store::list::<Shot>(db, "shot")?
        .into_iter()
        .filter(|s| s.source_id == src.id)
        .collect::<Vec<_>>();
    let mut ids = vec![];
    let mut created = 0;
    for row in rows {
        ensure!(
            row.to_ticks <= src.duration_ticks + TICKS / 12,
            "导入时间超出当前素材时长"
        );
        let start = model::snap(frames, row.from_ticks);
        let end = model::snap(frames, row.to_ticks.min(src.duration_ticks));
        validate_range(start, end, src.duration_ticks)?;
        // Even if a person trimmed or deleted a linked draft, a replay of that
        // receipt must not recreate it or attach obsolete evidence to the new cut.
        if let Some(s) = existing
            .iter()
            .find(|s| s.input_mode == "work-import" && s.analysis_run_id == row.receipt_id)
        {
            if s.status != "deleted" {
                ids.push(s.id.clone());
            }
            continue;
        }
        if let Some(s) = existing
            .iter()
            .find(|s| s.start_ticks == start && s.end_ticks == end)
        {
            if s.status != "deleted" {
                archive::remember_range(db, s, row)?;
                ids.push(s.id.clone())
            }
            continue;
        }
        let mut s = manual_shot(src);
        s.name = format!("{} · {}", row.label, row.framing);
        s.description = format!("历史画面标注为{}，景别为{}。", row.label, row.framing);
        s.details.action = row.label.clone();
        s.details.composition = row.framing.clone();
        s.start_ticks = start;
        s.end_ticks = end;
        s.model_id = "work-archive".into();
        s.input_mode = "work-import".into();
        s.analysis_run_id = row.receipt_id.clone();
        s.product_recognition_status = "unmatched".into();
        s.evidence = format!(
            "Agent 历史回执 {}，来源 {}，原素材 {:.3} – {:.3} 秒",
            row.receipt_id,
            row.original_sha256,
            seconds(row.original_start_ticks),
            seconds(row.original_end_ticks)
        );
        archive::remember_range(db, &s, row)?;
        let v = archive::reuse(db, src, &s, &dictionary)?;
        if !v.is_null() {
            apply_reading(&mut s, &v, &dictionary)?;
        }
        audit(db, &s, "work_history")?;
        store::put(db, "shot", &s.id, &s)?;
        ids.push(s.id.clone());
        existing.push(s);
        created += 1
    }
    for s in existing
        .iter()
        .filter(|s| s.status != "deleted" && s.input_mode == "action-edit")
    {
        if actions::covered(db, s)?
            .iter()
            .any(|key| rows.iter().any(|r| &r.receipt_id == key))
        {
            ids.push(s.id.clone());
        }
    }
    let mut seen = BTreeSet::new();
    ids.retain(|v| seen.insert(v.clone()));
    Ok(json!({"created":created,"matched":rows.len(),"shotIds":ids}))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn checksum_conflicts_cannot_relabel_a_previous_receipt() -> Result<()> {
        let db = Store::open(Path::new(":memory:"))?;
        let mut r = Row {
            media_sha256: "a".repeat(64),
            original_sha256: "b".repeat(64),
            receipt_id: "c".repeat(64),
            card_sha256: "d".repeat(64),
            from_ticks: 0,
            to_ticks: TICKS,
            original_start_ticks: TICKS,
            original_end_ticks: 2 * TICKS,
            label: "茶汤".into(),
            framing: "特写".into(),
        };
        assert_eq!(
            db.transaction(|c| merge(c, vec![r.clone(), r.clone()]))?["reused"],
            1
        );
        r.label = "不同".into();
        assert!(db.transaction(|c| merge(c, vec![r.clone()])).is_err());
        assert_eq!(
            db.transaction(|c| records(c, &r.media_sha256))?[0].label,
            "茶汤"
        );
        Ok(())
    }

    #[test]
    fn exact_work_windows_promote_once_without_publishing_or_overwriting_manual_edits() -> Result<()>
    {
        let db = Store::open(Path::new(":memory:"))?;
        db.transaction(super::super::tests::init)?;
        db.transaction(|c| {
            let src = store::list::<Source>(c, "source")?.remove(0);
            let row: Row = serde_json::from_value(
                json!({"mediaSha256":src.sha256,"originalSha256":src.sha256,
              "receiptId":"a".repeat(64),"cardSha256":"b".repeat(64),"fromTicks":0,
              "toTicks":120000,"originalStartTicks":0,"originalEndTicks":120000,
              "label":"茶叶","framing":"中景"}),
            )?;
            let rows = vec![row];
            let first = associate(c, &src, &rows, &[0, 120000])?;
            assert_eq!(first["created"], 1);
            let mut s: Shot = store::get(c, "shot", first["shotIds"][0].as_str().unwrap())?;
            assert_eq!(s.status, "draft");
            assert!(s.product_matches.is_empty() && s.published_path.is_none());
            s.description = "已确认的描述".into();
            s.start_ticks = 24000;
            s.revision += 1;
            store::put(c, "shot", &s.id, &s)?;
            let second = associate(c, &src, &rows, &[0, 120000])?;
            assert_eq!(second["created"], 0);
            assert_eq!(second["shotIds"], first["shotIds"]);
            assert_eq!(
                store::get::<Shot>(c, "shot", &s.id)?.description,
                "已确认的描述"
            );
            Ok(())
        })
    }
}
