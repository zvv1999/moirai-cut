use super::*;

const DOCUMENT: &str = "moirai.transcript@1";
const COMPONENT: &str = "hypit.transcript@1";

fn origin_name(origin: &str) -> &str {
    match origin {
        COMPONENT | DOCUMENT => DOCUMENT,
        "hypit-whisperx-local" | "whisper.cpp" => "local",
        _ => origin,
    }
}

pub(super) fn public_head(mut head: Value) -> Value {
    if let Some(s) = head["origin"].as_str() {
        head["origin"] = json!(origin_name(s));
    }
    head
}

#[derive(Serialize, Deserialize)]
pub(in crate::service::understanding) struct Word {
    pub(super) text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) start_seconds: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) end_seconds: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    score: Option<f64>,
}
#[derive(Serialize, Deserialize)]
pub(super) struct Passage {
    pub(super) words: Vec<Word>,
    #[serde(default)]
    text: String,
}
#[derive(Serialize, Deserialize)]
pub(super) struct Document {
    format: String,
    #[serde(default)]
    language: String,
    #[serde(default)]
    source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    audio_seconds: Option<f64>,
    pub(super) passages: Vec<Passage>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Entry {
    pub(super) source_sha256: String,
    revision: String,
    origin: String,
    pub(super) granularity: String,
    pub(super) document: Document,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Import {
    source_sha256: String,
    base_revision: Option<String>,
    document: Option<Document>,
    srt: Option<String>,
    #[serde(default)]
    transcribe: bool,
    language: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Version {
    revision: Option<String>,
}

fn time(s: &str) -> Result<f64> {
    let t = s.trim().replace('.', ",");
    let (hms, ms) = t.split_once(',').context("字幕缺少毫秒")?;
    let parts = hms
        .split(':')
        .map(str::parse::<u32>)
        .collect::<std::result::Result<Vec<_>, _>>()?;
    ensure!(
        parts.len() == 3
            && parts[0] < 1000
            && parts[1] < 60
            && parts[2] < 60
            && ms.len() == 3
            && ms.bytes().all(|b| b.is_ascii_digit()),
        "字幕时间无效"
    );
    Ok((parts[0] * 3600 + parts[1] * 60 + parts[2]) as f64 + ms.parse::<u32>()? as f64 / 1000.)
}
pub(super) fn from_srt(s: &str, lang: &str) -> Result<Document> {
    let mut passages = vec![];
    for block in s
        .trim_start_matches('\u{feff}')
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .split("\n\n")
        .filter(|s| !s.trim().is_empty())
    {
        let mut lines = block.trim().lines();
        let first = lines.next().context("字幕为空")?;
        let line = if first.trim().parse::<u32>().is_ok() {
            lines.next().context("缺少字幕时间")?
        } else {
            first
        };
        let (a, b) = line.split_once("-->").context("使用标准 SRT 时间行")?;
        let text = lines.collect::<Vec<_>>().join(" ");
        ensure!(!text.contains("-->"), "字幕条目之间请保留空行");
        passages.push(Passage {
            text: text.clone(),
            words: vec![Word {
                text,
                start_seconds: Some(time(a)?),
                end_seconds: Some(time(b)?),
                score: None,
            }],
        });
    }
    Ok(Document {
        format: DOCUMENT.into(),
        language: lang.into(),
        source: String::new(),
        audio_seconds: None,
        passages,
    })
}
impl Document {
    // Component-specific syntax is materialized only in the private scratch directory.
    pub(super) fn for_component(&self) -> Result<Vec<u8>> {
        let mut v = serde_json::to_value(self)?;
        v["format"] = json!(COMPONENT);
        Ok(serde_json::to_vec(&v)?)
    }
    pub(super) fn check(&mut self, sha: &str, duration: f64) -> Result<usize> {
        ensure!(
            matches!(self.format.as_str(), COMPONENT | DOCUMENT) && self.language.len() <= 32,
            "请提供 Moirai 词稿或 SRT 字幕"
        );
        self.format = DOCUMENT.into();
        if self.source.len() == 64 && self.source.bytes().all(|c| c.is_ascii_hexdigit()) {
            ensure!(
                self.source.eq_ignore_ascii_case(sha),
                "字幕绑定了不同的原片"
            )
        }
        self.source = sha.to_owned();
        if let Some(n) = self.audio_seconds {
            ensure!(
                n > 0. && (n - duration).abs() <= 0.25,
                "音轨时长与原片不符，请核实来源"
            )
        }
        let mut prev = 0.;
        let mut count = 0;
        for p in &mut self.passages {
            ensure!(!p.words.is_empty(), "字幕段不能为空");
            for w in &p.words {
                ensure!(
                    !w.text.trim().is_empty()
                        && w.text.len() <= 2000
                        && w.score.is_none_or(|n| (0.0..=1.0).contains(&n)),
                    "空白、过长文本或置信度无效"
                );
                for t in [w.start_seconds, w.end_seconds].into_iter().flatten() {
                    ensure!((0.0..=duration + 0.12).contains(&t), "字幕时间超出原片")
                }
                if let Some(a) = w.start_seconds {
                    ensure!(
                        a >= prev && w.end_seconds.is_none_or(|b| b > a),
                        "字幕乱序或结束时间无效"
                    );
                    prev = a;
                }
                count += 1;
            }
            p.text = p
                .words
                .iter()
                .map(|w| w.text.as_str())
                .collect::<Vec<_>>()
                .join(" ");
        }
        ensure!(
            (1..=20000).contains(&count),
            "没有识别到台词，或超过 20000 个词"
        );
        Ok(count)
    }
}
fn tool(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute() && p.is_file())
}
pub(super) fn engine() -> Option<&'static str> {
    if hypit::require_engine().is_err() {
        return None;
    }
    if std::env::var("MOIRAI_HYPIT_WHISPERX").as_deref() == Ok("1") {
        return Some("hypit-whisperx-local");
    }
    tool("MOIRAI_WHISPER_CLI")?;
    tool("MOIRAI_WHISPER_MODEL")?;
    Some("whisper.cpp")
}
fn recognize(
    app: &App,
    dir: &Path,
    s: &Source,
    path: &Path,
    lang: &str,
    provider: &str,
) -> Result<Document> {
    ensure!(
        seconds(s.duration_ticks) <= 600. && path.metadata()?.len() <= 1024 * 1024 * 1024,
        "本地转写每次支持 10 分钟、1 GB 以内原片，长片请导入字幕"
    );
    ensure!(
        probe(app, s, path)?["streams"]["hasAudio"] == true,
        "该素材没有音轨"
    );
    if provider == "hypit-whisperx-local" {
        let runtime = json!({"format":"hypit.runtime-local@1","dataRoot":".hypit/runtimeData","credentials":{},"endpoints":{"whisperx.local":{"use":"@hypit/provider-whisperx-local"}},"bindings":{"@hypit/whisperx@1#whisperx-alignment":"whisperx.local"}});
        fs::write(dir.join("runtime.json"), serde_json::to_vec(&runtime)?)?;
        let mut cmd = hypit::local_command(app, dir)?;
        cmd.arg("transcribe")
            .arg(path)
            .args(["--language", lang, "--runtime"])
            .arg(dir.join("runtime.json"))
            .args(["--to", "aligned.json"]);
        app.media.run_command(&mut cmd, 600)?;
        return Ok(serde_json::from_slice(&fs::read(
            dir.join("aligned.json"),
        )?)?);
    }
    let audio = module(app, dir, json!({"op":"pcm","original":path}))?;
    let mut cmd = std::process::Command::new(tool("MOIRAI_WHISPER_CLI").context("请配置转写工具")?);
    cmd.env_clear()
        .env("HOME", dir)
        .current_dir(dir)
        .arg("-m")
        .arg(tool("MOIRAI_WHISPER_MODEL").context("请配置本机模型")?)
        .args([
            "-ng",
            "-t",
            "4",
            "-l",
            lang,
            "-ml",
            "1",
            "-sow",
            "-ojf",
            "-of",
            "recognition",
            "-f",
            "voice.wav",
        ]);
    app.media.run_command(&mut cmd, 600)?;
    Ok(serde_json::from_value(module(
        app,
        dir,
        json!({"op":"recognition","sampleFrames":audio["sampleFrames"],"language":lang,"sha":s.sha256}),
    )?)?)
}
pub(super) fn entry(db: &Connection, sha: &str, revision: &str) -> Result<Entry> {
    let mut e: Entry = store::get(db, TEXT, revision)?;
    ensure!(
        e.source_sha256 == sha && e.revision == revision,
        "台词版本不属于当前原片"
    );
    ensure!(
        matches!(e.document.format.as_str(), COMPONENT | DOCUMENT),
        "台词记录格式不兼容"
    );
    e.document.format = DOCUMENT.into();
    e.origin = origin_name(&e.origin).to_owned();
    Ok(e)
}
pub(super) async fn read(
    State(app): State<Shared>,
    ApiPath(key): ApiPath<String>,
    Query(v): Query<Version>,
) -> ApiResult<Json<Value>> {
    blocking(move || {
        let res = app.db.transaction(|db| {
            let src = source(db, &key)?;
            let head = optional::<Value>(db, HEAD, &src.sha256)?.map(public_head);
            let rev = v
                .revision
                .as_deref()
                .or_else(|| head.as_ref()?.get("revision")?.as_str());
            let value = rev.map(|r| entry(db, &src.sha256, r)).transpose()?;
            Ok(json!({"entry":value,"head":head,"sourceSha256":src.sha256}))
        })?;
        Ok(Json(res))
    })
    .await
}
pub(super) fn can_save(head: Option<&Value>, base: Option<&str>, new: &str) -> Result<bool> {
    let old = head.and_then(|h| h["revision"].as_str());
    if old == Some(new) {
        return Ok(false);
    }
    ensure!(old == base, "revision_conflict");
    Ok(true)
}
pub(super) async fn write(
    State(app): State<Shared>,
    ApiPath(key): ApiPath<String>,
    Json(input): Json<Import>,
) -> ApiResult<Json<Value>> {
    ensure_api(!crate::edge::coordinator(), "转写仅在本机执行")?;
    blocking(move||{
 ensure!(input.document.is_some() as u8+input.srt.is_some() as u8+input.transcribe as u8==1,"转写、SRT 与词稿只能选一项");
 let src=app.db.transaction(|db|source(db,&key))?;
 ensure!(src.sha256==input.source_sha256,"原片已变化");
 let _guard=lock(&app,&src)?;
 let path=original(&app,&src)?;
 let head=app.db.transaction(|db|optional::<Value>(db,HEAD,&src.sha256))?;
 if input.transcribe&&head.is_some(){return Ok(Json(json!({"head":head.map(public_head),"reused":true})))}
 let lang=input.language.as_deref().unwrap_or("zh");
 ensure!((2..=3).contains(&lang.len())&&lang.bytes().all(|b|b.is_ascii_lowercase()),"使用语言代码，例如 zh");
 let (mut doc,origin,unit)=match(input.document,input.srt){
  (Some(d),None)=>{
     if d.format == DOCUMENT {
         ensure!(d.source.eq_ignore_ascii_case(&src.sha256),"逐词文档需要匹配当前原片的 SHA-256");
     }
     (d,DOCUMENT,"word")
  },
  (None,Some(s))=>(from_srt(&s,lang)?,"srt","cue"),
  _=>{
    let engine=engine().context("本机转写不可用，请导入 SRT 字幕或 Moirai 词稿")?;
    (scratch(&app,&src,|dir|recognize(&app,dir,&src,&path,lang,engine))?,engine,"word")
  }
 };
 let count=doc.check(&src.sha256,seconds(src.duration_ticks))?;
 if hypit::require_engine().is_ok(){
 scratch(&app,&src,|dir|{
 fs::write(dir.join("transcript.json"),doc.for_component()?)?;
 ensure!(module(&app,dir,json!({"op":"validate"}))?["count"]==count,"词稿未通过完整性校验"); Ok(())
 })?;
 }
 let origin=origin_name(origin);
 let rev=digest(&(&src.sha256,&doc,origin,unit))?;
 // Preserve the revision when a pre-upgrade imported transcript is submitted unchanged.
 if let Some(old)=head.as_ref().and_then(|v|v["revision"].as_str()) {
    let previous=app.db.transaction(|db|entry(db,&src.sha256,old))?;
    if previous.granularity==unit && previous.origin==origin &&
       serde_json::to_vec(&previous.document)?==serde_json::to_vec(&doc)? {
        return Ok(Json(json!({"head":head.map(public_head),"reused":true})));
    }
 }
 let next=json!({"revision":rev,"count":count,"origin":origin,"granularity":unit,"language":doc.language});
 let e=Entry{source_sha256:src.sha256.clone(),revision:rev.clone(),origin:origin.into(),granularity:unit.into(),document:doc};
 let reused=app.db.transaction(|db|{
 ensure!(source(db,&key)?.sha256==src.sha256,"原片已变化");
 let current=optional::<Value>(db,HEAD,&src.sha256)?;
 if !can_save(current.as_ref(),input.base_revision.as_deref(),&rev)?{return Ok(true)}
 store::put(db,TEXT,&rev,&e)?;
 store::put(db,HEAD,&src.sha256,&next)?;
 Ok(false)
 })?;
 Ok(Json(json!({"head":next,"reused":reused})))
 }).await
}
