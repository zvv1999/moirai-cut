use super::*;
use std::{collections::BTreeSet, process::Command};

const KIND: &str = "visual_sheet_v1";
const MAX_BATCH: usize = 12;
const CELL: usize = 256;
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Window {
    pub id: usize,
    pub segment: usize,
    pub start_ticks: i64,
    pub end_ticks: i64,
    pub frames: usize,
}

// Windows bound the size of each image, not the duration of an action.
pub(super) fn windows(index: &Index) -> Vec<Window> {
    let mut out = Vec::new();
    for (segment, clip) in index.segments.iter().enumerate() {
        let len = clip.end_ticks - clip.start_ticks;
        let parts = 1 + (len - 1) / (6 * TICKS);
        for p in 0..parts {
            let start = clip.start_ticks + len * p / parts;
            let end = clip.start_ticks + len * (p + 1) / parts;
            out.push(Window {
                id: out.len(),
                segment,
                start_ticks: start,
                end_ticks: end,
                frames: if end - start > 3 * TICKS { 6 } else { 3 },
            });
        }
    }
    out
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(super) struct Sheet {
    pub id: usize,
    pub times: Vec<f64>,
    pub engine: String,
    pub digest: String,
}

fn record(revision: &str, n: usize) -> String {
    format!("{revision}:{n}")
}
fn folder(media: &Media, source: &Source, index: &Index) -> Result<PathBuf> {
    let rev = uuid::Uuid::parse_str(&index.revision)?;
    let key = uuid::Uuid::parse_str(&source.id)?;
    Ok(media
        .source_dir(&key.to_string())
        .join("visual-v1")
        .join(rev.to_string()))
}

fn valid(sheet: &Sheet, w: &Window) -> bool {
    sheet.id == w.id
        && sheet.times.len() == w.frames
        && sheet
            .times
            .iter()
            .all(|x| x.is_finite() && *x >= seconds(w.start_ticks) && *x < seconds(w.end_ticks))
        && sheet.times.windows(2).all(|pair| pair[0] <= pair[1])
}

pub(super) fn existing(db: &Connection, revision: &str, w: &Window) -> Result<Option<Sheet>> {
    let Some(sheet) = optional::<Sheet>(db, KIND, &record(revision, w.id))? else {
        return Ok(None);
    };
    ensure!(valid(&sheet, w), "分镜证据不匹配，请重新取帧");
    Ok(Some(sheet))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RequestPage {
    revision: String,
    ids: BTreeSet<usize>,
}

pub(super) async fn make(
    State(app): State<Shared>,
    ApiPath(key): ApiPath<String>,
    Json(req): Json<RequestPage>,
) -> ApiResult<Json<Value>> {
    ensure_api(!crate::edge::coordinator(), "请在本机素材库取帧")?;
    blocking(move || Ok(Json(prepare(&app, &key, req)?))).await
}

fn prepare(app: &App, key: &str, req: RequestPage) -> Result<Value> {
    ensure!(
        !req.ids.is_empty() && req.ids.len() <= MAX_BATCH,
        "每次取 1 到 12 组画面"
    );
    let (src, idx) = app
        .db
        .transaction(|db| context(db, key, Some(&req.revision)))?;
    let windows = windows(&idx);
    ensure!(req.ids.iter().all(|i| *i < windows.len()), "画面编号不存在");
    let dir = folder(&app.media, &src, &idx)?;
    fs::create_dir_all(&dir)?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join("sheets.lock"))?;
    fs2::FileExt::try_lock_exclusive(&lock).context("当前原片正在取帧，请稍后重试")?;
    let mut sheets = Vec::new();
    let mut needed = Vec::new();
    for n in req.ids {
        let w = &windows[n];
        let saved = app.db.transaction(|db| existing(db, &idx.revision, w))?;
        if let Some(v) = saved
            && storage::hash(&dir.join(format!("{n}.jpg"))).is_ok_and(|hash| hash == v.digest)
        {
            sheets.push(v);
        } else {
            needed.push(w);
        }
    }
    let reused = sheets.len();
    if !needed.is_empty() {
        let file = crate::service::understanding::managed::original(app, &src)?;
        let temp = dir.join(id());
        fs::create_dir(&temp)?;
        let run = (|| -> Result<()> {
            let added = if std::env::var_os("MOIRAI_HYPIT_CLI").is_some() {
                hypit_tiles(app, &file, &temp, &needed)?
            } else {
                local_tiles(&app.media, &src, &temp, &needed)?
            };
            for (w, sheet) in needed.iter().zip(&added) {
                ensure!(valid(sheet, w), "分镜证据时间超出观察窗口");
                let name = format!("{}.jpg", w.id);
                fs::rename(temp.join(&name), dir.join(name))?;
            }
            app.db.transaction(|db| {
                context(db, key, Some(&idx.revision))?;
                for sheet in &added {
                    store::put(db, KIND, &record(&idx.revision, sheet.id), sheet)?;
                }
                Ok(())
            })?;
            sheets.extend(added);
            Ok(())
        })();
        let _ = fs::remove_dir_all(temp);
        run?;
    }
    sheets.sort_by_key(|s| s.id);
    Ok(json!({"revision":idx.revision,"reused":reused,"sheets":sheets}))
}

#[derive(Deserialize)]
struct Grid {
    id: String,
    path: PathBuf,
    frames: Vec<Frame>,
}
#[derive(Deserialize)]
struct Frame {
    at: f64,
}
#[derive(Deserialize)]
struct Output {
    grids: Vec<Grid>,
}

fn hypit_tiles(app: &App, file: &Path, temp: &Path, batch: &[&Window]) -> Result<Vec<Sheet>> {
    let ranges: Vec<_> = batch
        .iter()
        .map(|w| {
            json!({
                "id":format!("w{}",w.id), "start":seconds(w.start_ticks),
                "end":(seconds(w.end_ticks)*1000.).floor()/1000.,"frames":w.frames
            })
        })
        .collect();
    fs::write(temp.join("ranges.json"), serde_json::to_vec(&ranges)?)?;
    let mut cmd = hypit::local_command(app, temp)?;
    cmd.args(["media", "tiles"]).arg(file).args([
        "--ranges",
        "ranges.json",
        "--cell",
        &CELL.to_string(),
        "--columns",
        "3",
        "--rows",
        "2",
        "--to",
        "grids",
        "--json",
    ]);
    let raw = app.media.run_command(&mut cmd, 900)?;
    let output: Output = serde_json::from_str(&raw).context("无法解析镜头取帧结果")?;
    ensure!(batch.len() == output.grids.len(), "取帧结果与分镜数量不符");
    let root = temp.join("grids").canonicalize()?;
    batch
        .iter()
        .zip(output.grids)
        .map(|(w, grid)| {
            let path = grid.path.canonicalize()?;
            ensure!(
                path.parent() == Some(root.as_path()) && grid.id == format!("w{}", w.id),
                "取帧结果与原片区间不符"
            );
            let digest = storage::hash(&path)?;
            fs::rename(path, temp.join(format!("{}.jpg", w.id)))?;
            Ok(Sheet {
                id: w.id,
                engine: format!("hypit-{}", hypit::ENGINE),
                times: grid.frames.into_iter().map(|f| f.at).collect(),
                digest,
            })
        })
        .collect()
}

// The fallback selects actual decoded frame numbers. It never supplies a semantic label.
fn local_tiles(media: &Media, src: &Source, temp: &Path, batch: &[&Window]) -> Result<Vec<Sheet>> {
    let pts = media.frame_times(src)?;
    let frames = &pts[..pts.len() - 1];
    batch
        .iter()
        .map(|w| {
            let start = frames.partition_point(|t| *t < w.start_ticks);
            let end = frames.partition_point(|t| *t < w.end_ticks);
            ensure!(end > start, "观察窗口中无可用视频帧");
            let numbers: Vec<_> = (0..w.frames)
                .map(|i| start + (end - start) * (2 * i + 1) / (2 * w.frames))
                .collect();
            let times = numbers.iter().map(|&n| seconds(frames[n])).collect();
            let target = temp.join(format!("{}.jpg", w.id));
            let pattern = temp.join(format!("{}-%d.jpg", w.id));
            let selected = numbers.iter().copied().collect::<BTreeSet<_>>();
            let test = selected
                .iter()
                .map(|n| format!("eq(n,{n})"))
                .collect::<Vec<_>>()
                .join("+");
            media.run_command(
                Command::new(&media.ffmpeg)
                    .args([
                        "-v",
                        "error",
                        "-i",
                        &src.path,
                        "-an",
                        "-vf",
                        &format!("select='{test}',scale={CELL}:-2"),
                        "-fps_mode",
                        "passthrough",
                        "-q:v",
                        "3",
                    ])
                    .arg(pattern),
                300,
            )?;
            for (i, n) in numbers.iter().enumerate() {
                let file = selected.iter().position(|x| x == n).context("缺少分镜帧")? + 1;
                fs::copy(
                    temp.join(format!("{}-{file}.jpg", w.id)),
                    temp.join(format!("{}-cell-{}.jpg", w.id, i + 1)),
                )?;
            }
            media.run_command(
                Command::new(&media.ffmpeg)
                    .args(["-v", "error", "-i"])
                    .arg(temp.join(format!("{}-cell-%d.jpg", w.id)))
                    .args([
                        "-vf",
                        &format!("tile=3x{}", w.frames / 3),
                        "-frames:v",
                        "1",
                        "-q:v",
                        "3",
                    ])
                    .arg(&target),
                60,
            )?;
            Ok(Sheet {
                id: w.id,
                times,
                engine: "ffmpeg".into(),
                digest: storage::hash(&target)?,
            })
        })
        .collect()
}

pub(super) async fn image(
    State(app): State<Shared>,
    ApiPath((key, rev, n)): ApiPath<(String, String, usize)>,
) -> ApiResult<Response> {
    blocking(move || {
        let (src, idx, sheet) = app.db.transaction(|db| {
            let (src, idx) = context(db, &key, Some(&rev))?;
            let all = windows(&idx);
            let w = all.get(n).context("分镜证据不存在")?;
            let sheet = existing(db, &rev, w)?.context("尚未取帧")?;
            Ok((src, idx, sheet))
        })?;
        let file = folder(&app.media, &src, &idx)?.join(format!("{n}.jpg"));
        ensure!(
            fs::metadata(&file)?.len() <= 8 * 1024 * 1024,
            "分镜证据过大"
        );
        let bytes = fs::read(file)?;
        ensure!(
            format!("{:x}", Sha256::digest(&bytes)) == sheet.digest,
            "证据图片校验失败，请重新取帧"
        );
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
