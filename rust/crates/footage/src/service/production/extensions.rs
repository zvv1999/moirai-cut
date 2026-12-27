//! Authored and derived assets stay local. No provider submission or credential path.
use super::*;
use assets::{Asset, Pin};
use axum::body::Bytes;
#[cfg(test)]
use std::path::Path;
const FONT: &str = "brand_font_v1";
const RECEIPT: &str = "generated_receipt_v1";
pub(super) fn router() -> Router<Shared> {
    Router::new()
        .route("/scripts", post(script))
        .route(
            "/fonts/{key}",
            get(font)
                .post(upload)
                .layer(DefaultBodyLimit::max(32 * 1024 * 1024)),
        )
        .route("/derivations", get(list).post(ingest))
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Word {
    markup: String,
    start_ticks: i64,
    end_ticks: i64,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Section {
    key: String,
    purpose: String,
    query: String,
    #[serde(default)]
    claim: String,
    words: Vec<Word>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Card {
    key: String,
    first: usize,
    last: usize,
    kind: String,
    text: String,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Script {
    #[serde(default)]
    id: String,
    base_revision: u64,
    name: String,
    fps: u64,
    sections: Vec<Section>,
    #[serde(default)]
    cards: Vec<Card>,
}
fn validate(s: &Script) -> Result<()> {
    ensure!(
        (1..=500).contains(&s.sections.len())
            && s.cards.len() <= 500
            && (1..=120).contains(&s.fps)
            && s.sections.iter().map(|v| v.words.len()).sum::<usize>() <= 5000,
        "脚本数量或帧率越界"
    );
    let mut end = 0;
    let mut keys = BTreeMap::new();
    for section in &s.sections {
        ensure!(
            valid(&section.key)
                && keys.insert(&section.key, section.words.len()).is_none()
                && !section.words.is_empty(),
            "段落编号重复或缺字"
        );
        for word in &section.words {
            ensure!(
                word.start_ticks >= end
                    && word.end_ticks > word.start_ticks
                    && word.end_ticks <= TICKS * 3600 * 8
                    && label(&word.markup)
                    && !word.markup.contains("</"),
                "字词时间无效、重叠或脚本格式错误"
            );
            end = word.end_ticks
        }
    }
    for c in &s.cards {
        ensure!(
            matches!(c.kind.as_str(), "text" | "price")
                && label(&c.text)
                && c.first <= c.last
                && keys.get(&c.key).is_some_and(|len| c.last < *len),
            "卡片锚点越界"
        );
    }
    Ok(())
}
async fn script(State(app): State<Shared>, Json(req): Json<Script>) -> ApiResult<Json<Asset>> {
    local()?;
    blocking(move || {
        validate(&req)?;
        let dir = app.config.data_dir.join("process").join(id());
        fs::create_dir_all(&dir)?;
        let input = json!({"op":"script","fps":req.fps,"sections":req.sections,"cards":req.cards});
        let result = understanding::inspect::module(&app, &dir, input.clone());
        let _ = fs::remove_dir_all(dir);
        let projection = result?;
        let mut slots = vec![];
        for (i, v) in req.sections.iter().enumerate() {
            let out = &projection["sections"][i];
            ensure!(out["key"] == v.key, "脚本投影段落不匹配");
            slots.push(assets::Slot {
                key: v.key.clone(),
                purpose: v.purpose.clone(),
                query: v.query.clone(),
                claim: v.claim.clone(),
                caption: out["caption"].as_str().context("缺少字幕")?.into(),
                start_ticks: out["startTicks"].as_i64().context("起点丢失")?,
                duration_ticks: out["durationTicks"].as_i64().context("终点丢失")?,
                locked: false,
            });
        }
        let c = assets::Content {
            slots,
            script: Some(json!({"input":input,"projection":projection,"engine":hypit::ENGINE})),
            ..Default::default()
        };
        app.db.transaction(|db| {
            Ok(Json(assets::projected(
                db,
                assets::Edit {
                    id: req.id,
                    base_revision: req.base_revision,
                    name: req.name,
                    kind: "template".into(),
                    content: c,
                },
            )?))
        })
    })
    .await
}
fn font_path(app: &App, key: &str) -> Result<PathBuf> {
    ensure!(
        key.len() == 64 && key.bytes().all(|v| v.is_ascii_hexdigit()),
        "字体摘要无效"
    );
    Ok(app.config.data_dir.join("brand-fonts").join(key))
}
fn font_family(bytes: &[u8]) -> Result<String> {
    ensure!(
        bytes.starts_with(b"OTTO") || bytes.starts_with(&[0, 1, 0, 0]),
        "仅支持独立 TTF/OTF 字体"
    );
    let f = ttf_parser::Face::parse(bytes, 0).map_err(|_| anyhow::anyhow!("字体文件无法解析"))?;
    let names = f.names();
    names
        .into_iter()
        .filter(|n| n.name_id == ttf_parser::name_id::FAMILY)
        .find_map(|n| n.to_string().filter(|s| label(s)))
        .context("缺少字体名称")
}
pub(super) fn check_font(db: &Connection, s: &assets::Style) -> Result<()> {
    let v: Value = store::get(db, FONT, &s.font_sha256)?;
    ensure!(
        v["family"] == s.font && label(&s.fallback),
        "字体文件与样式不符或缺少备用字体"
    );
    Ok(())
}
async fn upload(
    State(app): State<Shared>,
    ApiPath(k): ApiPath<String>,
    data: Bytes,
) -> ApiResult<Json<Value>> {
    local()?;
    blocking(move || {
        let path = font_path(&app, &k)?;
        ensure!(format!("{:x}", Sha256::digest(&data)) == k, "字体摘要错误");
        let family = font_family(&data)?;
        let info = json!({"family":family,"sha256":k,"bytes":data.len()});
        fs::create_dir_all(path.parent().context("缺少字体目录")?)?;
        let tmp = path.with_extension(id());
        fs::write(&tmp, data)?;
        if path.exists() && storage::hash(&path)? == k {
            fs::remove_file(tmp)?
        } else {
            fs::rename(tmp, path)?
        }
        app.db.transaction(|db| store::put(db, FONT, &k, &info))?;
        Ok(Json(info))
    })
    .await
}
async fn font(State(app): State<Shared>, ApiPath(k): ApiPath<String>) -> ApiResult<Response> {
    local()?;
    blocking(move || {
        let _: Value = app.db.transaction(|db| store::get(db, FONT, &k))?;
        let bytes = fs::read(font_path(&app, &k)?)?;
        ensure!(format!("{:x}", Sha256::digest(&bytes)) == k, "字体文件损坏");
        Ok((
            [
                (header::CONTENT_TYPE, "application/octet-stream"),
                (header::CACHE_CONTROL, "private, no-store"),
            ],
            bytes,
        )
            .into_response())
    })
    .await
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Receipt {
    job_ref: String,
    origin: String,
    producer: String,
    version: String,
    prompt_sha256: String,
    #[serde(default)]
    inputs: Vec<Pin>,
    #[serde(default)]
    sources: Vec<String>,
    output_id: String,
    output_sha256: String,
    rights_ref: String,
    #[serde(default)]
    cost_micros: Option<u64>,
    #[serde(default)]
    currency: String,
}
fn source(db: &Connection, k: &str) -> Result<Source> {
    let v: Source = store::get(db, "source", k)?;
    ensure!(
        v.status != "deleted" && v.status != "failed",
        "来源已经失效"
    );
    Ok(v)
}
fn verify_output(app: &App, v: &Source) -> Result<()> {
    crate::service::understanding::managed::original(app, v)?;
    Ok(())
}
fn save(db: &Connection, r: Receipt) -> Result<Value> {
    ensure!(
        valid(&r.job_ref)
            && valid(&r.producer)
            && label(&r.version)
            && valid(&r.rights_ref)
            && matches!(r.origin.as_str(), "render" | "generated")
            && r.prompt_sha256.len() == 64
            && r.prompt_sha256.bytes().all(|v| v.is_ascii_hexdigit())
            && (1..=500).contains(&(r.inputs.len() + r.sources.len()))
            && r.cost_micros.is_none_or(
                |_| r.currency.len() == 3 && r.currency.bytes().all(|b| b.is_ascii_uppercase())
            ),
        "缺少版本、来源、授权、配方摘要或币种"
    );
    let output = source(db, &r.output_id)?;
    ensure!(output.sha256 == r.output_sha256, "产物哈希不一致");
    let mut deps = vec![];
    for p in &r.inputs {
        let a = assets::get_version(db, p)?;
        deps.push(json!({"id":a.id,"revision":a.revision,"sha256":a.sha256,"kind":a.kind}));
    }
    let prior = store::list::<Value>(db, RECEIPT)?;
    let mut ancestors = BTreeSet::new();
    for k in &r.sources {
        let s = source(db, k)?;
        ancestors.insert(s.sha256.clone());
        deps.push(json!({"sourceId":k,"sha256":s.sha256}));
    }
    loop {
        let n = ancestors.len();
        for v in &prior {
            if v["receipt"]["outputSha256"]
                .as_str()
                .is_some_and(|h| ancestors.contains(h))
            {
                for dep in v["dependencies"].as_array().context("缺少上游依赖")? {
                    if dep["sourceId"].is_string() {
                        ancestors
                            .insert(dep["sha256"].as_str().context("上游缺少哈希")?.to_owned());
                    }
                }
            }
        }
        if ancestors.len() == n {
            break;
        }
    }
    ensure!(!ancestors.contains(&output.sha256), "不能循环引用输出素材");
    let key = digest(&(&r.producer, &r.job_ref))?;
    let fingerprint = digest(&(&r, &deps))?;
    if let Some(mut old) = optional::<Value>(db, RECEIPT, &key)? {
        ensure!(old["fingerprint"] == fingerprint, "revision_conflict");
        old["reused"] = json!(true);
        return Ok(old);
    }
    let v = json!({"key":key,"fingerprint":fingerprint,"receipt":r,"dependencies":deps,"at":now(),"reused":false,"outputStatusAtIngest":output.status});
    store::put(db, RECEIPT, &key, &v)?;
    Ok(v)
}
async fn ingest(State(app): State<Shared>, Json(r): Json<Receipt>) -> ApiResult<Json<Value>> {
    local()?;
    blocking(move || {
        let out = app.db.transaction(|db| source(db, &r.output_id))?;
        verify_output(&app, &out)?;
        app.db.transaction(|db| Ok(Json(save(db, r)?)))
    })
    .await
}
async fn list(State(app): State<Shared>) -> ApiResult<Json<Value>> {
    blocking(move || {
        app.db.transaction(|db| {
            let mut rows = store::list::<Value>(db, RECEIPT)?;
            for row in &mut rows {
                let mut changed = vec![];
                for d in row["dependencies"].as_array().context("依赖缺失")? {
                    if let Some(k) = d["sourceId"].as_str() {
                        if optional::<Source>(db, "source", k)?
                            .is_none_or(|s| s.status == "deleted" || s.sha256 != d["sha256"])
                        {
                            changed.push(k.to_owned())
                        }
                    } else if let Some(k) = d["id"].as_str()
                        && optional::<Asset>(db, "creative_head_v1", k)?
                            .is_none_or(|a| a.revision != d["revision"] || a.sha256 != d["sha256"])
                    {
                        changed.push(k.to_owned())
                    }
                }
                row["changedInputs"] = json!(changed);
                let output = optional::<Source>(
                    db,
                    "source",
                    row["receipt"]["outputId"]
                        .as_str()
                        .context("输出编号缺失")?,
                )?;
                row["outputStatus"] = json!(output.map(|s| s.status));
            }
            Ok(Json(json!({"items":rows})))
        })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scripts_reject_misaligned_ranges_and_overlapping_times() {
        let mut v = json!({"baseRevision":0,"name":"品牌","fps":30,"sections":[{"key":"a","query":"","purpose":"展示","words":[{"markup":"<A|诶>","startTicks":0,"endTicks":120000}]}],"cards":[{"key":"a","first":0,"last":0,"text":"首句","kind":"text"}]});
        let check = |v: &Value| validate(&serde_json::from_value(v.clone()).unwrap());
        assert!(check(&v).is_ok());
        v["cards"][0]["last"] = json!(1);
        assert!(check(&v).is_err());
        v["cards"] = json!([]);
        v["sections"][0]["words"][0]["startTicks"] = json!(120000);
        assert!(check(&v).is_err());
        assert!(font_family(b"OTTOinvalid").is_err());
    }
    #[test]
    fn dependencies_reject_cycles_and_changed_receipts() -> Result<()> {
        let db = Store::open(Path::new(":memory:"))?;
        db.transaction(|c|{
 for k in ["a","b","c"]{
 let s=json!({"id":k,"name":"clip","product":"未定","batch":"test","sha256":k,"path":"original","durationTicks":120000,"width":360,"height":640,"fps":30.0,"colorTransfer":"bt709","rotation":0,"status":"review","createdAt":1});
 store::put(c,"source",k,&s)?;
 }
 let run=|job:&str,a:&str,b:&str|save(c,serde_json::from_value(json!({"producer":"local","jobRef":job,"version":"1","origin":"generated","promptSha256":"0".repeat(64),"sources":[a],"outputId":b,"outputSha256":b,"rightsRef":"test"}))?);
 assert_eq!(run("one","a","b")?["reused"],false);
 assert_eq!(run("one","a","b")?["reused"],true);
 assert!(run("one","a","c").is_err());
 run("two","b","c")?;
 assert!(run("cycle","c","a").is_err());
 Ok(())
 })
    }
}
