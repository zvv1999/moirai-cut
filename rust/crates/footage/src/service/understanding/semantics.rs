//! Pixel evidence is shared by identical ranges. Library decisions remain on Shot.
use super::*;
use std::process::Command;
mod rank;
mod screening;
pub(in crate::service) use rank::score;
pub(super) use screening::verify;
const HEAD: &str = "meaning_head_v1";
const REV: &str = "meaning_revision_v1";
const REPORT: &str = "meaning_report_v1";
// Keep the old digest domain so saved evidence remains addressable across upgrades.
const KEY_DOMAIN: &str = "moirai-work-hypit-v1";
const METHOD: &str = "moirai-work-v1";
pub(super) fn router() -> Router<Shared> {
    Router::new()
        .route("/semantics", get(queue).post(commit))
        .route("/semantics/{shot}/{key}", get(frames))
        .route("/semantics/{shot}/{key}/screening", post(screening::save))
        .route("/semantic-reports/{key}", get(report))
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Reading {
    id: String,
    subject: String,
    action: String,
    scene: String,
    camera: String,
    text: String,
    frame: u8,
    evidence: String,
    intent: String,
    role: String,
    terms: Vec<String>,
    before: String,
    after: String,
    replace: String,
    avoid: Vec<String>,
    sku_cue: String,
    quality: u8,
    #[serde(default)]
    tags: Vec<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Row {
    shot_id: String,
    key: String,
    #[serde(default)]
    base_revision: u64,
    reading: Reading,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Submission {
    dictionary_id: String,
    analysis: String,
    timeline: String,
    rows: Vec<Row>,
}
fn hash(d: &impl Serialize) -> Result<String> {
    Ok(format!("{:x}", Sha256::digest(serde_json::to_vec(d)?)))
}
fn key(s: &Source, t: &Shot) -> Result<String> {
    hash(&(KEY_DOMAIN, &s.sha256, t.start_ticks, t.end_ticks))
}
fn times(t: &Shot) -> [i64; 4] {
    [10, 35, 65, 90].map(|p| t.start_ticks + (t.end_ticks - t.start_ticks) * p / 100)
}
fn get_pair(db: &Connection, shot: &str, token: &str) -> Result<(Source, Shot)> {
    let t: Shot = store::get(db, "shot", shot)?;
    let s: Source = store::get(db, "source", &t.source_id)?;
    ensure!(
        s.status != "deleted"
            && t.status != "deleted"
            && t.end_ticks > t.start_ticks
            && t.start_ticks >= 0
            && t.end_ticks <= s.duration_ticks
            && key(&s, &t)? == token,
        "revision_conflict"
    );
    Ok((s, t))
}
fn business(r: &Reading, settings: &TagSettings) -> Vec<String> {
    suggestions(
        &r.tags,
        &r.terms,
        &[&r.action, &r.subject, &r.scene, &r.camera],
        settings,
    )
}
pub(super) fn suggestions(
    tags: &[String],
    terms: &[String],
    facts: &[&str],
    settings: &TagSettings,
) -> Vec<String> {
    let known = |v: &str| settings.groups.iter().flatten().any(|t| t == v);
    let mut out = tags
        .iter()
        .filter(|s| known(s))
        .cloned()
        .collect::<BTreeSet<_>>();
    for tag in settings.groups.iter().flatten() {
        if terms.iter().any(|t| t == tag) || facts.iter().any(|t| t.contains(tag.as_str())) {
            out.insert(tag.clone());
        }
    }
    out.into_iter().collect()
}
fn role_name(v: &str) -> &str {
    match v {
        "开场" => "抓注意力",
        "过程" | "证明" | "展示" => "展示商品",
        "收尾" => "行动引导",
        _ => "衔接",
    }
}
pub(super) fn read(db: &Connection, s: &Source, t: &Shot, p: &Policy) -> Result<Value> {
    let Some(mut v) = optional::<Value>(db, HEAD, &key(s, t)?)? else {
        return archive::reuse(db, s, t, p);
    };
    let r: Reading = serde_json::from_value(v["reading"].clone())?;
    let candidates=p.products.iter().filter(|item| !item.alias.is_empty()&&!r.sku_cue.trim().is_empty()&&r.text.contains(item.alias.as_str())).map(|item|json!({"productId":item.id,"alias":item.alias,"revision":item.revision,"basis":"visible-text","cue":r.sku_cue})).collect::<Vec<_>>();
    v["candidates"] = json!(candidates);
    v["suggestedTags"] = json!(business(&r, &p.settings));
    v["businessUse"] = json!(role_name(&r.role));
    v["screening"] = screening::current(db, t, &v)?;
    v["dictionaryChanged"] = json!(v["dictionaryId"] != p.digest);
    Ok(v)
}
fn valid(s: &str) -> bool {
    !s.trim().is_empty() && s.len() <= 2048 && !s.contains('\0')
}
fn write(db: &Connection, input: Submission) -> Result<Value> {
    let p = policy(db)?;
    let dictionary_changed = p.digest != input.dictionary_id;
    ensure!(
        (1..=100).contains(&input.rows.len())
            && [&input.analysis, &input.timeline]
                .iter()
                .all(|s| !s.trim().is_empty() && s.len() <= 32000),
        "需要全局分析、组接意图及 1 至 100 条分镜"
    );
    let mut seen = BTreeSet::new();
    let mut created = 0;
    let mut links = vec![];
    for row in input.rows {
        let (s, t) = get_pair(db, &row.shot_id, &row.key)?;
        let r = &row.reading;
        ensure!(
            seen.insert(row.key.clone())
                && (1..=4).contains(&r.frame)
                && r.quality <= 100
                && [
                    &r.subject,
                    &r.action,
                    &r.scene,
                    &r.camera,
                    &r.evidence,
                    &r.intent,
                    &r.before,
                    &r.after,
                    &r.replace,
                    &r.id
                ]
                .iter()
                .all(|v| valid(v))
                && matches!(
                    r.role.as_str(),
                    "开场" | "展示" | "过程" | "证明" | "收尾" | "过渡"
                )
                && (1..=24).contains(&r.terms.len())
                && (1..=24).contains(&r.avoid.len())
                && r.tags.len() <= 32
                && r.text.len() <= 2048
                && r.sku_cue.len() <= 2048
                && r.terms.iter().chain(&r.avoid).all(|v| valid(v))
                && (dictionary_changed
                    || r.tags
                        .iter()
                        .all(|v| p.settings.groups.iter().flatten().any(|a| a == v))),
            "分镜 {} 的证据、用途、禁用项、标签或编号无效",
            r.id
        );
        let prev = optional::<Value>(db, HEAD, &row.key)?.unwrap_or(Value::Null);
        let mut rev = prev["revision"].as_u64().unwrap_or_default();
        let mut facts = serde_json::to_value(r)?;
        facts.as_object_mut().unwrap().remove("id");
        let digest = hash(&facts)?;
        // A dictionary edit can change tag suggestions without changing the source frames.
        // A stale client may read back an exact prior submission, never create new facts.
        if dictionary_changed {
            ensure!(
                prev["digest"] == digest && prev["dictionaryId"] == input.dictionary_id,
                "revision_conflict"
            );
        }
        if prev["digest"] != digest {
            ensure!(rev == row.base_revision, "revision_conflict");
            rev += 1;
            let v = json!({"key":row.key,"method":METHOD,"revision":rev,"at":now(),"digest":digest,
 "sourceSha256":s.sha256,"startTicks":t.start_ticks,"endTicks":t.end_ticks,"atTicks":times(&t)[usize::from(r.frame-1)],
 "dictionaryId":p.digest,"reading":r});
            store::put(db, REV, &format!("{}:{rev}", row.key), &v)?;
            store::put(db, HEAD, &row.key, &v)?;
            // Keep the existing field-by-field acceptance flow and do not overwrite another proposal.
            if matches!(t.status.as_str(), "draft" | "review" | "tag_review")
                && optional::<Suggestion>(db, "analysis_suggestion", &t.id)?.is_none()
            {
                let mut candidate = t.clone();
                let reading = read(db, &s, &t, &p)?;
                history::apply_reading(&mut candidate, &reading, &p)?;
                candidate.product_recognition_status = t.product_recognition_status.clone();
                store::put(
                    db,
                    "analysis_suggestion",
                    &t.id,
                    &Suggestion {
                        base_revision: t.revision,
                        shot: candidate,
                    },
                )?;
            }
            created += 1;
        }
        links.push(json!({"shotId":row.shot_id,"id":r.id,"revision":rev,"key":row.key}));
    }
    let report =
        json!({"method":METHOD,"analysis":input.analysis,"timeline":input.timeline,"links":links});
    let report_id = hash(&report)?;
    if dictionary_changed {
        ensure!(
            optional::<Value>(db, REPORT, &report_id)?.as_ref() == Some(&report),
            "revision_conflict"
        );
    } else {
        store::put(db, REPORT, &report_id, &report)?;
    }
    Ok(json!({"created":created,"reused":links.len()-created,"reportId":report_id,"links":links}))
}
async fn commit(
    State(app): State<Shared>,
    Json(input): Json<Submission>,
) -> ApiResult<Json<Value>> {
    blocking(move || Ok(Json(app.db.transaction(|db| write(db, input))?))).await
}
async fn report(State(app): State<Shared>, ApiPath(k): ApiPath<String>) -> ApiResult<Json<Value>> {
    blocking(move || {
        Ok(Json(app.db.transaction(|db| {
            let mut v: Value = store::get(db, REPORT, &k)?;
            for link in v["links"].as_array_mut().context("缺少证据链接")? {
                let key = link["key"].as_str().context("缺少证据键")?;
                let rev = link["revision"].as_u64().context("缺少证据版本")?;
                link["snapshot"] = store::get(db, REV, &format!("{key}:{rev}"))?;
            }
            Ok(v)
        })?))
    })
    .await
}
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Page {
    offset: usize,
    limit: Option<usize>,
    include_done: bool,
    source_id: String,
}
async fn queue(State(app): State<Shared>, Query(f): Query<Page>) -> ApiResult<Json<Value>> {
    blocking(move||Ok(Json(app.db.transaction(|db|{
 let p=policy(db)?;
 let mut keys=BTreeSet::new();
 let mut items=vec![];let mut done=0;
 let limit=f.limit.unwrap_or(12);
 ensure!((1..=100).contains(&limit),"每次 1 至 100 条");
 let mut shots=store::list::<Shot>(db,"shot")?;
 shots.sort_by(|a,b|a.id.cmp(&b.id));
 for t in shots{
 if t.status=="deleted"||(!f.source_id.is_empty()&&t.source_id!=f.source_id){continue}
 let s:Source=store::get(db,"source",&t.source_id)?;
 let k=key(&s,&t)?;
 if s.status=="deleted"||!keys.insert(k.clone()){continue}
 let old=read(db,&s,&t,&p)?;
 if !old.is_null(){done+=1;if !f.include_done{continue}}
 items.push(json!({"shotId":t.id,"key":k,"sourceId":s.id,"sha256":s.sha256,"startTicks":t.start_ticks,
 "endTicks":t.end_ticks,"atTicks":times(&t),"baseRevision":if old["method"]=="work-source"{0}else{old["revision"].as_u64().unwrap_or(0)},"semantic":old}));
 }
 let count=items.len();
 Ok(json!({"method":METHOD,"ticksPerSecond":TICKS,"dictionaryId":p.digest,"tagSettings":p.settings,
 "total":keys.len(),"done":done,"pending":keys.len()-done,"count":count,
 "items":items.into_iter().skip(f.offset).take(limit).collect::<Vec<_>>()}))
 })?))).await
}
fn response(bytes: Vec<u8>) -> Response {
    (
        [
            (header::CONTENT_TYPE, "image/jpeg"),
            (header::CACHE_CONTROL, "private, no-store"),
        ],
        bytes,
    )
        .into_response()
}
async fn frames(
    State(app): State<Shared>,
    ApiPath((shot, k)): ApiPath<(String, String)>,
) -> ApiResult<Response> {
    blocking(move||{
 let (s,t)=app.db.transaction(|db|get_pair(db,&shot,&k))?;
 let folder=app.media.source_dir(&s.id).join("semantic-frames");
 fs::create_dir_all(&folder)?;
 let file=folder.join(format!("{k}.jpg"));
 if let Some(bytes)=screening::cached(&app,&file,&k)? {return Ok(response(bytes));}
 let path=inspect::original(&app,&s)?;
 let bytes=inspect::scratch(&app,&s,|dir|{
 let out=dir.join("row.jpg");
 let mut cmd=Command::new(&app.media.ffmpeg);
 cmd.args(["-v","error"]);
 for v in times(&t){cmd.args(["-ss",&format!("{:.6}",seconds(v)),"-i"]).arg(&path);}
 cmd.args(["-filter_complex","[0:v]scale=300:-2[a];[1:v]scale=300:-2[b];[2:v]scale=300:-2[c];[3:v]scale=300:-2[d];[a][b][c][d]hstack=inputs=4","-frames:v","1","-q:v","3"]).arg(&out);
 app.media.run_command(&mut cmd,90)?;
 ensure!(fs::metadata(&out)?.len()<=4194304,"分镜图过大");
 let bytes=fs::read(&out)?;
 let digest=format!("{:x}", Sha256::digest(&bytes));
 app.db.transaction(|db| {
     get_pair(db,&shot,&k)?;
     fs::rename(&out,&file)?;
     store::put(db,screening::IMAGE,&k,&digest)
 })?;
 Ok(bytes)
 })?;
 Ok(response(bytes))
 }).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn immutable_range_idempotent_and_stale_answers_do_not_overwrite_business_metadata()
    -> Result<()> {
        let db = Store::open(Path::new(":memory:"))?;
        let (rev, dict) = db.transaction(super::super::tests::init)?;
        super::super::tests::submit(&db, super::super::tests::data(&rev, &dict))?;
        let src: Source = db.list("source")?.remove(0);
        let mut t: Shot = db.list("shot")?.remove(0);
        let before = serde_json::to_value(&t)?;
        let token = key(&src, &t)?;
        let mut data = json!({"dictionaryId":dict,"analysis":"整体","timeline":"开场","rows":[{"shotId":t.id,"key":token,
 "reading":{"id":"01","subject":"盒盖","action":"打开","scene":"室内","camera":"特写","frame":3,"text":"",
 "evidence":"第三帧盖子打开","intent":"呈现仪式感","role":"展示","terms":["开箱礼赠"],"before":"拿盒","after":"特写","replace":"同类","avoid":["功效"],"skuCue":"仅见盒盖","quality":91}}]});
        let save = |v: &Value| db.transaction(|c| write(c, serde_json::from_value(v.clone())?));
        assert_eq!(save(&data)?["created"], 1);
        assert_eq!(save(&data)?["reused"], 1);
        data["rows"][0]["reading"]["intent"] = json!("开箱");
        assert!(save(&data).is_err());
        data["rows"][0]["baseRevision"] = json!(1);
        let second = save(&data)?;
        assert_eq!(second["created"], 1);
        db.transaction(|c| {
            let mut product: Product = store::get(c, "product", "p")?;
            product.revision += 1;
            product.alias = "茶礼".into();
            store::put(c, "product", "p", &product)?;
            assert_ne!(dict, policy(c)?.digest);
            Ok(())
        })?;
        let replay = save(&data)?;
        assert_eq!(replay["reportId"], second["reportId"]);
        assert_eq!(replay["reused"], 1);
        let mut stale = data.clone();
        stale["analysis"] = json!("更换分析");
        assert!(save(&stale).is_err());
        stale = data.clone();
        stale["rows"][0]["baseRevision"] = json!(2);
        stale["rows"][0]["reading"]["action"] = json!("新动作");
        assert!(save(&stale).is_err());
        stale = data.clone();
        stale["dictionaryId"] = json!("unknown");
        assert!(save(&stale).is_err());
        assert_eq!(db.list::<Value>(REPORT)?.len(), 2);
        assert_eq!(db.list::<Value>(REV)?.len(), 2);
        db.transaction(|c|{
 let after:Shot=store::get(c,"shot",&t.id)?;
 assert_eq!(before,serde_json::to_value(&after)?);
 let proposal=crate::label_review::public_suggestion(c,&after)?;
 assert_eq!(proposal["baseRevision"],after.revision);
 assert_eq!(proposal["details"]["action"],"打开");
 assert_eq!(proposal["stale"],false);
 let mut edited=after.clone();
 edited.revision+=1;
 edited.details.action="人工确认过的动作".to_string();
 assert!(crate::label_review::accept(c,&mut edited,&["details".into()]).is_err());
 assert_eq!(edited.details.action,"人工确认过的动作");
 assert_eq!(catalog::lookup(c,&serde_json::from_value(json!({"meaning":"开箱礼赠"}))?)?["total"],1);
 t.start_ticks+=1;
 assert!(read(c,&src,&t,&policy(c)?)?.is_null());
 store::put(c,"shot",&t.id,&t)?;
 Ok(())})?;
        assert!(save(&data).is_err());
        Ok(())
    }
}
