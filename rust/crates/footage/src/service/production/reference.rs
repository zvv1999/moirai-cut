use super::*;
use assets::{Slot, validate_slots};
pub(super) const FACTS: &str = "reference_facts_v1";
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Input {
    #[serde(default)]
    draft: Option<Value>,
    #[serde(default)]
    source_id: Option<String>,
    #[serde(default)]
    track: Option<usize>,
}
const UNREADABLE: &str = "工程没有可读视频时间线。JYPACK 请先用官方剪映打开并读取工程，仍无法确认时请换成带明文 draft_content.json 或 draft_info.json 的草稿目录。不会读取预览片推断。";
fn ticks(n: i64) -> Result<i64> {
    ensure!((0..=86_400_000_000).contains(&n), "工程时间超出范围");
    Ok((n * TICKS + 500_000) / 1_000_000)
}
fn timing(seg: &Value) -> Result<(i64, i64)> {
    let r = &seg["target_timerange"];
    let start = r
        .get("start")
        .map_or(Some(0), Value::as_i64)
        .context(UNREADABLE)?;
    let duration = r["duration"].as_i64().context(UNREADABLE)?;
    let a = ticks(start)?;
    let b = ticks(start.checked_add(duration).context("工程时间溢出")?)?;
    ensure!(b > a, "工程片段时长无效");
    Ok((a, b - a))
}
pub(super) fn parse(draft: &Value, track: Option<usize>) -> Result<(Vec<Slot>, Value)> {
    let tracks = draft["tracks"].as_array().context(UNREADABLE)?;
    let mut visible = vec![];
    let mut facts = vec![];
    for (idx, t) in tracks.iter().enumerate() {
        let parts = t["segments"].as_array().context(UNREADABLE)?;
        if t["type"] == "video" && !parts.is_empty() {
            visible.push((idx, parts))
        }
        let mut timings = vec![];
        for seg in parts {
            let (start, duration) = timing(seg)?;
            // Keep timing and resource identifiers only. Never follow embedded paths or run project code.
            let refs = seg["extra_material_refs"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>();
            timings.push(
                json!({"startTicks":start,"durationTicks":duration,"id":seg["id"].as_str(),
 "materialId":seg["material_id"].as_str(),"sourceStartUs":seg["source_timerange"]["start"].as_i64(),
 "sourceDurationUs":seg["source_timerange"]["duration"].as_i64(),"speed":seg["speed"].as_f64(),
 "volume":seg["volume"].as_f64(),"references":refs}),
            )
        }
        facts.push(json!({"index":idx,"kind":t["type"].as_str(),"segments":timings}));
    }
    let (idx, parts) = match track {
        Some(n) => visible
            .into_iter()
            .find(|(i, _)| *i == n)
            .context("指定的视频轨道不存在")?,
        None if visible.len() > 1 => anyhow::bail!(
            "工程有多条视频轨，请明确选择主轨序号 {:?}",
            visible.iter().map(|(n, _)| n).collect::<Vec<_>>()
        ),
        None => visible.pop().context(UNREADABLE)?,
    };
    let mut slots = vec![];
    for (i, seg) in parts.iter().enumerate() {
        let (start_ticks, duration_ticks) = timing(seg)?;
        slots.push(Slot {
            key: format!("t{idx}-s{}", i + 1),
            start_ticks,
            duration_ticks,
            ..Default::default()
        })
    }
    slots.sort_by_key(|s| s.start_ticks);
    validate_slots(&slots)?;
    Ok((
        slots,
        json!({"kind":"jianying","sha256":digest(draft)?,"track":idx,"tracks":facts,
 "fps":draft["fps"].as_f64(),"width":draft["canvas_config"]["width"].as_i64(),
 "height":draft["canvas_config"]["height"].as_i64()}),
    ))
}
pub(super) fn create(db: &Connection, req: Input) -> Result<Value> {
    let (slots, facts) = match (req.draft, req.source_id) {
        (Some(d), None) => parse(&d, req.track)?,
        (None, Some(key)) if req.track.is_none() => {
            let src = hypit::eligible(db, &key)?;
            let index = hypit::saved(db, &src)?.context("请先拆镜参考视频")?;
            let slots = index
                .segments
                .iter()
                .enumerate()
                .map(|(i, s)| Slot {
                    key: format!("cut-{}", i + 1),
                    start_ticks: s.start_ticks,
                    duration_ticks: s.end_ticks - s.start_ticks,
                    ..Default::default()
                })
                .collect::<Vec<_>>();
            validate_slots(&slots)?;
            (
                slots,
                json!({"kind":"video","sourceId":key,"sha256":src.sha256,"engine":index.engine,"index":index.revision,"cuts":index.segments}),
            )
        }
        _ => anyhow::bail!("请单独指定可读工程或用户明确选择的参考视频"),
    };
    let key = digest(&facts)?;
    let reused = optional::<Value>(db, FACTS, &key)?.is_some();
    if !reused {
        store::put(db, FACTS, &key, &facts)?
    }
    Ok(
        json!({"referenceId":key,"facts":facts,"slots":slots,"reused":reused,"ticksPerSecond":TICKS}),
    )
}
pub(super) async fn extract(
    State(app): State<Shared>,
    Json(req): Json<Input>,
) -> ApiResult<Json<Value>> {
    local()?;
    blocking(move || app.db.transaction(|db| create(db, req).map(Json))).await
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Speech {
    text: String,
    pace: Option<String>,
}
// Only publish duration and timing semantics used by the Moirai timeline.
// Older records still have a component-specific envelope; read them in place.
fn speech_result(raw: &Value, pace: &str, key: &str, reused: bool) -> Result<Value> {
    ensure!(
        matches!(
            raw["format"].as_str(),
            Some("hypit.speech-estimate@1" | "moirai.speech-estimate@1")
        ),
        "口播估时数据格式无效"
    );
    let seconds = raw["seconds"]
        .as_f64()
        .filter(|n| n.is_finite() && *n > 0. && *n < 86400.)
        .context("口播估时结果无效")?;
    Ok(
        json!({"format":"moirai.speech-estimate@1","estimateId":key,"pace":pace,
        "seconds":seconds,"durationTicks":(seconds * 120000.).round() as u64,
        "ticksPerSecond":120000,"estimated":true,"reused":reused}),
    )
}

pub(super) async fn estimate(
    State(app): State<Shared>,
    Json(req): Json<Speech>,
) -> ApiResult<Json<Value>> {
    local()?;
    blocking(move || {
        let pace = req.pace.as_deref().unwrap_or("normal");
        ensure!(
            matches!(pace, "slow" | "normal" | "fast") && label(&req.text),
            "无效口播文本或语速"
        );
        let key = digest(&("Hypit-0.3.8", pace, &req.text))?;
        let kind = "speech_estimate_v1";
        if let Some(output) = app.db.transaction(|db| optional::<Value>(db, kind, &key))? {
            return Ok(Json(speech_result(&output, pace, &key, true)?));
        }
        let dir = app.config.data_dir.join("process").join(id());
        fs::create_dir_all(&dir)?;
        let result = (|| -> Result<Value> {
            fs::write(dir.join("speech.txt"), &req.text)?;
            let mut command = hypit::local_command(&app, &dir)?;
            command.args([
                "estimate",
                "--text",
                "./speech.txt",
                "--language",
                "auto",
                "--pace",
                pace,
                "--rounding",
                "none",
                "--json",
            ]);
            let raw: Value = serde_json::from_str(
                &app.media
                    .run_command(&mut command, 30)
                    .context("无法估算口播时长，请检查文本和本机媒体组件")?,
            )?;
            let output = speech_result(&raw, pace, &key, false)?;
            app.db.put(kind, &key, &output)?;
            Ok(output)
        })();
        let _ = fs::remove_dir_all(dir);
        Ok(Json(result?))
    })
    .await
}

#[cfg(test)]
#[test]
fn estimate_contract_preserves_legacy_timing_without_exposing_implementation() {
    let data = json!({"format":"hypit.speech-estimate@1","seconds":1.25,"engine":"legacy"});
    let v = speech_result(&data, "normal", "cached", true).unwrap();
    assert_eq!(v["format"], "moirai.speech-estimate@1");
    assert_eq!(v["durationTicks"], 150000);
    assert_eq!(v, speech_result(&v, "normal", "cached", true).unwrap());
    assert!(v.get("engine").is_none());
    assert!(
        speech_result(
            &json!({"format":"anything","seconds":1.25}),
            "normal",
            "key",
            false
        )
        .is_err()
    );
    assert!(
        speech_result(
            &json!({"format":"moirai.speech-estimate@1","seconds":-3}),
            "normal",
            "key",
            false
        )
        .is_err()
    );
}
