// The native Agent process grants one local file at a time. Never accept a
// filesystem path from a browser or let a remote library register local files.
use super::*;
use std::time::SystemTime;

const LINK: &str = "source_link_v1";
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RequestKey {
    ticket: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Grant {
    path: PathBuf,
    sha256: String,
    library_id: String,
    relative: String,
    #[serde(default)]
    sparse: bool,
    #[serde(default)]
    source_only: bool,
}
#[derive(Serialize, Deserialize)]
struct External {
    file: String,
    path_digest: String,
    bytes: u64,
    modified: SystemTime,
    sparse: bool,
}
impl External {
    fn current(&self, path: &Path) -> bool {
        path.is_absolute()
            && path.canonicalize().is_ok_and(|p| p == path)
            && fs::metadata(path).is_ok_and(|m| {
                m.is_file() && m.len() == self.bytes && m.modified().ok() == Some(self.modified)
            })
            && self.path_digest == path_hash(path)
    }
}
fn path_hash(path: &Path) -> String {
    format!("{:x}", Sha256::digest(path.as_os_str().as_encoded_bytes()))
}

pub(super) fn router() -> Router<Shared> {
    Router::new()
        .route("/work-archive/attach", post(attach))
        .route("/work-archive/managed", post(inventory))
}
pub(in crate::service) fn original(app: &App, src: &Source) -> Result<PathBuf> {
    let path = Path::new(&src.path);
    let file = path
        .canonicalize()
        .context("原片不在线，请接回原盘并检查原路径")?;
    let dir = app.media.source_dir(&src.id).canonicalize()?;
    if !file.starts_with(dir) {
        let binding = app
            .db
            .get::<External>(LINK, &src.id)
            .context("原片未在本机授权关联")?;
        ensure!(binding.current(path), "原片位置或内容已变，请重新关联");
    }
    ensure!(
        file.is_file() && storage::hash(&file)? == src.sha256,
        "原片摘要不一致，请重新核对源文件"
    );
    Ok(file)
}
pub(in crate::service) fn require_link(app: &App, src: &Source) -> Result<()> {
    let path = Path::new(&src.path);
    // Existing local libraries also keep some originals directly under the media root.
    if app
        .db
        .transaction(|db| Ok(optional::<External>(db, LINK, &src.id)?.is_some()))?
    {
        original(app, src)?;
    } else {
        ensure!(
            path.canonicalize()?
                .starts_with(app.media.root.canonicalize()?),
            "原片不在当前库"
        );
    }
    Ok(())
}
pub(in crate::service) fn status(app: &App, src: &Source) -> Option<(bool, bool)> {
    let link = app.db.get::<External>(LINK, &src.id).ok()?;
    Some((link.current(Path::new(&src.path)), link.sparse))
}
async fn inventory(State(app): State<Shared>) -> ApiResult<Json<Value>> {
    ensure_api(!crate::edge::coordinator(), "仅本机可关联原片")?;
    blocking(move||app.db.transaction(|db|{
    let mut items=vec![];
    let shots=store::list::<Shot>(db,"shot")?;
    for s in store::list::<Source>(db,"source")? {
        if s.status=="deleted"{continue;}
        let Some(b)=optional::<External>(db,LINK,&s.id)? else{continue;};
        let linked:Vec<_>=shots.iter().filter(|t|t.source_id==s.id && t.status!="deleted").collect();
        let rows=history::records(db,&s.sha256)?;
        let mut covered=BTreeSet::new();
        for t in &linked {covered.extend(actions::covered(db,t)?);}
        let complete=!rows.is_empty() && rows.iter().all(|r|covered.contains(&r.receipt_id));
        let dir=app.media.source_dir(&s.id);
        let preview=dir.join("preview.mp4").is_file()&&dir.join("poster.jpg").is_file();
        let ids:Vec<_>=linked.iter().filter(|t|matches!(t.input_mode.as_str(),"work-import"|"action-edit")).map(|t|&t.id).collect();
        items.push(json!({"file":b.file,"sha256":s.sha256,"sourceId":s.id,"current":b.current(Path::new(&s.path)),
          "complete":complete && preview,"preview":preview,"pathDigest":b.path_digest,"shotIds":ids}));
    }
    Ok(Json(json!({"items":items})))
 })).await
}
fn timestamps(app: &App, s: &Source) -> Result<Vec<i64>> {
    // H.264/HEVC packets carry presentation timestamps in the camera source.
    // Decode paths without a complete PTS table with the standard reader.
    let read = || -> Result<Vec<i64>> {
        let out = app.media.run(
            &app.media.ffprobe,
            &crate::media::strings(&[
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "packet=pts_time",
                "-of",
                "csv=p=0",
                &s.path,
            ]),
            300,
        )?;
        let mut pts: Vec<_> = out
            .lines()
            .map(|v| v.trim_end_matches(',').parse::<f64>())
            .collect::<Result<Vec<_>, _>>()?;
        ensure!(
            !pts.is_empty() && pts.iter().all(|x| x.is_finite()),
            "无有效时间戳"
        );
        pts.sort_by(f64::total_cmp);
        let first = pts[0];
        let mut times: Vec<i64> = pts
            .iter()
            .map(|t| ((t - first) * TICKS as f64).round() as i64)
            .collect();
        ensure!(
            times.windows(2).all(|w| w[1] > w[0])
                && times
                    .last()
                    .is_some_and(|t| *t < s.duration_ticks && s.duration_ticks - t < TICKS),
            "时间戳不完整"
        );
        times.push(s.duration_ticks);
        Ok(times)
    };
    read().or_else(|_| app.media.frame_times(s))
}
fn ticket_dir(app: &App) -> PathBuf {
    app.home.join("Library/Caches/Moirai/source-import")
}
async fn attach(
    State(app): State<Shared>,
    headers: HeaderMap,
    Json(req): Json<RequestKey>,
) -> ApiResult<Json<Value>> {
    ensure_api(!crate::edge::coordinator(), "仅本机可关联原片")?;
    blocking(move || {
        ensure!(
            req.ticket.len() == 64 && req.ticket.bytes().all(|b| b.is_ascii_hexdigit()),
            "本机交接编号无效"
        );
        let dir = ticket_dir(&app);
        let ticket = dir.join(format!("{}.json", req.ticket));
        let proxy = dir.join(format!("{}.mp4", req.ticket));
        let meta = ticket
            .symlink_metadata()
            .context("本机导入请求不存在或已经结束")?;
        ensure!(
            meta.is_file() && meta.len() < 16384 && meta.modified()?.elapsed()?.as_secs() < 600,
            "本机交接已过期"
        );
        let g: Grant = serde_json::from_slice(&fs::read(&ticket)?)?;
        ensure!(
            headers
                .get("x-footage-library")
                .and_then(|v| v.to_str().ok())
                == Some(&g.library_id),
            "素材库已切换"
        );
        fs::remove_file(ticket)?;
        register(&app, g, &proxy).map(Json)
    })
    .await
}
fn register(app: &App, g: Grant, proxy: &Path) -> Result<Value> {
    let path = &g.path;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .context("原片名无效")?;
    let relative = Path::new(&g.relative);
    ensure!(
        path.is_absolute()
            && path.ends_with(relative)
            && relative
                .components()
                .all(|c| matches!(c, std::path::Component::Normal(_)))
            && path.canonicalize()? == *path
            && path.is_file()
            && name.len() <= 500
            && g.relative.len() <= 1800
            && ["mov", "mp4", "avi", "mxf", "webm", "mkv", "m4v"]
                .contains(&media_extension(name).as_str()),
        "请使用已选目录内的原片"
    );
    let meta = fs::metadata(path)?;
    let mut binding = External {
        file: g.relative.clone(),
        path_digest: path_hash(path),
        bytes: meta.len(),
        modified: meta.modified()?,
        sparse: g.sparse,
    };
    let rows = app.db.transaction(|db| history::records(db, &g.sha256))?;
    ensure!(
        (g.source_only || !rows.is_empty()) && rows.iter().all(|r| r.original_sha256 == g.sha256),
        "原片没有可关联的时间段"
    );
    ensure!(storage::hash(path)? == g.sha256, "原片摘要不符");
    let old = app.db.transaction(|db| duplicate_import(db, &g.sha256))?;
    let existing = old.as_ref().and_then(|v| v["sourceId"].as_str());
    let mut s = if let Some(k) = existing {
        let current = app.db.get::<Source>("source", k)?;
        ensure!(
            current.status != "deleted" && current.sha256 == g.sha256,
            "原片版本已变"
        );
        current
    } else {
        let batch = relative
            .parent()
            .and_then(|p| p.file_name())
            .and_then(|n| n.to_str())
            .unwrap_or("Agent");
        app.media.source(
            path,
            name.to_owned(),
            "未指定".into(),
            batch.to_owned(),
            g.sha256.clone(),
            id(),
        )?
    };
    let managed = existing.is_some()
        && !app
            .db
            .transaction(|db| Ok(optional::<External>(db, LINK, &s.id)?.is_some()))?;
    if !managed {
        s.path = path.to_string_lossy().into_owned();
    }
    if existing.is_none() {
        s.status = "review".into();
    }
    let dir = app.media.source_dir(&s.id);
    let result = (|| -> Result<Value> {
        let times = if g.source_only {
            vec![]
        } else {
            timestamps(app, &s)?
        };
        fs::create_dir_all(&dir)?;
        let video = dir.join("preview.mp4");
        let poster = dir.join("poster.jpg");
        if video.is_file() && existing.is_some() && !managed {
            binding.sparse = app.db.get::<External>(LINK, &s.id)?.sparse;
        }
        if !video.is_file() {
            ensure!(proxy.symlink_metadata()?.is_file(), "缺少本机预览");
            let profile = app.media.probe(proxy)?;
            let duration: f64 = profile["format"]["duration"]
                .as_str()
                .context("预览无时长")?
                .parse()?;
            ensure!(
                (duration - seconds(s.duration_ticks)).abs() < 0.55,
                "预览与原片时长不一致"
            );
            let tmp = dir.join(format!("{}.mp4", id()));
            fs::copy(proxy, &tmp)?;
            fs::rename(tmp, &video)?;
        }
        if !poster.is_file() {
            app.media.poster(&video, &poster)?;
        }
        ensure!(binding.current(path), "原片在关联期间发生了变化");
        app.db.transaction(|db| {
            let actual = duplicate_import(db, &g.sha256)?;
            ensure!(
                actual.as_ref().and_then(|v| v["sourceId"].as_str()) == existing,
                "原片已被其他任务导入，请重试"
            );
            if existing.is_none() {
                store::put(db, "source", &s.id, &s)?;
            } else if !managed {
                let mut previous = store::get::<Source>(db, "source", &s.id)?;
                previous.path = s.path.clone();
                store::put(db, "source", &s.id, &previous)?;
            }
            if !managed {
                store::put(db, LINK, &s.id, &binding)?;
            }
            // Registering a source for breakdown must not materialize historical windows as shots.
            let mut value = if g.source_only {
                json!({"created":0,"shotIds":[]})
            } else {
                history::associate(db, &s, &rows, &times)?
            };
            value["sourceId"] = json!(&s.id);
            value["reused"] = json!(existing.is_some());
            value["file"] = json!(&g.relative);
            Ok(value)
        })
    })();
    if existing.is_none() && result.is_err() {
        let _ = fs::remove_dir_all(dir);
    }
    result
}
