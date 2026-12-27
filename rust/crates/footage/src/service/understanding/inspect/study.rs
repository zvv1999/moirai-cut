use super::*;
const CACHE: &str = "material_study_v1";

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Span {
    start: f64,
    end: f64,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Line {
    key: String,
    text: String,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Region {
    id: String,
    boxes: Vec<Option<[f64; 4]>>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Projection {
    frame_digest: String,
    width: u32,
    height: u32,
    fit: String,
    series: Vec<Region>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Study {
    source_sha256: String,
    kind: String,
    transcript_revision: Option<String>,
    #[serde(default)]
    spans: Vec<Span>,
    #[serde(default)]
    at: Vec<f64>,
    frames: Option<usize>,
    every: Option<f64>,
    #[serde(default)]
    every_frame: bool,
    #[serde(default)]
    label_time: bool,
    #[serde(default)]
    phrase: String,
    occurrence: Option<usize>,
    padding: Option<f64>,
    #[serde(default)]
    lines: Vec<Line>,
    #[serde(skip_serializing_if = "Option::is_none")]
    projection: Option<Projection>,
}
impl Study {
    pub(super) fn check(&self, duration: f64, fps: f64) -> Result<()> {
        let k = self.kind.as_str();
        let clip = matches!(k, "clip" | "audio");
        let image = matches!(k, "frames" | "tile" | "tiles");
        let phrase = !self.phrase.is_empty();
        ensure!(
            image || clip || matches!(k, "align" | "locate" | "regions"),
            "未知的素材操作"
        );
        ensure!(
            self.spans.len() <= 16
                && self.at.len() <= 32
                && self.at.iter().all(|&t| t >= 0. && t < duration),
            "取帧数量或时间超出原片"
        );
        let mut end = 0.;
        let mut total = 0.;
        for r in &self.spans {
            ensure!(
                r.start >= end && r.end > r.start && r.end <= duration + 0.0001,
                "区间应在原片内按时间排列且不相交"
            );
            end = r.end;
            total += r.end - r.start;
        }
        ensure!(
            self.phrase.len() <= 256
                && (!phrase || self.transcript_revision.is_some())
                && self.padding.is_none_or(|v| (0.0..=5.0).contains(&v))
                && self.occurrence != Some(0),
            "需要词稿版本且匹配序号从 1 开始"
        );
        ensure!(
            (image && phrase) || (self.occurrence.is_none() && self.padding.is_none()),
            "仅台词取帧支持指定序号和前后留量"
        );
        ensure!(
            (k == "align") != self.lines.is_empty(),
            "只有脚本对齐需要非空脚本"
        );
        if !image {
            ensure!(
                !self.every_frame
                    && self.frames.is_none()
                    && self.every.is_none()
                    && (k == "locate" || self.at.is_empty()),
                "该操作不支持画面采样"
            );
        }
        ensure!(
            !self.label_time || k == "frames" || (k == "clip" && self.spans.len() == 1),
            "烧录时间只适用于独立帧或单段视频"
        );
        ensure!(
            (k == "regions") == self.projection.is_some(),
            "区域投影需要提供原始帧与对应位置"
        );
        if let Some(p) = &self.projection {
            ensure!(
                !phrase
                    && self.spans.is_empty()
                    && self.transcript_revision.is_none()
                    && p.frame_digest.len() == 64
                    && p.frame_digest.bytes().all(|c| c.is_ascii_hexdigit())
                    && (1..=16384).contains(&p.width)
                    && (1..=16384).contains(&p.height)
                    && matches!(p.fit.as_str(), "cover" | "contain")
                    && (1..=16).contains(&p.series.len())
                    && p.series.iter().all(|r| !r.id.trim().is_empty()
                        && r.id.len() <= 128
                        && (1..=32).contains(&r.boxes.len())),
                "请提供 1 到 16 组有效区域和目标画幅"
            );
            return Ok(());
        }
        if clip {
            ensure!(
                !self.spans.is_empty()
                    && total <= 120.
                    && self.transcript_revision.is_none()
                    && !phrase,
                "裁切需指定 120 秒以内原片区间，台词请先定位"
            );
            return Ok(());
        }
        if !image {
            ensure!(
                self.transcript_revision.is_some() && self.spans.is_empty(),
                "台词分析需要指定词稿版本"
            );
            if k == "align" {
                let mut ids = BTreeSet::new();
                ensure!(
                    !phrase
                        && self.lines.len() <= 80
                        && self.lines.iter().all(|l| !l.text.trim().is_empty()
                            && l.text.len() <= 1200
                            && !l.key.trim().is_empty()
                            && l.key.len() < 120
                            && ids.insert(l.key.as_str())),
                    "脚本须有唯一标识与正文"
                );
            } else {
                ensure!(phrase || !self.at.is_empty(), "请指定短语或时间点")
            }
            return Ok(());
        }
        let modes = self.every_frame as usize
            + self.every.is_some() as usize
            + self.frames.is_some() as usize
            + (!self.at.is_empty()) as usize;
        ensure!(
            modes <= 1
                && (!phrase || self.spans.is_empty() && self.at.is_empty())
                && (self.at.is_empty() || self.spans.is_empty())
                && (self.spans.len() <= 1 || k == "tiles"),
            "定点、区间和台词不能混用，多区间请用 tiles"
        );
        let n = self.spans.len().max(1);
        let length = if self.spans.is_empty() {
            duration
        } else {
            total
        };
        let cap = if k == "tiles" { 96 } else { 32 };
        if self.every_frame {
            ensure!(
                k != "tile"
                    && !self.spans.is_empty()
                    && length <= 4.
                    && fps > 0.
                    && length * fps <= cap as f64,
                "原帧解码请明确指定短区间并减少帧数"
            );
        } else if let Some(e) = self.every {
            ensure!(
                e >= 0.001 && length / e + n as f64 <= cap as f64,
                "请加大采样间隔或缩短区间"
            );
        } else if self.at.is_empty() {
            let count = self.frames.unwrap_or(6);
            ensure!(
                k != "frames" && (2..=cap / n).contains(&count),
                "独立帧需要指定时间点或间隔，拼图请调整采样数量"
            );
        }
        Ok(())
    }
}

fn make(
    app: &App,
    s: &Source,
    path: &Path,
    dir: &Path,
    q: &Study,
) -> Result<(Value, Vec<PathBuf>)> {
    let k = q.kind.as_str();
    if let Some(p) = &q.projection {
        let prev: Value = app
            .db
            .transaction(|db| store::get(db, CACHE, &cache_id(s, &p.frame_digest)))?;
        ensure!(
            prev["kind"] == "frames"
                && prev["result"]["labeled"] != true
                && prev["transcriptRevision"].is_null()
                && prev["cleanFrames"] == true,
            "请先提取无时间标记、无字幕的独立帧"
        );
        let frames = prev["result"]["frames"].as_array().context("缺少帧信息")?;
        ensure!(
            p.series.iter().all(|r| r.boxes.len() == frames.len()),
            "每组位置要与已取帧数一致，未知处填 null"
        );
        for i in 0..frames.len() {
            checked(app, s, &prev, &p.frame_digest, i)?;
        }
        let times = frames.iter().map(|f| &f["at"]).collect::<Vec<_>>();
        let v = module(
            app,
            dir,
            json!({"op":"regions","projection":p,"times":times,"width":s.width,"height":s.height}),
        )?;
        return Ok((v, vec![]));
    }
    let mut cmd = hypit::local_command(app, dir)?;
    let mut around = None;
    if let Some(rev) = &q.transcript_revision {
        let e = app
            .db
            .transaction(|db| transcript::entry(db, &s.sha256, rev))?;
        fs::write(dir.join("transcript.json"), e.document.for_component()?)?;
        if k == "locate" || k == "align" {
            ensure!(
                k != "align" || e.granularity != "cue",
                "SRT 只有整句时间，无法做逐词对齐"
            );
            let mut result = module(
                app,
                dir,
                json!({"op":k,"phrase":q.phrase,"at":q.at,"lines":q.lines,"cue":e.granularity=="cue"}),
            )?;
            result["granularity"] = json!(e.granularity);
            return Ok((result, vec![]));
        }
        if !q.phrase.is_empty() {
            let matches = module(
                app,
                dir,
                json!({"op":"locate","phrase":q.phrase,"at":[],"cue":e.granularity=="cue"}),
            )?;
            let ranges = matches["ranges"].as_array().context("缺少台词时间")?;
            ensure!(!ranges.is_empty(), "没有匹配时间，请使用完整词组或原片区间");
            ensure!(
                q.occurrence.is_some() || ranges.len() == 1,
                "该台词出现 {} 次，请先用 locate 查看时间，再指定 occurrence",
                ranges.len()
            );
            let r = ranges
                .get(q.occurrence.unwrap_or(1) - 1)
                .context("匹配序号超出范围")?;
            let pad = q.padding.unwrap_or(0.3);
            let a = (r["start"].as_f64().context("缺少起点")? - pad).max(0.);
            let b = (r["end"].as_f64().context("缺少终点")? + pad).min(
                probe(app, s, path)?["streams"]["duration"]
                    .as_f64()
                    .context("缺少时长")?,
            );
            ensure!(a < b, "台词时间无效");
            around = Some(Span { start: a, end: b });
        }
    }
    cmd.arg("media");
    if matches!(k, "clip" | "audio") {
        cmd.arg("cut");
        if k == "audio" {
            ensure!(
                seconds(s.duration_ticks) <= 600. && path.metadata()?.len() <= 1024 * 1024 * 1024,
                "单独提取音频上限 10 分钟、1 GB"
            );
            module(app, dir, json!({"op":"pcm","original":path}))?;
            cmd.arg("voice.wav");
        } else {
            cmd.arg(path);
        }
        for r in &q.spans {
            cmd.arg("--keep").arg(format!("{}:{}", r.start, r.end));
        }
        cmd.args(["--to", if k == "audio" { "clip.wav" } else { "clip.mp4" }]);
    } else {
        cmd.arg(k).arg(path);
        if q.transcript_revision.is_some() {
            cmd.args(["--transcript", "transcript.json"]);
        }
        if !q.at.is_empty() {
            cmd.arg("--at").arg(
                q.at.iter()
                    .map(ToString::to_string)
                    .collect::<Vec<_>>()
                    .join(","),
            );
        } else if q.spans.len() > 1 {
            let mut ranges = json!(q.spans);
            for r in ranges.as_array_mut().context("区间缺失")? {
                if let Some(v) = q.every {
                    r["every"] = json!(v)
                } else if !q.every_frame {
                    r["frames"] = json!(q.frames.unwrap_or(6))
                }
            }
            fs::write(dir.join("ranges.json"), serde_json::to_vec(&ranges)?)?;
            cmd.args(["--ranges", "ranges.json"]);
        } else {
            if let Some(r) = q.spans.first().or(around.as_ref()) {
                cmd.arg("--start")
                    .arg(r.start.to_string())
                    .arg("--end")
                    .arg(r.end.to_string());
            }
            if let Some(e) = q.every {
                cmd.arg("--every").arg(e.to_string());
            } else if !q.every_frame {
                cmd.arg("--frames").arg(q.frames.unwrap_or(6).to_string());
            }
        }
        if q.every_frame {
            cmd.arg("--every-frame");
        }
        cmd.args(["--to", if k == "tile" { "grid.jpg" } else { "pictures" }]);
    }
    if q.label_time {
        cmd.arg("--label-time");
    }
    cmd.arg("--json");
    let mut info: Value = serde_json::from_str(&app.media.run_command(&mut cmd, 240)?)?;
    let mut files = vec![];
    let dest = dir.canonicalize()?;
    let mut take = |row: &mut Value| -> Result<()> {
        let path = row
            .as_object_mut()
            .and_then(|v| v.remove("path"))
            .context("缺少输出路径")?;
        let p = dir
            .join(path.as_str().context("非法输出路径")?)
            .canonicalize()?;
        let ext = match k {
            "audio" => "wav",
            "clip" => "mp4",
            _ => "jpg",
        };
        ensure!(
            p.starts_with(&dest)
                && p.extension().and_then(|e| e.to_str()) == Some(ext)
                && p.is_file()
                && p.metadata()?.len() > 0,
            "非法媒体输出"
        );
        row["file"] = json!(files.len());
        files.push(p);
        Ok(())
    };
    info.as_object_mut()
        .context("缺少输出")?
        .remove("directory");
    if matches!(k, "frames" | "tiles") {
        for row in info[if k == "frames" { "frames" } else { "grids" }]
            .as_array_mut()
            .context("未获得预期图像")?
        {
            take(row)?
        }
    } else {
        take(&mut info)?
    }
    ensure!(!files.is_empty() && files.len() <= 96, "请减少单次取帧数");
    Ok((info, files))
}

fn cache_id(s: &Source, key: &str) -> String {
    format!("{}:{key}", s.id)
}
fn checked(app: &App, s: &Source, data: &Value, key: &str, n: usize) -> Result<PathBuf> {
    ensure!(
        data["sourceSha256"] == s.sha256
            && data["digest"] == key
            && key.len() == 64
            && key.bytes().all(|c| c.is_ascii_hexdigit()),
        "缓存记录不匹配"
    );
    let ext = match data["files"][n]["mime"].as_str() {
        Some("image/jpeg") => "jpg",
        Some("video/mp4") => "mp4",
        Some("audio/wav") => "wav",
        _ => anyhow::bail!("媒体不存在"),
    };
    let root = app.media.source_dir(&s.id).canonicalize()?;
    let p = root
        .join("study-v1")
        .join(key)
        .join(format!("{n}.{ext}"))
        .canonicalize()?;
    ensure!(
        p.starts_with(&root) && data["files"][n]["sha256"] == storage::hash(&p)?,
        "媒体已变化，请重新生成"
    );
    Ok(p)
}
fn run(app: &App, id: &str, q: Study) -> Result<Value> {
    let s = app.db.transaction(|db| source(db, id))?;
    ensure!(s.sha256 == q.source_sha256, "原片已变化");
    let _guard = lock(app, &s)?;
    let path = original(app, &s)?;
    let info = probe(app, &s, &path)?;
    let duration = info["streams"]["duration"]
        .as_f64()
        .context("缺少原片时长")?;
    q.check(duration, s.fps)?;
    let key = digest(&(CACHE, hypit::ENGINE, &q))?;
    let index = cache_id(&s, &key);
    if let Some(mut data) = app
        .db
        .transaction(|db| optional::<Value>(db, CACHE, &index))?
        && let Some(files) = data["files"].as_array()
        && (0..files.len()).all(|i| checked(app, &s, &data, &key, i).is_ok())
    {
        data["reused"] = json!(true);
        return Ok(data);
    }
    scratch(app, &s, |dir| {
        let (result, files) = make(app, &s, &path, dir, &q)?;
        let stage = dir.join("done");
        fs::create_dir(&stage)?;
        let mut rows = vec![];
        for (i, p) in files.into_iter().enumerate() {
            let ext = p
                .extension()
                .and_then(|x| x.to_str())
                .context("输出格式有误")?;
            let mime = match ext {
                "mp4" => "video/mp4",
                "wav" => "audio/wav",
                _ => "image/jpeg",
            };
            rows.push(json!({"sha256":storage::hash(&p)?,"mime":mime,"bytes":p.metadata()?.len(),"number":i}));
            fs::rename(&p, stage.join(format!("{i}.{ext}")))?;
        }
        let parent = app.media.source_dir(&s.id).join("study-v1");
        fs::create_dir_all(&parent)?;
        ensure!(
            parent
                .canonicalize()?
                .starts_with(app.media.source_dir(&s.id).canonicalize()?),
            "缓存目录异常"
        );
        let folder = parent.join(&key);
        if !rows.is_empty() {
            if folder.exists() {
                fs::remove_dir_all(&folder)?
            }
            fs::rename(stage, folder)?;
        }
        let record = json!({"sourceId":id,"sourceSha256":s.sha256,"kind":q.kind,"digest":key,"engine":hypit::ENGINE,"transcriptRevision":q.transcript_revision,"result":result,"files":rows,"reused":false,"cleanFrames":q.kind=="frames"&&!q.label_time&&q.transcript_revision.is_none()});
        app.db.transaction(|db| {
            ensure!(source(db, id)?.sha256 == s.sha256, "原片已变化");
            store::put(db, CACHE, &index, &record)
        })?;
        Ok(record)
    })
}
pub(super) fn recent(db: &Connection, s: &Source) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT body FROM records WHERE kind=?1 AND id LIKE ?2 ORDER BY rowid DESC LIMIT 20",
    )?;
    let mut list = vec![];
    for raw in stmt.query_map(rusqlite::params![CACHE, format!("{}:%", s.id)], |r| {
        r.get::<_, String>(0)
    })? {
        let v: Value = serde_json::from_str(&raw?)?;
        if v["sourceSha256"] == s.sha256 {
            list.push(json!({"digest":v["digest"],"kind":v["kind"],"transcriptRevision":v["transcriptRevision"],"cropped":v["result"]["cropped"],"unknown":v["result"]["unknown"],"count":v["files"].as_array().map(Vec::len)}));
        }
    }
    Ok(list)
}
pub(super) async fn recall(
    State(app): State<Shared>,
    ApiPath((id, key)): ApiPath<(String, String)>,
) -> ApiResult<Json<Value>> {
    ensure_api(!crate::edge::coordinator(), "仅在本机执行")?;
    blocking(move || {
        let (s, mut record) = app.db.transaction(|db| {
            let s = source(db, &id)?;
            let v: Value = store::get(db, CACHE, &cache_id(&s, &key))?;
            ensure!(
                v["sourceSha256"] == s.sha256 && v["digest"] == key,
                "素材不匹配"
            );
            Ok((s, v))
        })?;
        for i in 0..record["files"].as_array().context("记录无效")?.len() {
            checked(&app, &s, &record, &key, i)?;
        }
        record["reused"] = json!(true);
        Ok(Json(record))
    })
    .await
}
pub(super) async fn execute(
    State(app): State<Shared>,
    ApiPath(key): ApiPath<String>,
    Json(q): Json<Study>,
) -> ApiResult<Json<Value>> {
    ensure_api(!crate::edge::coordinator(), "原片检查仅在本机执行")?;
    blocking(move || Ok(Json(run(&app, &key, q)?))).await
}
pub(super) async fn file(
    State(app): State<Shared>,
    ApiPath((id, key, n)): ApiPath<(String, String, usize)>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    ensure_api(!crate::edge::coordinator(), "原片检查仅在本机执行")?;
    let path = blocking(move || {
        let (s, data) = app.db.transaction(|db| {
            let s = source(db, &id)?;
            let v: Value = store::get(db, CACHE, &cache_id(&s, &key))?;
            Ok((s, v))
        })?;
        checked(&app, &s, &data, &key, n)
    })
    .await?;
    let jpeg = path.extension().is_some_and(|e| e == "jpg");
    stream_media(path, &headers, jpeg).await
}
