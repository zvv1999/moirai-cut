//! Compatibility reader for the old export format. Existing files are read
//! only for release order. Never open an external Studio or execute an SVRun.
use super::*;

#[derive(Deserialize, Serialize)]
struct Entry {
    id: String,
    name: String,
    count: usize,
    created_at: u64,
}

fn directory(app: &App, item: &Entry) -> Result<PathBuf> {
    let root = app.config.data_dir.join("hypit-projects").canonicalize()?;
    let dir = root.join(&item.name).canonicalize()?;
    ensure!(
        dir.parent() == Some(root.as_path()) && dir.join("build.svrun").is_file(),
        "工程不存在或已移走"
    );
    Ok(dir)
}
fn summary(item: &Entry, dir: &Path) -> Value {
    let releases = (|| -> Result<Vec<String>> {
        let path = dir.join("moirai.json");
        let stat = fs::symlink_metadata(&path)?;
        ensure!(
            stat.is_file() && stat.len() <= 2_000_000,
            "无效的旧版工程清单"
        );
        let doc: Value = serde_json::from_slice(&fs::read(path)?)?;
        let clips = doc["clips"].as_array().context("缺少分镜")?;
        ensure!(
            doc["schema"] == "moirai.hypit.v1"
                && clips.len() == item.count
                && (1..=100).contains(&clips.len()),
            "工程清单不一致"
        );
        clips
            .iter()
            .map(|v| {
                let key = v["lineage"]["releaseId"].as_str().context("缺少分镜版本")?;
                ensure!(
                    !key.is_empty()
                        && key.len() <= 128
                        && key
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b)),
                    "无效分镜版本"
                );
                Ok(key.to_owned())
            })
            .collect()
    })()
    .ok();
    json!({"id":item.id,"directory":dir,"name":item.name,"count":item.count,"createdAt":item.created_at,"canOpen":false,"releaseIds":releases})
}
pub(super) async fn history(State(app): State<Shared>) -> ApiResult<Json<Vec<Value>>> {
    blocking(move || {
        let records = app.db.list::<Entry>("hypit_project")?;
        Ok(Json(
            records
                .iter()
                .filter_map(|e| directory(&app, e).ok().map(|dir| summary(e, &dir)))
                .take(25)
                .collect(),
        ))
    })
    .await
}
