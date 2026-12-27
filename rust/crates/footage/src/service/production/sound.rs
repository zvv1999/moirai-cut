//! Measured audio is not a semantic sound label. Only a timed listening
//! receipt can assert speech, water, music etc.
use super::*;
const KIND: &str = "source_audio_v1";
const AUTO: &str = "source_audio_events_v1";
fn audible(label: &str) -> Option<(&'static str, &'static str)> {
    Some(match label {
        "liquid_pouring" | "liquid_filling_container" => ("effect", "倒水声 · 液体注入容器"),
        "liquid_dripping" => ("effect", "滴水声"),
        "liquid_splashing" => ("effect", "水花声"),
        "glass_clink" | "dishes_pots_pans" | "cutlery_silverware" => ("effect", "器皿碰撞声"),
        "crumpling_crinkling" => ("effect", "揉搓声"),
        "tearing" => ("effect", "撕裂声"),
        "speech" => ("speech", "说话声"),
        "music" => ("music", "音乐声"),
        "wind" => ("ambience", "风声"),
        "crowd" => ("ambience", "人群声"),
        _ => return None,
    })
}
const LABEL: &str = "source_audio_evidence_v1";
pub(super) fn router() -> Router<Shared> {
    Router::new()
        .route(
            "/sound-index",
            post(index).layer(DefaultBodyLimit::max(16 * 1024 * 1024)),
        )
        .route("/sound-search", post(search))
        .route("/sound-evidence", post(annotate))
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Channel {
    index: u32,
    codec: String,
    channels: u32,
    offset: f64,
    rms: f64,
    peak: f64,
    step_ms: u32,
    windows: Vec<f64>,
    samples: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    events: Option<Vec<Event>>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Event {
    label: String,
    confidence: f64,
    start_ticks: i64,
    end_ticks: i64,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Source {
    sha256: String,
    duration: f64,
    offset: f64,
    audio: Vec<Channel>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Evidence {
    sha256: String,
    index: u32,
    start_ticks: i64,
    end_ticks: i64,
    kind: String,
    text: String,
    receipt: String,
}
fn measured(s: &Source, start: i64, end: i64, index: u32) -> Result<Value> {
    ensure!(
        start >= 0 && end > start && end <= (s.duration * TICKS as f64).round() as i64 + 5000,
        "音频范围超出原片"
    );
    let c = s
        .audio
        .iter()
        .find(|a| a.index == index)
        .context("音轨不存在")?;
    let offset = ((c.offset - s.offset) * TICKS as f64).round() as i64;
    let step = i64::from(c.step_ms) * 120;
    let a = ((start - offset).max(0) / step) as usize;
    let b = (((end - offset).max(0) + step - 1) / step) as usize;
    let windows = c.windows.get(a..b.min(c.windows.len())).unwrap_or(&[]);
    let active = windows.iter().filter(|&v| *v > -58.).count();
    let state = if windows.is_empty() {
        "empty"
    } else if active == 0 {
        "silent"
    } else {
        "signal"
    };
    Ok(
        json!({"state":state,"index":index,"channels":c.channels,"offsetTicks":offset,
      "startTicks":start,"endTicks":end,"activeMs":active*c.step_ms as usize,
      "loudestWindowDb":windows.iter().copied().reduce(f64::max),"sha256":s.sha256}),
    )
}
pub(super) fn summarize(db: &Connection, sha: &str, start: i64, end: i64) -> Result<Value> {
    let item: Option<Source> = optional(db, KIND, sha)?;
    let Some(s) = item else {
        return Ok(json!({"state":"unknown"}));
    };
    if s.audio.is_empty() {
        return Ok(json!({"state":"absent"}));
    }
    let mut v = measured(&s, start, end, s.audio[0].index)?;
    v["streams"] = json!(
        s.audio
            .iter()
            .map(|a| measured(&s, start, end, a.index))
            .collect::<Result<Vec<_>>>()?
    );
    Ok(v)
}
async fn index(State(app): State<Shared>, Json(rows): Json<Vec<Source>>) -> ApiResult<Json<Value>> {
    local()?;
    blocking(move || {
        app.db.transaction(|db| {
            ensure!((1..=256).contains(&rows.len()), "每批 1–256 条");
            let mut reused = 0;
            for row in rows.iter() {
                let mut src = Source {
                    sha256: row.sha256.clone(),
                    offset: row.offset,
                    duration: row.duration,
                    audio: row.audio.clone(),
                };
                for chan in &mut src.audio {
                    chan.events = None;
                }
                let r = &src;
                ensure!(
                    r.sha256.len() == 64
                        && r.sha256.bytes().all(|n| n.is_ascii_hexdigit())
                        && r.duration > 0.
                        && r.duration <= 86400.
                        && r.offset.abs() < 86400.,
                    "原片参数无效"
                );
                for c in &r.audio {
                    ensure!(
                        (5..=1000).contains(&c.step_ms)
                            && c.channels > 0
                            && c.channels <= 64
                            && c.offset.abs() < 86400.
                            && c.samples <= 8000 * 86400
                            && c.samples.div_ceil(u64::from(c.step_ms) * 8)
                                == c.windows.len() as u64
                            && c.windows.iter().all(|d| (-200.0..=1.).contains(d)),
                        "解码采样数或电平不符"
                    );
                }
                if let Some(old) = optional::<Source>(db, KIND, &r.sha256)? {
                    ensure!(
                        digest(&old)? == digest(r)?,
                        "相同原片的电平采样不一致，请核实"
                    );
                    reused += 1;
                } else {
                    store::put(db, KIND, &r.sha256, r)?;
                }
                for chan in &row.audio {
                    let mut accepted = vec![];
                    for e in chan.events.iter().flatten() {
                        ensure!(
                            (0.85..=1.).contains(&e.confidence)
                                && e.label.len() <= 100
                                && e.label
                                    .bytes()
                                    .all(|c| c.is_ascii_alphanumeric() || c == b'_')
                                && measured(r, e.start_ticks, e.end_ticks, chan.index)?["state"]
                                    == "signal",
                            "自动听辨缺少有效声道、区间或信号"
                        );
                        let Some((kind, description)) = audible(&e.label) else {
                            continue;
                        };
                        accepted.push(Evidence {
                            sha256: row.sha256.clone(),
                            index: chan.index,
                            start_ticks: e.start_ticks,
                            end_ticks: e.end_ticks,
                            kind: kind.to_string(),
                            text: description.to_string(),
                            receipt: format!("SoundAnalysis-v1/{}/{:.4}", e.label, e.confidence),
                        });
                    }
                    if chan.events.is_some() {
                        store::put(
                            db,
                            AUTO,
                            &format!("{}-{}", row.sha256, chan.index),
                            &accepted,
                        )?;
                    }
                }
            }
            Ok(Json(json!({"indexed":rows.len(),"reused":reused})))
        })
    })
    .await
}
async fn annotate(State(app): State<Shared>, Json(e): Json<Evidence>) -> ApiResult<Json<Value>> {
    local()?;
    blocking(move || {
        app.db.transaction(|db| {
            let src: Source = store::get(db, KIND, &e.sha256)?;
            let m = measured(&src, e.start_ticks, e.end_ticks, e.index)?;
            ensure!(
                m["state"] == "signal"
                    && label(&e.receipt)
                    && label(&e.text)
                    && matches!(e.kind.as_str(), "speech" | "effect" | "music" | "ambience"),
                "需要可听的音频、听审回执与类别"
            );
            let key = digest(&e)?;
            store::put(db, LABEL, &key, &e)?;
            Ok(Json(json!({"id":key,"measurement":m})))
        })
    })
    .await
}
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Query {
    meaning: String,
    state: String,
    sha256: String,
    offset: usize,
    limit: Option<usize>,
}
// A pouring sound alone cannot identify what is being poured. Require
// both the requested subject and a pouring action in this shot.
fn joint_pour(meaning: &str, action: &str, sound: &str) -> bool {
    let Some(request) = meaning.trim().strip_suffix('声') else {
        return false;
    };
    let verbs = [
        "倾倒", "倒入", "注入", "冲泡", "倒", "注", "冲", "泡", "灌", "浇",
    ];
    let Some(subject) = verbs.iter().find_map(|v| request.strip_prefix(v)) else {
        return false;
    };
    let subject = subject.trim();
    if subject.is_empty() || !sound.contains("倒水声") || !action.contains(subject) {
        return false;
    }
    action.split(['。', '；', '，', ',', ';']).any(|part| {
        part.contains(subject)
            && !["没有", "未见", "尚未", "准备", "并未", "未在"]
                .iter()
                .any(|word| part.contains(word))
            && (part.contains(request)
                || [
                    "注入", "水柱", "倾倒", "倒入", "落入", "流入", "倒进", "灌入", "冲泡",
                ]
                .iter()
                .any(|word| part.contains(word)))
    })
}

fn find_sounds(db: &Connection, q: Query) -> Result<Json<Value>> {
    let mut labels = store::list::<Evidence>(db, LABEL)?;
    labels.extend(
        store::list::<Vec<Evidence>>(db, AUTO)?
            .into_iter()
            .flatten(),
    );
    let archive = understanding::archive::for_director(db)?;
    let mut out = vec![];
    for row in archive["items"].as_array().context("无素材")? {
        let s = &row["source"];
        let sha = s["originalSha256"].as_str().context("缺原片摘要")?;
        if !q.sha256.is_empty() && q.sha256 != sha {
            continue;
        }
        let a = s["originalStartTicks"].as_i64().context("缺入点")?;
        let b = s["originalEndTicks"].as_i64().context("缺出点")?;
        let mut m = summarize(db, sha, a, b)?;
        let mut hit = vec![];
        if let Some(source) = optional::<Source>(db, KIND, sha)? {
            for l in labels
                .iter()
                .filter(|l| l.sha256 == sha && l.end_ticks > a && l.start_ticks < b)
            {
                let lo = l.start_ticks.max(a);
                let hi = l.end_ticks.min(b);
                let segment = measured(&source, lo, hi, l.index)?;
                if segment["state"] != "signal" {
                    continue;
                }
                let mut heard = json!(l);
                heard["startTicks"] = json!(lo);
                heard["endTicks"] = json!(hi);
                heard["measurement"] = segment;
                let action = row["reading"]["action"].as_str().unwrap_or_default();
                let joint = l.kind == "effect" && joint_pour(&q.meaning, action, &l.text);
                if joint {
                    heard["jointMatch"] = json!(q.meaning);
                }
                if joint || l.text.contains(&q.meaning) || l.kind == q.meaning {
                    hit.push(heard)
                }
            }
        }
        if !q.meaning.is_empty() && hit.is_empty() {
            continue;
        }
        if let Some(first) = hit.first()
            && (!q.meaning.is_empty() || m["state"] != "signal")
        {
            m = first["measurement"].clone();
        }
        if !q.state.is_empty() && m["state"] != q.state {
            continue;
        }
        out.push(json!({"measurement":m,"heard":hit,"visual":row["reading"]["action"],"file":row["file"],"receipt":s["receiptId"]}));
    }
    Ok(Json(
        json!({"total":out.len(),"items":out.into_iter().skip(q.offset).take(q.limit.unwrap_or(30).min(500)).collect::<Vec<_>>()}),
    ))
}
async fn search(State(app): State<Shared>, Json(q): Json<Query>) -> ApiResult<Json<Value>> {
    local()?;
    blocking(move || app.db.transaction(|db| find_sounds(db, q))).await
}

pub(in crate::service) async fn shot(
    State(app): State<Shared>,
    ApiPath(id): ApiPath<String>,
) -> ApiResult<Json<Value>> {
    blocking(move || {
        app.db.transaction(|db| {
            let t: Shot = store::get(db, "shot", &id)?;
            ensure!(t.status != "deleted", "分镜已替换，请刷新");
            let src: crate::domain::Source = store::get(db, "source", &t.source_id)?;
            let sha = &src.sha256;
            let speech = understanding::inspect::speech_at(db, sha, t.start_ticks, t.end_ticks)?;
            let sound = summarize(db, sha, t.start_ticks, t.end_ticks)?;
            let mut events = store::list::<Evidence>(db, LABEL)?;
            for stream in sound["streams"].as_array().into_iter().flatten() {
                if let Some(n) = stream["index"].as_u64() {
                    events.extend(
                        optional::<Vec<Evidence>>(db, AUTO, &format!("{sha}-{n}"))?
                            .unwrap_or_default(),
                    );
                }
            }
            events.retain(|e| {
                e.sha256 == *sha && e.start_ticks < t.end_ticks && e.end_ticks > t.start_ticks
            });
            events.sort_by_key(|e| e.start_ticks);
            Ok(Json(
                json!({"revision":t.revision,"speech":speech,"sound":sound,"events":events}),
            ))
        })
    })
    .await
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pouring_requires_the_requested_subject_an_action_and_overlapping_sound() {
        for (query, action) in [
            ("倒茶声", "茶汤注入杯中"),
            ("倒牛奶声", "牛奶从壶中倒入碗里"),
            ("倒果汁声", "双手倒果汁"),
            ("注入精华液声", "精华液缓缓流入瓶中"),
        ] {
            assert!(joint_pour(query, action, "倒水声 · 液体注入容器"));
            assert!(!joint_pour(query, action, "滴水声"));
            assert!(!joint_pour(query, action, "碰撞声"));
        }
        assert!(!joint_pour("倒茶声", "玻璃杯中茶汤静置", "倒水声"));
        assert!(!joint_pour("倒牛奶声", "果汁倒入杯中", "倒水声"));
        assert!(!joint_pour("倒牛奶声", "准备倒牛奶", "倒水声"));
        assert!(!joint_pour(
            "倒牛奶声",
            "牛奶放在桌上，果汁倒入杯中",
            "倒水声"
        ));
        assert!(!joint_pour("倒声", "倒入杯中", "倒水声"));
        assert!(!joint_pour("搅拌声", "搅拌果汁", "倒水声"));
    }
    #[test]
    fn no_audible_content_from_a_visible_action() {
        let mut s = Source {
            duration: 0.2,
            sha256: "a".repeat(64),
            offset: 0.,
            audio: vec![Channel {
                index: 2,
                codec: "pcm".into(),
                channels: 2,
                offset: 0.05,
                rms: -32.,
                peak: -12.,
                step_ms: 50,
                windows: vec![-150., -32.],
                samples: 800,
                events: None,
            }],
        };
        assert_eq!(measured(&s, 0, 6000, 2).unwrap()["state"], "empty");
        assert_eq!(measured(&s, 6000, 12000, 2).unwrap()["state"], "silent");
        assert_eq!(measured(&s, 12000, 18000, 2).unwrap()["state"], "signal");
        s.audio.clear();
        assert!(measured(&s, 0, 1, 2).is_err());
    }
}
