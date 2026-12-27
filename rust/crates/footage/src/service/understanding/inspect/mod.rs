//! Source-clock inspection. Work labels and transcript evidence have separate lifetimes.
use super::*;
use std::path::Path;
mod study;
mod transcript;

const PROBE: &str = "material_streams_v1";
pub(super) const HEAD: &str = "material_transcript_head_v1";
const TEXT: &str = "material_transcript_v1";

pub(super) fn router() -> Router<Shared> {
    Router::new()
        .route("/sources/{id}/material", get(profile))
        .route(
            "/sources/{id}/transcript",
            get(transcript::read).post(transcript::write),
        )
        .route("/sources/{id}/study", post(study::execute))
        .route("/sources/{id}/study/{digest}", get(study::recall))
        .route("/sources/{id}/study/{digest}/{number}", get(study::file))
}
fn digest(v: &impl Serialize) -> Result<String> {
    Ok(format!("{:x}", Sha256::digest(serde_json::to_vec(v)?)))
}
fn source(db: &Connection, key: &str) -> Result<Source> {
    let s: Source = store::get(db, "source", key)?;
    ensure!(
        s.id == key
            && uuid::Uuid::parse_str(key).is_ok()
            && matches!(
                s.status.as_str(),
                "review" | "ready" | "published" | "failed"
            ),
        "原片不存在或尚未就绪"
    );
    Ok(s)
}
pub(super) fn original(app: &App, s: &Source) -> Result<PathBuf> {
    crate::service::understanding::managed::original(app, s)
}
fn lock(app: &App, s: &Source) -> Result<fs::File> {
    let f = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(app.media.source_dir(&s.id).join("study.lock"))?;
    fs2::FileExt::try_lock_exclusive(&f).context("这条素材正在处理，请稍后再试")?;
    Ok(f)
}
pub(super) fn scratch<T>(app: &App, s: &Source, f: impl FnOnce(&Path) -> Result<T>) -> Result<T> {
    let temp = app
        .media
        .source_dir(&s.id)
        .join(format!("study-tmp-{}", id()));
    fs::create_dir(&temp)?;
    let result = f(&temp);
    let _ = fs::remove_dir_all(&temp);
    result
}
pub(in crate::service) fn module(app: &App, dir: &Path, input: Value) -> Result<Value> {
    let cli = hypit::require_engine()?;
    fs::write(dir.join("input.json"), serde_json::to_vec(&input)?)?;
    let mut cmd = hypit::local_node(app, dir)?;
    cmd.args(["--input-type=module", "-e", include_str!("modules.mjs")])
        .arg(cli);
    let raw = app.media.run_command(&mut cmd, 180)?;
    Ok(serde_json::from_str(&raw)?)
}
fn probe_id(s: &Source) -> String {
    format!("{}:{}", hypit::ENGINE, s.sha256)
}
pub(in crate::service) fn probe(app: &App, s: &Source, path: &Path) -> Result<Value> {
    let k = probe_id(s);
    if let Some(v) = app.db.transaction(|db| optional::<Value>(db, PROBE, &k))? {
        return Ok(v);
    }
    let mut cmd = hypit::local_command(app, &app.media.source_dir(&s.id))?;
    cmd.args(["media", "probe"]).arg(path).arg("--json");
    let mut raw: Value = serde_json::from_str(&app.media.run_command(&mut cmd, 120)?)?;
    let n = raw["duration"].as_f64().context("未读到原片时长")?;
    ensure!(
        raw["hasVideo"] == true && n > 0. && raw["hasAudio"].is_boolean(),
        "原片缺少可用视频轨"
    );
    raw.as_object_mut().unwrap().remove("path");
    let data = json!({"engine":hypit::ENGINE,"streams":raw,"rotation":s.rotation,"colorTransfer":s.color_transfer,
 "displayWidth":s.width,"displayHeight":s.height,"fps":s.fps,"durationSeconds":seconds(s.duration_ticks),
 "durationConflict":(n-seconds(s.duration_ticks)).abs()>0.15});
    app.db.transaction(|db| {
        ensure!(source(db, &s.id)?.sha256 == s.sha256, "原片已变化");
        store::put(db, PROBE, &k, &data)
    })?;
    Ok(data)
}
pub(super) fn summary(db: &Connection, s: &Source) -> Result<Value> {
    Ok(json!({"probe":optional::<Value>(db,PROBE,&probe_id(s))?,
 "transcript":optional::<Value>(db,HEAD,&s.sha256)?.map(transcript::public_head),"recent":study::recent(db,s)?}))
}
async fn profile(
    State(app): State<Shared>,
    ApiPath(key): ApiPath<String>,
) -> ApiResult<Json<Value>> {
    ensure_api(!crate::edge::coordinator(), "素材检查仅在本机执行")?;
    blocking(move || {
        let src = app.db.transaction(|db| source(db, &key))?;
        let configured = std::env::var_os("MOIRAI_HYPIT_CLI").is_some();
        if configured
            && app
                .db
                .transaction(|db| optional::<Value>(db, PROBE, &probe_id(&src)))?
                .is_none()
        {
            let _guard = lock(&app, &src)?;
            probe(&app, &src, &original(&app, &src)?)?;
        }
        let mut result = app.db.transaction(|db| summary(db, &src))?;
        result["sourceSha256"] = json!(src.sha256);
        result["engineReady"] = json!(hypit::require_engine().is_ok());
        result["recognizer"] = json!(transcript::engine().map(|_| "local"));
        result["durationSeconds"] = json!(seconds(src.duration_ticks));
        Ok(Json(result))
    })
    .await
}
pub(super) fn words_for(db: &Connection, sha: &str) -> Result<Vec<transcript::Word>> {
    let Some(head) = optional::<Value>(db, HEAD, sha)? else {
        return Ok(vec![]);
    };
    let v: transcript::Entry =
        store::get(db, TEXT, head["revision"].as_str().context("转写版本异常")?)?;
    ensure!(v.source_sha256 == sha, "转写与素材不一致");
    Ok(v.document
        .passages
        .into_iter()
        .flat_map(|p| p.words)
        .collect())
}
pub(super) fn spoken(words: &[transcript::Word], start: i64, end: i64) -> String {
    words
        .iter()
        .filter(|w| match (w.start_seconds, w.end_seconds) {
            (Some(a), Some(b)) => a < seconds(end) && b > seconds(start) && b > a,
            _ => false,
        })
        .map(|w| w.text.as_str())
        .collect::<Vec<_>>()
        .join("")
}
#[cfg(test)]
mod tests;

pub(in crate::service) fn speech_at(
    db: &Connection,
    sha: &str,
    start: i64,
    end: i64,
) -> Result<String> {
    Ok(spoken(&words_for(db, sha)?, start, end))
}
