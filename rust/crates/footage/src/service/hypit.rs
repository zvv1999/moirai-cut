use super::*;
use rusqlite::Connection;
use std::{collections::BTreeSet, process::Command};

mod project;
#[cfg(test)]
mod tests;

pub(super) const ENGINE: &str = "0.3.8";
const NATIVE: &str = "ffmpeg-scene-v1";
const LOCAL_THRESHOLD: f64 = 0.20;
const INDEX: &str = "hypit_index";
const THRESHOLD: f64 = 0.1;

// Sample ordinary footage at its native cadence. Limit the decoded buffer for long clips.
fn rate(source: &Source) -> u64 {
    (source.fps.round() as u64).clamp(1, 30)
}

pub(super) fn router() -> Router<Shared> {
    Router::new()
        .route("/breakdown/status", get(status))
        .route("/breakdown/history", get(project::history))
        .route("/sources/{id}/breakdown/select", post(select))
        .route("/moirai", get(runtime))
        // Compatibility for bookmarked pages and local clients predating unified projects.
        .route("/hypit", get(status))
        .route("/sources/{id}/hypit", get(previous).post(analyze))
        .route("/sources/{id}/breakdown", get(previous).post(automatic))
        .route("/sources/{id}/hypit/select", post(select))
        .route("/hypit/project", get(project::history))
}

// Only the machine operator supplies the executable. No paths or CLI switches from HTTP.
pub(super) fn require_engine() -> Result<PathBuf> {
    ensure!(!crate::edge::coordinator(), "智能拆镜仅在本机素材库开放");
    let cli = std::env::var_os("MOIRAI_HYPIT_CLI")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute() && p.is_file())
        .context("智能拆镜组件不可用，请从完整的 Moirai 应用启动")?;
    let pkg = cli
        .parent()
        .and_then(Path::parent)
        .context("Moirai 媒体组件目录异常")?
        .join("package.json");
    let meta: Value = serde_json::from_slice(&fs::read(pkg).context("缺少本机媒体组件版本信息")?)?;
    ensure!(
        meta["name"] == "@hypit/hypit" && meta["version"] == ENGINE,
        "本机媒体组件版本不匹配，请重新打开完整的 Moirai 应用"
    );
    Ok(cli)
}

pub(super) fn local_command(app: &App, cwd: &Path) -> Result<Command> {
    let cli = require_engine()?;
    let mut cmd = local_node(app, cwd)?;
    cmd.arg(cli);
    Ok(cmd)
}

pub(super) fn local_node(app: &App, cwd: &Path) -> Result<Command> {
    let home = app.config.data_dir.join("hypit-local");
    fs::create_dir_all(&home)?;
    let mut cmd =
        Command::new(std::env::var_os("MOIRAI_HYPIT_NODE").unwrap_or_else(|| "node".into()));
    cmd.env_clear()
        .current_dir(cwd)
        .env("HOME", &home)
        .env("USERPROFILE", &home);
    for key in ["PATH", "SystemRoot", "TEMP", "TMP", "TMPDIR", "LANG"] {
        if let Some(value) = std::env::var_os(key) {
            cmd.env(key, value);
        }
    }
    Ok(cmd)
}

#[derive(Deserialize)]
struct Candidate {
    at: f64,
    score: f64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Detection {
    sample_rate: u64,
    threshold: f64,
    candidates: Vec<Candidate>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Segment {
    pub(super) start_ticks: i64,
    pub(super) end_ticks: i64,
    change: Option<f64>,
    pub(super) shot_id: Option<String>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Index {
    source_id: String,
    sha256: String,
    pub(super) revision: String,
    pub(super) engine: String,
    rate: u64,
    threshold: f64,
    pub(super) segments: Vec<Segment>,
}

fn split(source: &Source, detection: Detection) -> Result<Index> {
    ensure!(
        detection.sample_rate == rate(source) && detection.threshold == THRESHOLD,
        "拆镜参数与原片不匹配"
    );
    from_candidates(source, detection.candidates, ENGINE, THRESHOLD)
}

fn native(media: &Media, source: &Source, file: &Path) -> Result<Index> {
    let filter = format!(
        "setpts=PTS-STARTPTS,select='gt(scene,{LOCAL_THRESHOLD})',metadata=mode=print:key=lavfi.scene_score:file=-"
    );
    let raw = media.run_command(
        Command::new(&media.ffmpeg)
            .args(["-hide_banner", "-v", "error", "-i"])
            .arg(file)
            .args(["-an", "-vf", &filter, "-f", "null", "-"]),
        1800,
    )?;
    let mut candidates = Vec::new();
    let mut lines = raw.lines();
    while let Some(line) = lines.next() {
        let at = line
            .split_once("pts_time:")
            .context("切点时间缺失")?
            .1
            .trim()
            .parse()?;
        let score = lines
            .next()
            .and_then(|line| line.strip_prefix("lavfi.scene_score="))
            .context("切点变化分数缺失")?
            .trim()
            .parse()?;
        candidates.push(Candidate { at, score });
    }
    from_candidates(source, candidates, NATIVE, LOCAL_THRESHOLD)
}

fn from_candidates(
    source: &Source,
    candidates: Vec<Candidate>,
    engine: &str,
    threshold: f64,
) -> Result<Index> {
    let mut cuts = vec![(0i64, None)];
    let mut last = 0;
    let duration = source.duration_ticks;
    for c in candidates {
        ensure!(
            c.at.is_finite() && c.at >= 0. && (0.0..=1.0).contains(&c.score),
            "切点格式异常"
        );
        // The CLI reports milliseconds. Snap the estimate to a frame in the source timebase.
        let tick = ((c.at * source.fps).round() * TICKS as f64 / source.fps).round() as i64;
        ensure!(tick >= last && tick <= duration + TICKS, "切点时间异常");
        last = tick;
        // Keep the strongest nearby change, never create a sub-200ms shot.
        if tick < TICKS / 5 || duration - tick < TICKS / 5 {
            continue;
        }
        let prev = cuts.last_mut().unwrap();
        if tick - prev.0 < TICKS / 5 {
            if Some(c.score) > prev.1 {
                *prev = (tick, Some(c.score));
            }
        } else {
            cuts.push((tick, Some(c.score)));
        }
    }
    cuts.push((duration, None));
    let mut segments = Vec::new();
    for w in cuts.windows(2) {
        validate_range(w[0].0, w[1].0, duration)?;
        segments.push(Segment {
            start_ticks: w[0].0,
            end_ticks: w[1].0,
            change: w[0].1,
            shot_id: None,
        });
    }
    Ok(Index {
        source_id: source.id.clone(),
        sha256: source.sha256.clone(),
        revision: id(),
        engine: engine.into(),
        rate: rate(source),
        threshold,
        segments,
    })
}

pub(super) fn eligible(db: &Connection, key: &str) -> Result<Source> {
    let s: Source = store::get(db, "source", key)?;
    ensure!(s.id == key && s.status != "deleted", "原片已删除");
    ensure!(
        matches!(
            s.status.as_str(),
            "review" | "failed" | "ready" | "published"
        ),
        "请先等待原片处理完成"
    );
    ensure!(
        !store::list::<Shot>(db, "shot")?
            .iter()
            .any(|shot| shot.source_id == s.id && shot.direct_upload),
        "直接上传的分镜保留完整范围，请选择原片"
    );
    Ok(s)
}
pub(super) fn saved(db: &Connection, s: &Source) -> Result<Option<Index>> {
    if !db.query_row(
        "SELECT EXISTS(SELECT 1 FROM records WHERE kind=?1 AND id=?2)",
        [INDEX, &s.id],
        |r| r.get::<_, bool>(0),
    )? {
        return Ok(None);
    }
    let value: Index = store::get(db, INDEX, &s.id)?;
    ensure!(
        value.source_id == s.id
            && value.sha256 == s.sha256
            && value.rate == rate(s)
            && ((value.engine == ENGINE && value.threshold == THRESHOLD)
                || (value.engine == NATIVE && value.threshold == LOCAL_THRESHOLD)),
        "拆镜记录与当前原片或引擎不匹配"
    );
    Ok(Some(value))
}

async fn runtime() -> Json<Value> {
    let ready = require_engine().is_ok();
    Json(json!({
        "product":"Moirai", "version":"0.13.0", "protocol":"moirai.production@1",
        "project":"moirai", "ticksPerSecond":120000, "transcript":"moirai.transcript@1",
        "libraryWorkflow":1, "advancedBreakdown":ready, "speechEstimate":ready,
        "mode":if crate::edge::coordinator() {"team"} else {"local"}
    }))
}

async fn status(State(app): State<Shared>) -> ApiResult<Json<Value>> {
    let error = require_engine().err().map(|e| e.to_string());
    let indexed = app
        .db
        .list::<Index>(INDEX)?
        .into_iter()
        .map(|i| i.source_id)
        .collect::<Vec<_>>();
    Ok(Json(
        json!({"engine":ENGINE, "error":error, "indexed":indexed}),
    ))
}

async fn previous(
    State(app): State<Shared>,
    ApiPath(key): ApiPath<String>,
) -> ApiResult<Json<Value>> {
    let result = app.db.transaction(|db| saved(db, &eligible(db, &key)?))?;
    Ok(Json(json!({"index":result, "cached":true})))
}
async fn analyze(
    State(app): State<Shared>,
    ApiPath(key): ApiPath<String>,
) -> ApiResult<Json<Value>> {
    breakdown(app, key, true).await
}

async fn automatic(
    State(app): State<Shared>,
    ApiPath(key): ApiPath<String>,
) -> ApiResult<Json<Value>> {
    breakdown(app, key, false).await
}

async fn breakdown(app: Shared, key: String, only_hypit: bool) -> ApiResult<Json<Value>> {
    ensure_api(!crate::edge::coordinator(), "请在本机素材库中操作")?;
    blocking(move || {
        let s = app.db.transaction(|db| eligible(db, &key))?;
        let dir = app.media.source_dir(&s.id);
        ensure!(
            dir.join("preview.mp4").is_file(),
            "原片尚无可用预览，请先重试原片任务"
        );
        let lock = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(dir.join("hypit.lock"))?;
        fs2::FileExt::try_lock_exclusive(&lock).context("这条原片正在拆镜，完成后请刷新")?;
        if let Some(index) = app.db.transaction(|db| saved(db, &s))? {
            return Ok(Json(json!({"index":index,"cached":true})));
        }
        let path = crate::service::understanding::managed::original(&app, &s)?;
        let index = if !only_hypit && std::env::var_os("MOIRAI_HYPIT_CLI").is_none() {
            native(&app.media, &s, &path)?
        } else {
            understanding::inspect::probe(&app, &s, &path)?;
            let mut cli = local_command(&app, &dir)?;
            cli.args(["media", "boundaries"]).arg(path).args([
                "--rate",
                &rate(&s).to_string(),
                "--threshold",
                &THRESHOLD.to_string(),
                "--json",
            ]);
            let raw = app
                .media
                .run_command(&mut cli, 1800)
                .context("智能拆镜失败，请检查媒体工具及素材编码")?;
            split(&s, serde_json::from_str(&raw).context("无法读取原片切点")?)?
        };
        app.db.transaction(|db| {
            let current = eligible(db, &key)?;
            ensure!(
                current.sha256 == s.sha256 && saved(db, &current)?.is_none(),
                "原片状态已变化，请刷新"
            );
            store::put(db, INDEX, &key, &index)
        })?;
        Ok(Json(json!({"index":index,"cached":false})))
    })
    .await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Selection {
    revision: String,
    indices: BTreeSet<usize>,
}
fn save_selection(db: &Connection, key: &str, selection: Selection) -> Result<Value> {
    let source = eligible(db, key)?;
    let mut index = saved(db, &source)?.context("请先拆镜")?;
    ensure!(
        selection.revision == index.revision,
        "拆镜记录已更新，请刷新"
    );
    ensure!(
        !selection.indices.is_empty()
            && selection.indices.iter().all(|i| *i < index.segments.len()),
        "请选择有效片段"
    );
    let mut created = 0;
    let mut ids = Vec::new();
    let existing = store::list::<Shot>(db, "shot")?
        .into_iter()
        .filter(|s| s.source_id == key && s.status != "deleted")
        .collect::<Vec<_>>();
    for i in selection.indices {
        let segment = &mut index.segments[i];
        let start = segment.start_ticks;
        let end = segment.end_ticks;
        validate_range(start, end, source.duration_ticks)?;
        let previous = existing
            .iter()
            .find(|shot| Some(&shot.id) == segment.shot_id.as_ref())
            .or_else(|| {
                existing
                    .iter()
                    .find(|shot| shot.start_ticks == start && shot.end_ticks == end)
            });
        let shot_id = if let Some(previous) = previous {
            previous.id.clone()
        } else {
            let mut shot = manual_shot(&source);
            shot.name = format!("{} · 镜头 {:02}", source.name, i + 1);
            shot.start_ticks = start;
            shot.end_ticks = end;
            shot.evidence = "画面变化候选，待核对范围和标签".into();
            shot.model_id = if index.engine == NATIVE {
                NATIVE.to_owned()
            } else {
                "moirai-breakdown-v1".to_owned()
            };
            shot.input_mode = if index.engine == NATIVE {
                "ffmpeg"
            } else {
                "breakdown"
            }
            .into();
            shot.analysis_run_id = index.revision.clone();
            audit(db, &shot, "breakdown_select")?;
            store::put(db, "shot", &shot.id, &shot)?;
            created += 1;
            shot.id
        };
        segment.shot_id = Some(shot_id.clone());
        ids.push(shot_id);
    }
    store::put(db, INDEX, key, &index)?;
    Ok(json!({"created":created,"shotIds":ids,"index":index}))
}

async fn select(
    State(app): State<Shared>,
    ApiPath(key): ApiPath<String>,
    Json(input): Json<Selection>,
) -> ApiResult<Json<Value>> {
    ensure_api(!crate::edge::coordinator(), "请在本机素材库中操作")?;
    Ok(Json(
        app.db.transaction(|db| save_selection(db, &key, input))?,
    ))
}
