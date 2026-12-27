//! Persistent, target-scoped execution. Only local steps run in this service.
//! Remote events are external receipts, never an instruction to submit a job.
mod provider;
use super::*;
use assets::{Asset, Pin};
use axum::body::Bytes;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::collections::HashMap;

const GRAPH: &str = "production_graph_v1";
const EVENT: &str = "production_graph_event_v1";
const CACHE: &str = "production_result_v1";
const MEDIA: &str = "production_media_v1";
const RECEIPT: &str = "production_candidate_v1";
const REMOTE: &str = "production_remote_v1";
const RUN: &str = "production_run_v1";

pub(super) fn router() -> Router<Shared> {
    Router::new()
        .route("/jobs", get(index).post(update))
        .route("/jobs/{id}", get(read))
        .route(
            "/job-media/{sha}",
            get(preview)
                .post(upload)
                .layer(DefaultBodyLimit::max(16 * 1024 * 1024)),
        )
}

// Hash-based exclusion also covers re-imports under another source id.
pub(super) fn derived_video_hashes(db: &Connection) -> Result<BTreeSet<String>> {
    let mut out = BTreeSet::new();
    for kind in [RECEIPT, "generated_receipt_v1"] {
        for row in store::list::<Value>(db, kind)? {
            let r = &row["receipt"];
            if matches!(r["origin"].as_str(), Some("generated" | "render")) {
                let sha = if kind == RECEIPT {
                    if row["media"]["kind"] != "video" {
                        continue;
                    }
                    r["sha256"].as_str()
                } else {
                    r["outputSha256"].as_str()
                };
                out.insert(sha.context("派生媒体缺少来源摘要")?.to_owned());
            }
        }
    }
    Ok(out)
}
pub(super) fn requires_capture(purpose: &str, claim: &str) -> bool {
    !claim.trim().is_empty() || matches!(purpose.trim(), "证明" | "实拍证明" | "proof")
}
fn hash(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}
fn blob_path(app: &App, sha: &str) -> Result<PathBuf> {
    ensure!(hash(sha), "素材摘要无效");
    Ok(app.config.data_dir.join("candidate-media").join(sha))
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Evidence {
    audio_sha256: String,
    words: Vec<Word>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Word {
    text: String,
    start_ticks: i64,
    end_ticks: i64,
}

fn parse_evidence(bytes: &[u8]) -> Result<Evidence> {
    ensure!(bytes.len() <= 1024 * 1024, "字词证据过大");
    let e: Evidence =
        serde_json::from_slice(bytes).context("请上传 PNG、JPEG、WebP 或带录音摘要的字词 JSON")?;
    ensure!(
        hash(&e.audio_sha256) && (1..=5000).contains(&e.words.len()),
        "字词证据缺少录音摘要或字词"
    );
    let mut end = 0;
    for w in &e.words {
        ensure!(
            label(&w.text)
                && w.start_ticks >= end
                && w.end_ticks > w.start_ticks
                && w.end_ticks <= TICKS * 3600,
            "字词时间无效或重叠"
        );
        end = w.end_ticks;
    }
    Ok(e)
}
fn probe(app: &App, file: &Path, data: &[u8]) -> Result<Value> {
    let (fmt, mime) = if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        ("png_pipe", "image/png")
    } else if data.starts_with(&[255, 216, 255]) {
        ("jpeg_pipe", "image/jpeg")
    } else if data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP") {
        ("webp_pipe", "image/webp")
    } else {
        let e = parse_evidence(data)?;
        return Ok(
            json!({"mediaType":"application/json","kind":"words","audioSha256":e.audio_sha256,
        "durationTicks":e.words.last().unwrap().end_ticks,"count":e.words.len()}),
        );
    };
    let args = [
        "-v",
        "error",
        "-protocol_whitelist",
        "file",
        "-f",
        fmt,
        "-show_streams",
        "-of",
        "json",
        file.to_str().context("路径异常")?,
    ]
    .map(str::to_owned);
    let info: Value = serde_json::from_str(&app.media.run(&app.media.ffprobe, &args, 15)?)?;
    let stream = &info["streams"][0];
    let w = stream["width"].as_u64().unwrap_or_default();
    let h = stream["height"].as_u64().unwrap_or_default();
    ensure!(
        w > 0 && h > 0 && w.saturating_mul(h) <= 67_108_864,
        "图像像素无效或过大"
    );
    let alpha = stream["pix_fmt"].as_str().is_some_and(|v| {
        ["rgba", "bgra", "yuva", "gbrap", "ya8", "ya16"]
            .iter()
            .any(|p| v.starts_with(p))
    });
    Ok(json!({"mediaType":mime,"kind":"image","alpha":alpha,"width":w,"height":h}))
}
async fn upload(
    State(app): State<Shared>,
    ApiPath(sha): ApiPath<String>,
    data: Bytes,
) -> ApiResult<Json<Value>> {
    local()?;
    blocking(move || {
        let dest = blob_path(&app, &sha)?;
        ensure!(
            format!("{:x}", Sha256::digest(&data)) == sha,
            "素材摘要不符"
        );
        fs::create_dir_all(dest.parent().unwrap())?;
        let tmp = dest.with_extension(format!("{}.tmp", id()));
        let result = (|| -> Result<_> {
            fs::write(&tmp, &data)?;
            let mut m = probe(&app, &tmp, &data)?;
            if !dest.exists() {
                fs::rename(&tmp, &dest)?;
            }
            ensure!(storage::hash(&dest)? == sha, "已有素材损坏");
            m["sha256"] = json!(sha);
            m["size"] = json!(data.len());
            m["preview"] = json!(format!("job-media/{sha}"));
            app.db.put(MEDIA, &sha, &m)?;
            Ok(Json(m))
        })();
        let _ = fs::remove_file(tmp);
        result
    })
    .await
}

async fn preview(State(app): State<Shared>, ApiPath(sha): ApiPath<String>) -> ApiResult<Response> {
    local()?;
    blocking(move || {
        let bytes = fs::read(blob_path(&app, &sha)?)?;
        ensure!(format!("{:x}", Sha256::digest(&bytes)) == sha, "候选已损坏");
        let m: Value = app.db.get(MEDIA, &sha)?;
        Ok(Response::builder()
            .header(
                header::CONTENT_TYPE,
                m["mediaType"].as_str().context("缺少类型")?,
            )
            .header("x-content-type-options", "nosniff")
            .body(Body::from(bytes))?)
    })
    .await
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Plan {
    project_id: String,
    production_id: String,
    scope: String,
    product_id: String,
    product_revision: u64,
    targets: Vec<String>,
    nodes: Vec<Node>,
}
#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Node {
    id: String,
    kind: String,
    depends: Vec<String>,
    duration_ticks: i64,
    start_ticks: i64,
    slot: String,
    text: String,
    asset: Option<Pin>,
    sha256: String,
    generator: Option<Generator>,
    components: Vec<Module>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Module {
    name: String,
    version: String,
    manifest: String,
    #[serde(default)]
    dependencies: Vec<String>,
    #[serde(default)]
    executor: String,
    #[serde(default)]
    executor_sha256: String,
    #[serde(default)]
    fields: Vec<String>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Quote {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    evidence: String,
    micros: u64,
    currency: String,
    expires_at: u64,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Generator {
    module: String,
    model: String,
    operation: String,
    provider: String,
    request: Value,
    #[serde(default)]
    kit: String,
    #[serde(default)]
    kit_sha256: String,
    #[serde(default)]
    invariants: Vec<String>,
    #[serde(default)]
    quote: Option<Quote>,
    #[serde(default)]
    grant: Option<Pin>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Candidate {
    producer: String,
    version: String,
    job_ref: String,
    variant: String,
    rights_ref: String,
    origin: String,
    sha256: String,
    #[serde(default)]
    source_id: String,
    #[serde(default)]
    cost_micros: Option<u64>,
    #[serde(default)]
    currency: String,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct External {
    job_ref: String,
    state: String,
    #[serde(default)]
    detail: String,
    #[serde(default)]
    cost_micros: Option<u64>,
    #[serde(default)]
    currency: String,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
struct Command {
    id: String,
    action: String,
    base_revision: u64,
    plan: Option<Plan>,
    capacity: usize,
    node: String,
    production_revision: u64,
    release_id: String,
    receipt: Option<Candidate>,
    deliveries: Vec<Candidate>,
    choice: String,
    external: Option<External>,
    incompatible: Option<BTreeMap<String, String>>,
}
#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct Graph {
    id: String,
    revision: u64,
    status: String,
    plan: Plan,
    selected: BTreeMap<String, String>,
    candidates: BTreeMap<String, Vec<String>>,
    incompatible: BTreeMap<String, String>,
    last: Value,
    filled: BTreeMap<String, Value>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    stopped: BTreeMap<String, String>,
}
fn currency(s: &str) -> bool {
    s.len() == 3 && s.bytes().all(|b| b.is_ascii_uppercase())
}
fn is_media(kind: &str) -> bool {
    matches!(kind, "audio" | "image" | "alpha" | "video" | "words")
}
fn validate(plan: &Plan) -> Result<Vec<usize>> {
    ensure!(
        valid(&plan.project_id)
            && valid(&plan.scope)
            && (plan.production_id.is_empty() || valid(&plan.production_id))
            && (plan.product_id.is_empty() || valid(&plan.product_id))
            && (1..=256).contains(&plan.nodes.len())
            && plan.targets.len() <= 256,
        "项目、用途或目标无效"
    );
    let mut nodes = HashMap::new();
    for (i, n) in plan.nodes.iter().enumerate() {
        ensure!(
            valid(&n.id)
                && nodes.insert(n.id.clone(), i).is_none()
                && n.depends.len() <= 128
                && n.depends.iter().collect::<BTreeSet<_>>().len() == n.depends.len()
                && (is_media(&n.kind)
                    || matches!(
                        n.kind.as_str(),
                        "font" | "asset" | "label" | "captions" | "manifest"
                    ))
                && (0..=TICKS * 3600).contains(&n.duration_ticks)
                && (0..=TICKS * 3600 * 8).contains(&n.start_ticks)
                && n.components.len() <= 90,
            "节点重复、参数越界或输出类型无效"
        );
        ensure!(
            n.slot.is_empty()
                || (n.kind == "video" && valid(&n.slot) && valid(&plan.production_id)),
            "补镜节点需要原制作任务和视频槽位"
        );
        ensure!(
            n.components.iter().all(|m| m.name.starts_with("@hypit/")
                && valid(&m.name[7..])
                && label(&m.version)
                && hash(&m.manifest)
                && (m.executor.is_empty() || hash(&m.executor_sha256))
                && m.dependencies
                    .iter()
                    .all(|d| n.components.iter().any(|x| &x.name == d))),
            "组件依赖不完整"
        );
        if let Some(genr) = &n.generator {
            ensure!(
                matches!(n.kind.as_str(), "image" | "video" | "alpha" | "audio")
                    && valid(&genr.provider)
                    && label(&genr.model)
                    && label(&genr.operation)
                    && n.components.iter().any(|m| m.name == genr.module)
                    && genr.request["ports"].is_object()
                    && (genr.kit.is_empty() || hash(&genr.kit_sha256))
                    && genr.invariants.iter().all(|v| label(v))
                    && genr
                        .quote
                        .as_ref()
                        .is_none_or(|q| currency(&q.currency)
                            && (q.evidence.is_empty() || valid(&q.evidence))),
                "生成参数、组件、套件或报价不完整"
            );
        }
    }
    fn visit(
        i: usize,
        p: &Plan,
        map: &HashMap<String, usize>,
        status: &mut [u8],
        order: &mut Vec<usize>,
    ) -> Result<()> {
        ensure!(status[i] != 1, "任务依赖存在环");
        if status[i] == 2 {
            return Ok(());
        }
        status[i] = 1;
        for d in &p.nodes[i].depends {
            visit(
                *map.get(d).context("依赖节点不存在")?,
                p,
                map,
                status,
                order,
            )?;
        }
        status[i] = 2;
        order.push(i);
        Ok(())
    }
    let mut order = vec![];
    let mut status = vec![0; plan.nodes.len()];
    // Validate even the branches outside the current target.
    for i in 0..plan.nodes.len() {
        visit(i, plan, &nodes, &mut status, &mut order)?;
    }
    if !plan.targets.is_empty() {
        status.fill(0);
        order.clear();
        for key in &plan.targets {
            visit(
                *nodes.get(key).context("找不到目标")?,
                plan,
                &nodes,
                &mut status,
                &mut order,
            )?;
        }
    }
    Ok(order)
}

fn verify_file(path: &Path, expected: &str) -> Result<u64> {
    let meta = fs::symlink_metadata(path).context("未找到候选文件，请重新导入")?;
    ensure!(
        meta.is_file() && storage::hash(path)? == expected,
        "候选摘要不符或文件不可用"
    );
    Ok(meta.len())
}
fn media(db: &Connection, app: &App, node: &Node, r: &Candidate) -> Result<Value> {
    let sha = &r.sha256;
    ensure!(hash(sha) && is_media(&node.kind), "需要有效媒体摘要");
    let mut m = match node.kind.as_str() {
        "audio" => {
            let ticks =
                optional::<i64>(db, "layer_wav_v1", sha)?.context("缺少 PCM WAV 口播或声音素材")?;
            let size = verify_file(
                &app.config
                    .data_dir
                    .join("layer-media")
                    .join(format!("{sha}.wav")),
                sha,
            )?;
            json!({"kind":"audio","sha256":sha,"durationTicks":ticks,"size":size,
              "mediaType":"audio/wav","preview":format!("layer-media/{sha}")})
        }
        "video" => {
            ensure!(valid(&r.source_id), "需要已导入的视频编号");
            let source: Source = store::get(db, "source", &r.source_id)?;
            ensure!(
                source.id == r.source_id
                    && source.sha256 == *sha
                    && !matches!(source.status.as_str(), "deleted" | "failed"),
                "视频来源已失效或摘要不符"
            );
            let file = crate::service::understanding::managed::original(app, &source)?;
            let size = verify_file(&file, sha)?;
            let mime = if file
                .extension()
                .is_some_and(|x| x.eq_ignore_ascii_case("mov"))
            {
                "video/quicktime"
            } else {
                "video/mp4"
            };
            json!({"kind":"video","sourceId":source.id,"sha256":sha,"durationTicks":source.duration_ticks,"size":size,
              "mediaType":mime,"preview":format!("media/source/{}/original",r.source_id)})
        }
        _ => {
            let m: Value = optional(db, MEDIA, sha)?.context("图片或字词证据尚未入库")?;
            verify_file(&blob_path(app, sha)?, sha)?;
            ensure!(
                m["kind"] == node.kind || (node.kind == "alpha" && m["alpha"] == true),
                "媒体类型不符或缺少透明通道"
            );
            m
        }
    };
    ensure!(
        m["durationTicks"]
            .as_i64()
            .is_none_or(|t| t >= node.duration_ticks),
        "候选实际时长不足"
    );
    m["kind"] = json!(node.kind);
    Ok(m)
}

fn grant(db: &Connection, p: &Plan, n: &Node) -> Result<Option<assets::Grant>> {
    let Some(g) = &n.generator else {
        return Ok(None);
    };
    let pin = g.grant.as_ref().context("缺少授权版本")?;
    let a = assets::get_version(db, pin)?;
    let head: Asset = store::get(db, "creative_head_v1", &a.id)?;
    let auth = a.content.grant.context("缺少授权")?;
    ensure!(
        head.revision == pin.revision && auth.expires_at > now() && auth.scope == p.scope,
        "授权过期、被修改或用途不符"
    );
    let voice = n.kind == "audio" && g.operation != "soundEffect";
    ensure!(
        a.kind == if voice { "voice" } else { "rights" },
        "授权类型不符"
    );
    if voice {
        let ports = &g.request["ports"];
        for binding in ["voiceId", "voiceReference"] {
            for v in ports[binding].as_array().into_iter().flatten() {
                let linked = v
                    .as_str()
                    .or_else(|| v["artifact"]["resource"].as_str())
                    .context("音色引用无效")?;
                ensure!(
                    linked == auth.asset_ref
                        || linked.strip_prefix("res_") == Some(&auth.asset_ref),
                    "音色与授权对象不匹配"
                );
            }
        }
    }
    Ok(Some(auth))
}
fn context_for(db: &Connection, p: &Plan, n: &Node, filled: Option<&Value>) -> Result<Value> {
    let mut info = json!({"scope":p.scope,"ticksPerSecond":TICKS});
    if !p.product_id.is_empty() && (n.generator.is_some() || is_media(&n.kind)) {
        let product: Product = optional(db, "product", &p.product_id)?.context("SKU 未登记")?;
        ensure!(p.product_revision == product.revision, "SKU 版本已变更");
        let images = product
            .images
            .iter()
            .map(|im| {
                let bytes=STANDARD.decode(im.data_url.strip_prefix("data:image/jpeg;base64,").context("SKU 参考图无效")?)?;
                Ok(json!({"id":im.id,"sha256":format!("{:x}",Sha256::digest(&bytes)),"size":bytes.len(),"kind":"image","mediaType":"image/jpeg"}))
            })
            .collect::<Result<Vec<_>>>()?;
        info["product"] = json!({"id":product.id,"revision":product.revision,"alias":product.alias,"appearance":product.appearance,"images":images});
    }
    if !n.slot.is_empty() {
        let run: Value = store::get(db, RUN, &p.production_id)?;
        ensure!(
            run["projectId"] == p.project_id
                && run["input"]["productId"] == p.product_id
                && (run["input"]["scope"] == p.scope || run["input"]["scope"] == "")
                && run["status"] != "cancelled",
            "引用工程、SKU 或用途不匹配"
        );
        let slot = run["gaps"]
            .as_array()
            .and_then(|v| v.iter().find(|g| g["key"] == n.slot))
            .or_else(|| filled.map(|f| &f["gap"]))
            .context("只能补当前制作任务中缺失的镜头")?;
        ensure!(
            slot["durationTicks"] == n.duration_ticks
                && !requires_capture(
                    slot["purpose"].as_str().unwrap_or_default(),
                    slot["claim"].as_str().unwrap_or_default()
                ),
            "补镜时长不符或需实拍证据"
        );
        info["gap"] = slot.clone();
        info["rule"] = run["input"]["rule"].clone();
    }
    Ok(info)
}
fn fingerprint(p: &Plan, n: &Node, info: &Value, deps: &[Value]) -> Result<String> {
    // Quotes can expire or be renewed without invalidating a paid result.
    let mut copy = n.clone();
    if let Some(g) = &mut copy.generator {
        g.quote = None;
    }
    let inputs = deps
        .iter()
        .map(|d| (&d["digest"], &d["kind"]))
        .collect::<Vec<_>>();
    digest(&("jobs/v1", &p.scope, &copy, info, &inputs, TICKS))
}
fn input_ids(deps: &[Value]) -> BTreeSet<String> {
    deps.iter()
        .flat_map(|d| {
            let mut ids = d["ancestors"].as_array().cloned().unwrap_or_default();
            ids.push(d["sha256"].clone());
            ids.into_iter().filter_map(|v| v.as_str().map(String::from))
        })
        .collect()
}
fn candidate(
    db: &Connection,
    app: &App,
    graph: &mut Graph,
    n: &Node,
    r: &Candidate,
    key: &str,
    inputs: &[Value],
) -> Result<String> {
    ensure!(
        valid(&r.job_ref)
            && valid(&r.producer)
            && valid(&r.variant)
            && valid(&r.rights_ref)
            && label(&r.version)
            && (r.cost_micros.is_none() || currency(&r.currency))
            && matches!(r.origin.as_str(), "local" | "render" | "generated")
            && (r.origin != "generated" || n.generator.is_some()),
        "缺少调用编号、版本、候选编号、授权或实际费用币种"
    );
    if let Some(g) = &n.generator {
        let rights = grant(db, &graph.plan, n)?.context("缺少授权")?;
        ensure!(
            rights.authorization_ref == r.rights_ref
                && r.origin == "generated"
                && g.provider != "unassigned"
                && r.producer == g.provider,
            "生成来源与授权不匹配"
        );
        if let Some(prev) = optional::<External>(db, REMOTE, key)? {
            ensure!(
                prev.job_ref == r.job_ref && prev.state == "completed",
                "外部任务编号不符或未完成"
            );
            ensure!(
                prev.cost_micros.is_none()
                    || (prev.cost_micros == r.cost_micros && prev.currency == r.currency),
                "费用回执不一致"
            );
        }
    }
    let ancestors = input_ids(inputs);
    ensure!(!ancestors.contains(&r.sha256), "候选不能引用自己的输出");
    let m = media(db, app, n, r)?;
    let cid = digest(&(&r.producer, &r.job_ref, &r.variant))?;
    if let Some(prior) = optional::<Value>(db, RECEIPT, &cid)? {
        ensure!(
            prior["fingerprint"] == key && prior["receipt"] == json!(r) && prior["media"] == m,
            "回执已存在且内容不同"
        );
    } else {
        let row = json!({"id":cid,"fingerprint":key,"receipt":r,"media":m,"at":now(),"node":n.id,
            "projectId":graph.plan.project_id,"slot":n.slot,"sku":graph.plan.product_id,"description":n,
            "ancestors":ancestors,"dependencies":inputs.iter().map(|d|&d["digest"]).collect::<Vec<_>>(),
            "eligibleAsCaptureEvidence":false});
        store::put(db, RECEIPT, &cid, &row)?;
    }
    let choices = graph.candidates.entry(n.id.clone()).or_default();
    if !choices.contains(&cid) {
        ensure!(choices.len() < 128, "候选数量已满");
        choices.push(cid.clone())
    }
    Ok(cid)
}
fn record_external(db: &Connection, p: &Plan, n: &Node, key: &str, event: &External) -> Result<()> {
    ensure!(
        valid(&event.job_ref)
            && event.detail.len() <= 500
            && (event.cost_micros.is_none() || currency(&event.currency)),
        "外部编号、回执或币种无效"
    );
    let g = n
        .generator
        .as_ref()
        .context("只有外部步骤可以登记服务事件")?;
    let prev = optional::<External>(db, REMOTE, key)?;
    if let Some(e) = &prev {
        if digest(e)? == digest(event)? {
            return Ok(());
        }
        ensure!(e.job_ref == event.job_ref, "相同请求不能登记第二个收费任务");
        ensure!(
            matches!(
                e.state.as_str(),
                "submitted" | "running" | "cancelRequested"
            ) && matches!(
                event.state.as_str(),
                "running" | "failed" | "completed" | "cancelRequested" | "cancelled"
            ),
            "外部任务状态不能倒退"
        );
    } else {
        grant(db, p, n)?;
        ensure!(
            event.state == "submitted"
                && g.provider != "unassigned"
                && g.quote.as_ref().is_some_and(|q| q.expires_at > now()),
            "需要已授权的提交回执和未过期报价"
        );
        let job_key = digest(&(&g.provider, &event.job_ref))?;
        if let Some(old) = optional::<String>(db, "production_job_ref_v1", &job_key)? {
            ensure!(old == key, "外部编号对应不同请求");
        }
        store::put(db, "production_job_ref_v1", &job_key, &key)?;
    }
    store::put(db, REMOTE, key, event)
}

fn stamp(ticks: i64) -> String {
    let ms = ticks * 1000 / TICKS;
    format!(
        "{:02}:{:02}:{:02},{:03}",
        ms / 3_600_000,
        ms / 60_000 % 60,
        ms / 1_000 % 60,
        ms % 1_000
    )
}
fn captions(app: &App, n: &Node, deps: &[Value]) -> Result<(Value, Vec<Value>)> {
    let sound = deps
        .iter()
        .find(|d| d["kind"] == "audio")
        .context("缺少口播")?;
    let words = deps
        .iter()
        .find(|d| d["kind"] == "words")
        .context("缺少逐词证据")?;
    ensure!(
        deps.len() == 2 && words["audioSha256"] == sound["sha256"],
        "逐词证据与所选口播不匹配，需要重新对齐"
    );
    let sha = words["sha256"].as_str().context("录音证据摘要缺失")?;
    let e = parse_evidence(&fs::read(blob_path(app, sha)?)?)?;
    let len = sound["durationTicks"].as_i64().context("口播缺时长")?;
    ensure!(
        e.words.last().unwrap().end_ticks <= len,
        "字词时间超出实际录音"
    );
    let mut track = json!({"kind":"narration","mediaSha256":sound["sha256"],"startTicks":n.start_ticks,"durationTicks":len});
    if sound["voiceAssetRef"].is_string() {
        track["voiceAssetRef"] = sound["voiceAssetRef"].clone();
        track["jobRef"] = sound["jobRef"].clone();
    }
    let mut layers = vec![track];
    let mut srt = String::new();
    for (i, w) in e.words.iter().enumerate() {
        let a = n.start_ticks + w.start_ticks;
        let b = n.start_ticks + w.end_ticks;
        ensure!(b - a >= TICKS / 1000, "字词时间短于字幕时间基准");
        srt.push_str(&format!(
            "{}\n{} --> {}\n{}\n\n",
            i + 1,
            stamp(a),
            stamp(b),
            w.text.replace(['\r', '\n'], " ")
        ));
        layers.push(json!({"kind":"caption","text":w.text,"startTicks":a,"durationTicks":b-a}));
    }
    Ok((
        json!({"srt":srt,"durationTicks":len,"audioSha256":sound["sha256"]}),
        layers,
    ))
}
fn local_step(
    db: &Connection,
    app: &App,
    n: &Node,
    deps: &[Value],
    execute: bool,
) -> Result<Value> {
    let mut out = json!({});
    let mut layers = vec![];
    match n.kind.as_str() {
        "font" => {
            ensure!(hash(&n.sha256), "缺少品牌字体摘要");
            out = optional(db, "brand_font_v1", &n.sha256)?.context("缺少品牌字体文件")?;
            verify_file(
                &app.config.data_dir.join("brand-fonts").join(&n.sha256),
                &n.sha256,
            )?;
        }
        "asset" => {
            let a = assets::get_version(db, n.asset.as_ref().context("缺少素材版本")?)?;
            if let Some(style) = &a.content.style
                && !style.font_sha256.is_empty()
            {
                extensions::check_font(db, style)?;
            }
            out = json!({"asset":{"id":a.id,"revision":a.revision},"sha256":a.sha256,"assetKind":a.kind});
        }
        "label" => {
            ensure!(label(&n.text) && n.duration_ticks > 0, "缺少文案或时长");
            layers.push(json!({"kind":"caption","text":n.text,"startTicks":n.start_ticks,"durationTicks":n.duration_ticks}));
            out["text"] = json!(n.text);
        }
        "captions" => {
            (out, layers) = captions(app, n, deps)?;
        }
        "manifest" => {
            ensure!(!deps.is_empty(), "目标没有输入");
            out = json!({"ticksPerSecond":TICKS,"components":n.components,"inputs":deps.iter().map(|d|
              json!({"node":d["node"],"kind":d["kind"],"digest":d["digest"],"asset":d["asset"],"preview":d["preview"]})).collect::<Vec<_>>()});
        }
        _ => anyhow::bail!("未知执行器"),
    }
    if !layers.is_empty() {
        let items: Vec<layers::Layer> = serde_json::from_value(json!(layers))?;
        layers::validate(db, &items)?;
        if execute {
            let asset = assets::update(
                db,
                assets::Edit {
                    id: String::new(),
                    base_revision: 0,
                    name: format!("制作任务 {}", n.id),
                    kind: "tracks".to_owned(),
                    content: assets::Content {
                        layers: items,
                        ..Default::default()
                    },
                },
            )?;
            out["asset"] = json!({"id":asset.id,"revision":asset.revision});
        }
    }
    Ok(out)
}

fn verify_references(
    db: &Connection,
    app: &App,
    n: &Node,
    deps: &[Value],
    info: &Value,
) -> Result<()> {
    if let Some(g) = &n.generator {
        let ports = g.request["ports"].as_object().context("模型参数无效")?;
        for (port, values) in ports {
            for value in values.as_array().context("模型端口需要数组")? {
                if !value.is_object() {
                    continue;
                }
                let blob = &value["artifact"];
                let sha = blob["resource"]
                    .as_str()
                    .and_then(|s| s.strip_prefix("res_"))
                    .context("生成引用必须来自已登记的本地输入")?;
                // A pinned clone sample can be reused directly from the audio library.
                // grant() also requires this exact SHA as the licensed voice.
                if port == "voiceReference" && n.kind == "audio" && hash(sha) {
                    ensure!(
                        value["role"] == "audio"
                            && blob["mediaType"] == "audio/wav"
                            && optional::<i64>(db, "layer_wav_v1", sha)?.is_some()
                            && blob["size"]
                                == verify_file(
                                    &app.config
                                        .data_dir
                                        .join("layer-media")
                                        .join(format!("{sha}.wav")),
                                    sha
                                )?,
                        "配音样本无效或尚未入库"
                    );
                    continue;
                }
                ensure!(
                    hash(sha)
                        && deps
                            .iter()
                            .chain(info["product"]["images"].as_array().into_iter().flatten())
                            .any(|d| d["sha256"] == sha
                                && d["size"] == blob["size"]
                                && d["mediaType"] == blob["mediaType"]
                                && (value["role"] == d["kind"]
                                    || (value["role"] == "image" && d["kind"] == "alpha"))),
                    "媒体端口未关联相同摘要、大小和类型的上游候选"
                );
            }
        }
    }
    Ok(())
}

fn media_output(db: &Connection, app: &App, g: &Graph, n: &Node, key: &str) -> Result<Value> {
    let cid = g.selected.get(&n.id).context("尚未验收并选择候选")?;
    let row: Value = store::get(db, RECEIPT, cid)?;
    ensure!(row["fingerprint"] == key, "输入已变更，请重新选择候选");
    let receipt: Candidate = serde_json::from_value(row["receipt"].clone())?;
    let mut m = media(db, app, n, &receipt)?;
    if let Some(grant) = grant(db, &g.plan, n)? {
        ensure!(
            grant.authorization_ref == receipt.rights_ref,
            "授权记录不匹配"
        );
        if n.kind == "audio"
            && n.generator
                .as_ref()
                .is_some_and(|v| v.operation != "soundEffect")
        {
            m["voiceAssetRef"] = json!(grant.asset_ref);
            m["jobRef"] = json!(receipt.job_ref);
        }
    }
    m["candidate"] = json!(cid);
    m["ancestors"] = row["ancestors"].clone();
    m["eligibleAsCaptureEvidence"] = json!(false);
    Ok(m)
}

fn result_for(
    db: &Connection,
    app: &App,
    g: &Graph,
    n: &Node,
    key: &str,
    deps: &[Value],
    execute: bool,
) -> Result<(&'static str, Option<Value>)> {
    let mut output = if is_media(&n.kind) {
        media_output(db, app, g, n, key)?
    } else {
        local_step(db, app, n, deps, false)?
    };
    let result_key = digest(&(key, &output["candidate"]))?;
    if let Some(cached) = optional::<Value>(db, CACHE, &result_key)? {
        if cached["asset"].is_object() {
            let pin: Pin = serde_json::from_value(cached["asset"].clone())?;
            assets::get_version(db, &pin)?;
        }
        return Ok(("reused", Some(cached)));
    }
    if !execute {
        return Ok(("ready", None));
    }
    if !is_media(&n.kind) {
        output = local_step(db, app, n, deps, true)?;
        output["ancestors"] = json!(input_ids(deps));
    }
    output["kind"] = json!(n.kind);
    output["node"] = json!(n.id);
    output["digest"] = json!(digest(&(&result_key, &output))?);
    store::put(db, CACHE, &result_key, &output)?;
    Ok(("completed", Some(output)))
}
fn step_reason(n: &Node) -> &'static str {
    match n.kind.as_str() {
        "audio" => "缺口播或已授权声音",
        "words" => "缺少实际录音对应的字词证据",
        "image" => "缺少图片",
        "alpha" => "缺少带透明通道的图片",
        "video" => "缺少已导入的视频",
        _ => "缺少已验收的候选",
    }
}
fn assess(db: &Connection, app: &App, g: &mut Graph, cmd: &Command) -> Result<Value> {
    let order = validate(&g.plan)?;
    let mut capacity = if cmd.action == "run" {
        if cmd.capacity == 0 { 64 } else { cmd.capacity }
    } else {
        0
    };
    ensure!(capacity <= 64, "每次最多执行 64 步");
    let mut done = BTreeMap::<String, Value>::new();
    let mut steps = vec![];
    let mut handled = false;
    let mut totals = BTreeMap::<String, u64>::new();
    let mut unquoted = 0;
    let mut outcome = Value::Null;
    for i in order {
        let n = g.plan.nodes[i].clone();
        let deps = n
            .depends
            .iter()
            .filter_map(|id| done.get(id).cloned())
            .collect::<Vec<_>>();
        let mut step = json!({"id":n.id,"kind":n.kind,"depends":n.depends,"status":"waiting",
           "reason":"","fingerprint":"","requiresService":false,"eligibleAsCaptureEvidence":false});
        if deps.len() != n.depends.len() {
            let missing = n
                .depends
                .iter()
                .filter(|k| !done.contains_key(*k))
                .cloned()
                .collect::<Vec<_>>();
            step["reason"] = json!(format!("等待 {}", missing.join(", ")));
            steps.push(step);
            continue;
        }
        let info = match context_for(db, &g.plan, &n, g.filled.get(&n.id)).and_then(|c| {
            verify_references(db, app, &n, &deps, &c)?;
            Ok(c)
        }) {
            Ok(c) => c,
            Err(e) => {
                step["status"] = json!("blocked");
                step["reason"] = json!(e.to_string());
                steps.push(step);
                continue;
            }
        };
        let key = fingerprint(&g.plan, &n, &info, &deps)?;
        step["fingerprint"] = json!(key);
        step["context"] = info.clone();
        provider::restore(db, g, &n, &key)?;
        if cmd.node == n.id
            && matches!(
                cmd.action.as_str(),
                "attach"
                    | "select"
                    | "report"
                    | "refill"
                    | "reserve"
                    | "collect"
                    | "reconcile"
                    | "stopNode"
                    | "allowNode"
            )
        {
            ensure!(
                cmd.action == "reconcile" || !g.filled.contains_key(&n.id),
                "该槽位已验收并回选到原工程"
            );
            handled = true;
            match cmd.action.as_str() {
                "stopNode" | "allowNode" => {
                    ensure!(
                        key == cmd.choice
                            && n.generator.is_some()
                            && optional::<External>(db, REMOTE, &key)?.is_none(),
                        "只能操作尚未提交的节点"
                    );
                    if cmd.action == "stopNode" {
                        g.stopped.insert(n.id.clone(), key.clone());
                    } else {
                        ensure!(
                            g.stopped.remove(&n.id) == Some(key.clone()),
                            "该节点没有暂停提交"
                        );
                    }
                    outcome = json!({"localOnly":true,"stopped":cmd.action=="stopNode"});
                }
                "reserve" => {
                    ensure!(g.stopped.get(&n.id) != Some(&key), "节点已取消提交");
                    outcome = provider::reserve(db, g, &n, &key, cmd)?
                }
                "reconcile" => outcome = provider::reconcile(db, &n, &key, cmd)?,
                "collect" => {
                    let event = cmd.external.as_ref().context("缺少完成回执")?;
                    ensure!(
                        key == cmd.choice
                            && event.state == "completed"
                            && event.job_ref == format!("op_{key}")
                            && (1..=32).contains(&cmd.deliveries.len()),
                        "任务已变化或候选无效"
                    );
                    record_external(db, &g.plan, &n, &key, event)?;
                    let mut ids = vec![];
                    for receipt in &cmd.deliveries {
                        ids.push(candidate(db, app, g, &n, receipt, &key, &deps)?);
                    }
                    provider::index_outputs(db, &key, &ids)?;
                    outcome =
                        json!({"candidateIds":ids,"state":"completed","jobRef":event.job_ref});
                }
                "attach" => {
                    let r = cmd.receipt.as_ref().context("缺少候选回执")?;
                    let cid = candidate(db, app, g, &n, r, &key, &deps)?;
                    outcome = json!({"candidateId":cid});
                }
                "select" => {
                    let row: Value = store::get(db, RECEIPT, &cmd.choice)?;
                    ensure!(row["fingerprint"] == key, "该候选属于另一版本或依赖已变更");
                    let set = g.candidates.entry(n.id.clone()).or_default();
                    if !set.contains(&cmd.choice) {
                        ensure!(set.len() < 128, "候选数量已满");
                        set.push(cmd.choice.clone())
                    }
                    g.selected.insert(n.id.clone(), cmd.choice.clone());
                    media_output(db, app, g, &n, &key)?;
                }
                "report" => {
                    let e = cmd.external.as_ref().context("缺少回执")?;
                    record_external(db, &g.plan, &n, &key, e)?;
                    outcome = json!({"state":e.state,"source":"external-receipt","submittedByMoirai":false});
                }
                "refill" => {
                    ensure!(
                        !n.slot.is_empty() && valid(&cmd.release_id),
                        "缺少补镜槽位或审核发布号"
                    );
                    let selected = media_output(db, app, g, &n, &key)?;
                    let source = selected["sourceId"]
                        .as_str()
                        .context("候选缺少已入库来源")?;
                    let cid = selected["candidate"].as_str().context("需要选中候选")?;
                    outcome = runs::refill(
                        db,
                        &g.plan.production_id,
                        cmd.production_revision,
                        &n.slot,
                        &cmd.release_id,
                        source,
                        cid,
                    )?;
                    g.filled.insert(n.id.clone(),json!({"gap":info["gap"],"releaseId":cmd.release_id,"candidate":cid,"revision":outcome["revision"]}));
                }
                _ => unreachable!(),
            }
        }
        provider::describe(db, &g.plan, &n, &key, &mut step)?;
        if g.stopped.get(&n.id) == Some(&key) && !g.selected.contains_key(&n.id) {
            step["status"] = json!("stopped");
            step["reason"] = json!("本机节点已取消提交，恢复后仍需要单独授权");
            steps.push(step);
            continue;
        }
        if let Some(reason) = g.incompatible.get(&n.id) {
            step["status"] = json!("blocked");
            step["reason"] = json!(reason);
            steps.push(step);
            continue;
        }
        if is_media(&n.kind) && !g.selected.contains_key(&n.id) {
            if let Some(generator) = &n.generator {
                let remote = optional::<External>(db, REMOTE, &key)?;
                let mut reasons = vec![];
                if let Err(e) = grant(db, &g.plan, &n) {
                    reasons.push(e.to_string())
                }
                let charged = remote.is_some();
                let mut has_candidates = false;
                for cid in g.candidates.get(&n.id).into_iter().flatten() {
                    if store::get::<Value>(db, RECEIPT, cid)?["fingerprint"] == key {
                        has_candidates = true;
                        break;
                    }
                }
                if !charged && !has_candidates {
                    if let Some(quote) = generator.quote.as_ref().filter(|q| q.expires_at > now()) {
                        let total = totals.entry(quote.currency.clone()).or_default();
                        *total = total.checked_add(quote.micros).context("报价过大")?;
                    } else {
                        unquoted += 1;
                        reasons.push("没有有效报价".into());
                    }
                }
                reasons.push(
                    if has_candidates {
                        "已有候选待验收"
                    } else if charged {
                        "已登记外部编号，仅恢复状态，不重复提交"
                    } else {
                        "请用 moirai_provider 检查服务、授权和报价"
                    }
                    .into(),
                );
                step["status"] = json!(if remote.as_ref().is_some_and(|r| r.state == "failed") {
                    "failed"
                } else {
                    "blocked"
                });
                step["requiresService"] = json!(!has_candidates);
                step["reason"] = json!(reasons.join("。"));
            } else {
                step["status"] = json!("blocked");
                step["reason"] = json!(if g.candidates.contains_key(&n.id) {
                    "已有候选待验收"
                } else {
                    step_reason(&n)
                });
            }
            steps.push(step);
            continue;
        }
        let execute = capacity > 0;
        if execute {
            db.execute_batch("SAVEPOINT production_node")?
        }
        match result_for(db, app, g, &n, &key, &deps, execute) {
            Ok((state, value)) => {
                if execute {
                    db.execute_batch("RELEASE production_node")?
                }
                if state == "completed" {
                    capacity -= 1
                }
                step["status"] = json!(state);
                if let Some(output) = value {
                    done.insert(n.id.clone(), output.clone());
                    step["output"] = output;
                } else {
                    step["reason"] = json!("等待计算");
                }
            }
            Err(e) => {
                if execute {
                    db.execute_batch("ROLLBACK TO production_node; RELEASE production_node")?
                }
                step["status"] = json!(if execute { "failed" } else { "blocked" });
                step["reason"] = json!(e.to_string());
            }
        }
        steps.push(step);
    }
    ensure!(
        handled
            || !matches!(
                cmd.action.as_str(),
                "attach"
                    | "select"
                    | "report"
                    | "refill"
                    | "reserve"
                    | "collect"
                    | "reconcile"
                    | "stopNode"
                    | "allowNode"
            ),
        "节点不在目标内，或前置输入未完成"
    );
    g.status = if done.len() == steps.len() {
        "completed"
    } else if steps.iter().any(|s| s["status"] == "failed") {
        "failed"
    } else if steps.iter().any(|s| s["status"] == "ready") {
        if cmd.action == "run" {
            "running"
        } else {
            "planned"
        }
    } else {
        "blocked"
    }
    .into();
    g.last = json!({"total":steps.len(),"completed":done.len(),"steps":steps,"estimatedMicros":totals,"unquoted":unquoted,
        "submitted":false,"outcome":outcome});
    Ok(outcome)
}
fn details(db: &Connection, g: &Graph) -> Result<Value> {
    let mut report = serde_json::to_value(g)?;
    for (node, ids) in &g.candidates {
        let rows = ids
            .iter()
            .map(|id| store::get::<Value>(db, RECEIPT, id))
            .collect::<Result<Vec<_>>>()?;
        report["candidates"][node] = json!(rows);
    }
    let events = (g.revision.saturating_sub(199).max(1)..=g.revision)
        .map(|rev| store::get::<Value>(db, EVENT, &format!("{}:{rev}", g.id)))
        .collect::<Result<Vec<_>>>()?;
    report["events"] = json!(events);
    Ok(report)
}
pub(super) fn control(db: &Connection, app: &App, v: Value) -> Result<Value> {
    apply(db, app, serde_json::from_value(v)?)
}
fn apply(db: &Connection, app: &App, mut cmd: Command) -> Result<Value> {
    ensure!(valid(&cmd.id), "无效任务编号");
    let mut g = optional::<Graph>(db, GRAPH, &cmd.id)?.unwrap_or_else(|| Graph {
        id: cmd.id.clone(),
        ..Default::default()
    });
    let dry = cmd.action == "preflight";
    ensure!(dry || cmd.base_revision == g.revision, "revision_conflict");
    if let Some(plan) = cmd.plan.take() {
        ensure!(dry || cmd.action == "save", "只有保存或预检能替换计划");
        ensure!(
            g.revision == 0 || g.plan.project_id == plan.project_id,
            "任务不能转绑到另一个工程"
        );
        ensure!(
            g.filled.is_empty() || digest(&plan)? == digest(&g.plan)?,
            "已回选的工程请从原工程另建任务"
        );
        validate(&plan)?;
        g.plan = plan;
    }
    ensure!(!g.plan.nodes.is_empty(), "未找到任务计划");
    if !g.plan.production_id.is_empty() {
        let run: Value = store::get(db, RUN, &g.plan.production_id)?;
        ensure!(
            run["projectId"] == g.plan.project_id,
            "制作任务与工程编号不匹配"
        );
    }
    if let Some(issues) = cmd.incompatible.take() {
        ensure!(
            issues.iter().all(|(k, v)| valid(k) && label(v)),
            "组件检查结果无效"
        );
        g.incompatible = issues;
    }
    let prior = g.status.clone();
    if cmd.action == "report"
        && cmd
            .external
            .as_ref()
            .is_some_and(|e| e.state == "submitted")
    {
        ensure!(
            !matches!(prior.as_str(), "paused" | "cancelled")
                && !g.incompatible.contains_key(&cmd.node),
            "任务已暂停、取消或缺少组件，不能登记新的提交"
        );
    }
    match cmd.action.as_str() {
        "pause" => {
            ensure!(
                !matches!(prior.as_str(), "cancelled" | "completed" | "paused"),
                "当前状态不可暂停"
            );
            g.status = "paused".into();
        }
        "cancel" => {
            ensure!(
                !matches!(prior.as_str(), "completed" | "cancelled"),
                "当前状态不可取消"
            );
            g.status = "cancelled".into();
        }
        "resume" | "run" | "save" | "preflight" | "report" | "attach" | "select" | "refill"
        | "reserve" | "collect" | "reconcile" | "stopNode" | "allowNode" => {
            ensure!(
                cmd.action != "resume" || matches!(prior.as_str(), "paused" | "failed" | "blocked"),
                "不可恢复该任务"
            );
            ensure!(
                !matches!(prior.as_str(), "cancelled" | "paused")
                    || matches!(
                        cmd.action.as_str(),
                        "resume" | "preflight" | "report" | "reconcile"
                    ),
                "任务已暂停或取消"
            );
            assess(db, app, &mut g, &cmd)?;
            if matches!(cmd.action.as_str(), "report" | "reconcile")
                && matches!(prior.as_str(), "paused" | "cancelled")
            {
                g.status = prior
            }
        }
        _ => anyhow::bail!("未知任务操作"),
    }
    if !dry {
        g.revision += 1;
        let entry = json!({"at":now(),"revision":g.revision,"action":cmd.action,"status":g.status,"node":cmd.node,
            "choice":cmd.choice,"external":cmd.external,"receipt":g.last["outcome"]["candidateId"],
            "planSha256":digest(&g.plan)?,"complete":g.last["completed"]});
        store::put(db, EVENT, &format!("{}:{}", g.id, g.revision), &entry)?;
        store::put(db, GRAPH, &g.id, &g)?;
    }
    details(db, &g)
}
async fn update(State(app): State<Shared>, Json(cmd): Json<Command>) -> ApiResult<Json<Value>> {
    local()?;
    blocking(move || app.db.transaction(|db| Ok(Json(apply(db, &app, cmd)?)))).await
}
async fn read(State(app): State<Shared>, ApiPath(key): ApiPath<String>) -> ApiResult<Json<Value>> {
    local()?;
    blocking(move || {
        app.db
            .transaction(|db| Ok(Json(details(db, &store::get(db, GRAPH, &key)?)?)))
    })
    .await
}
async fn index(State(app): State<Shared>) -> ApiResult<Json<Value>> {
    local()?;
    blocking(move||{
        let jobs=app.db.list::<Graph>(GRAPH)?.iter().map(|g|json!({"id":g.id,"revision":g.revision,"status":g.status,
            "projectId":g.plan.project_id,"productionId":g.plan.production_id,"completed":g.last["completed"],"total":g.last["total"]})).collect::<Vec<_>>();
        Ok(Json(json!({"jobs":jobs})))
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;
    fn app(tmp: &Path) -> Result<App> {
        Ok(App {
            db: Store::open(&tmp.join("qa.sqlite3"))?,
            home: tmp.into(),
            token: String::new(),
            storage_gate: std::sync::Mutex::new(()),
            config: Config {
                data_dir: tmp.into(),
                nas_root: PathBuf::new(),
                require_smb: false,
                ffmpeg: String::new(),
                ffprobe: String::new(),
                port: 0,
            },
            media: Media {
                root: tmp.into(),
                ffmpeg: String::new(),
                ffprobe: String::new(),
            },
        })
    }
    fn call(app: &App, v: Value) -> Result<Value> {
        app.db
            .transaction(|db| apply(db, app, serde_json::from_value(v)?))
    }
    #[test]
    fn dry_run_restart_and_price_edit_only_recompute_dependents() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let mut p = json!({"projectId":"A","scope":"local","targets":["delivery"],"nodes":[
            {"id":"price","kind":"label","text":"A","durationTicks":TICKS},
            {"id":"legal","kind":"label","text":"B","durationTicks":2*TICKS},
            {"id":"delivery","kind":"manifest","depends":["price","legal"]},
            {"id":"unused","kind":"audio"}
        ]});
        {
            let a = app(tmp.path())?;
            let report = call(&a, json!({"id":"qa","action":"preflight","plan":p}))?;
            assert_eq!(report["last"]["total"], 3);
            assert!(a.db.list::<Graph>(GRAPH)?.is_empty());
            assert!(a.db.list::<Asset>("creative_head_v1")?.is_empty());
            call(&a, json!({"id":"qa","action":"save","plan":p}))?;
            let one = call(
                &a,
                json!({"id":"qa","action":"run","capacity":1,"baseRevision":1}),
            )?;
            assert_eq!(one["last"]["completed"], 1);
            call(&a, json!({"id":"qa","action":"pause","baseRevision":2}))?;
        }
        let a = app(tmp.path())?;
        assert_eq!(a.db.get::<Graph>(GRAPH, "qa")?.status, "paused");
        assert!(call(&a, json!({"id":"qa","action":"run","baseRevision":3})).is_err());
        call(&a, json!({"id":"qa","action":"resume","baseRevision":3}))?;
        let complete = call(&a, json!({"id":"qa","action":"run","baseRevision":4}))?;
        assert_eq!(complete["status"], "completed");
        assert_eq!(complete["last"]["steps"][0]["status"], "reused");
        assert!(call(&a, json!({"id":"qa","action":"cancel","baseRevision":4})).is_err());
        p["nodes"][0]["text"] = json!("C");
        call(
            &a,
            json!({"id":"qa","action":"save","baseRevision":5,"plan":p}),
        )?;
        let r = call(&a, json!({"id":"qa","action":"run","baseRevision":6}))?;
        let statuses: Vec<_> = r["last"]["steps"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["status"].as_str().unwrap())
            .collect();
        assert_eq!(statuses, ["completed", "reused", "completed"]);
        assert_eq!(a.db.list::<Asset>("creative_head_v1")?.len(), 3);
        p["nodes"][1]["depends"] = json!(["delivery"]);
        assert!(
            call(
                &a,
                json!({"id":"qa","action":"save","plan":p,"baseRevision":7})
            )
            .is_err()
        );
        Ok(())
    }
    #[test]
    fn media_review_is_explicit_immutable_and_checks_bytes() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let a = app(tmp.path())?;
        let data = serde_json::to_vec(
            &json!({"audioSha256":"c".repeat(64),"words":[{"text":"字","startTicks":0,"endTicks":TICKS}]}),
        )?;
        let sha = format!("{:x}", Sha256::digest(&data));
        let path = blob_path(&a, &sha)?;
        fs::create_dir_all(path.parent().unwrap())?;
        fs::write(&path, &data)?;
        let mut meta = probe(&a, &path, &data)?;
        meta["sha256"] = json!(sha);
        a.db.put(MEDIA, &sha, &meta)?;
        call(
            &a,
            json!({"id":"qa","action":"save","plan":{"scope":"local","projectId":"A","nodes":[{"kind":"words","id":"w"}]}}),
        )?;
        let receipt = json!({"producer":"qa","version":"1","jobRef":"job","variant":"c","origin":"local","sha256":sha,"rightsRef":"internal"});
        let first = call(
            &a,
            json!({"id":"qa","action":"attach","node":"w","receipt":receipt,"baseRevision":1}),
        )?;
        assert_eq!(first["status"], "blocked");
        let cid = &first["last"]["outcome"]["candidateId"];
        call(
            &a,
            json!({"id":"qa","action":"attach","node":"w","receipt":receipt,"baseRevision":2}),
        )?;
        assert_eq!(a.db.list::<Value>(RECEIPT)?.len(), 1);
        let mut changed = receipt.clone();
        changed["version"] = json!("2");
        assert!(
            call(
                &a,
                json!({"id":"qa","action":"attach","node":"w","receipt":changed,"baseRevision":3})
            )
            .is_err()
        );
        call(
            &a,
            json!({"id":"qa","action":"select","node":"w","choice":cid,"baseRevision":3}),
        )?;
        call(&a, json!({"id":"qa","action":"run","baseRevision":4}))?;
        fs::write(&path, b"corrupt")?;
        let report = call(&a, json!({"id":"qa","action":"run","baseRevision":5}))?;
        assert_eq!(report["status"], "failed");
        fs::write(&path, &data)?;
        assert_eq!(
            call(&a, json!({"id":"qa","action":"run","baseRevision":6}))?["last"]["steps"][0]["status"],
            "reused"
        );
        Ok(())
    }
    #[test]
    fn external_receipts_need_permission_and_cannot_fork_a_paid_attempt() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let a = app(tmp.path())?;
        let mut p = json!({"projectId":"j","scope":"internal","nodes":[{"kind":"audio","id":"v",
            "components":[{"name":"@hypit/noiz-audio","version":"1","manifest":"a".repeat(64)}],
            "generator":{"module":"@hypit/noiz-audio","provider":"qa","model":"noiz-tts","operation":"tts","request":{"ports":{"text":["茶"]}},
            "quote":{"micros":5,"currency":"CNY","expiresAt":now()+90}}}]});
        let preview = call(&a, json!({"action":"preflight","id":"q","plan":p}))?;
        assert_eq!(preview["last"]["estimatedMicros"]["CNY"], 5);
        assert_eq!(preview["status"], "blocked");
        assert!(a.db.list::<Value>(REMOTE)?.is_empty());
        call(&a, json!({"action":"save","id":"q","plan":p}))?;
        let report = |base, job: &str, state: &str| {
            call(
                &a,
                json!({"action":"report","id":"q","node":"v","baseRevision":base,
             "external":{"jobRef":job,"state":state}}),
            )
        };
        assert!(report(1, "a", "submitted").is_err());
        let v=a.db.transaction(|db|assets::update(db,serde_json::from_value(json!({"id":"auth","kind":"voice","baseRevision":0,"name":"test",
            "content":{"grant":{"assetRef":"narrator","scope":"internal","authorizationRef":"rights","expiresAt":now()+60}}}))?))?;
        p["nodes"][0]["generator"]["grant"] = json!({"id":v.id,"revision":1});
        call(
            &a,
            json!({"action":"save","id":"q","baseRevision":1,"plan":p}),
        )?;
        let mut wrong_voice = p.clone();
        wrong_voice["nodes"][0]["generator"]["request"]["ports"]["voiceId"] =
            json!(["someone_else"]);
        let checked = call(
            &a,
            json!({"id":"r","action":"preflight","plan":wrong_voice}),
        )?;
        assert!(
            checked["last"]["steps"][0]["reason"]
                .as_str()
                .unwrap()
                .contains("音色与授权对象不匹配")
        );
        report(2, "a", "submitted")?;
        assert!(report(3, "b", "submitted").is_err());
        let completed = report(3, "a", "completed")?;
        assert_eq!(completed["last"]["submitted"], false);
        assert!(report(4, "a", "running").is_err());
        assert_eq!(a.db.list::<External>(REMOTE)?.len(), 1);
        Ok(())
    }
    #[test]
    fn generated_receipts_exclude_new_and_legacy_hashes_from_evidence() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let app = app(tmp.path())?;
        app.db.transaction(|db|{
            for (origin,sha) in [("local","1"),("generated","2"),("render","3")] {
                store::put(db,RECEIPT,sha,&json!({"receipt":{"origin":origin,"sha256":sha.repeat(64)},"media":{"kind":"video"}}))?;
            }
            store::put(db,"generated_receipt_v1","old",&json!({"receipt":{"origin":"generated","outputSha256":"4".repeat(64)}}))?;
            assert_eq!(derived_video_hashes(db)?,BTreeSet::from(["2".repeat(64),"3".repeat(64),"4".repeat(64)]));
            assert!(requires_capture("开场","实物标识"));
            assert!(requires_capture("证明",""));
            assert!(!requires_capture("展示",""));
            Ok(())
        })
    }
    #[tokio::test]
    async fn a_refill_keeps_the_same_project_and_locked_shot() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let a = Arc::new(app(tmp.path())?);
        let mut releases = vec![];
        a.db.transaction(|db|{
            for i in 0..4{
                let src: Source = serde_json::from_value(json!({"id":format!("s{i}"),"name":"qa.mp4","product":"tea","batch":"qa",
                "sha256":i.to_string().repeat(64),"path":"raw","durationTicks":2*TICKS,"width":360,"height":640,"fps":30.0,"colorTransfer":"bt709","rotation":0,"status":"review","createdAt":1}))?;
                store::put(db,"source",&src.id,&src)?;
                let mut shot=manual_shot(&src);
                shot.status="published".into();shot.revision=2;
                let mut event=Job::new("publish",&shot.id,1);
                event.status="succeeded".into();
                store::put(db,"shot",&shot.id,&shot)?;
                store::put(db,"job",&event.id,&event)?;
                releases.push(event.id);
            }
            assets::update(db,serde_json::from_value(json!({"id":"rule","baseRevision":0,"kind":"rule","name":"QA","content":{
            "slots":[{"key":"one","startTicks":0,"durationTicks":TICKS},{"key":"two","startTicks":TICKS,"durationTicks":TICKS}]}}))?)?;
            Ok(())
        })?;
        a.db.transaction(|db|{
            store::put(db,RECEIPT,"only_generated",&json!({"receipt":{"origin":"generated","sha256":"2".repeat(64)},"media":{"kind":"video"}}))?;
            assets::update(db,serde_json::from_value(json!({"id":"proof","baseRevision":0,"kind":"rule","name":"实拍证明","content":{
            "slots":[{"key":"proof","purpose":"证明","startTicks":0,"durationTicks":TICKS}]}}))?)?;
            Ok(())
        })?;
        let plan = |v| runs::plan(State(a.clone()), Json(serde_json::from_value(v).unwrap()));
        for (i, expected) in [(0, 0), (2, 1)] {
            let Json(result) = plan(
                json!({"requestId":format!("proof{i}"),"name":"proof","mode":"reference",
                "rule":{"id":"proof","revision":1},"choices":{"proof":releases[i]}}),
            )
            .await
            .map_err(|e| e.0)?;
            assert_eq!(result["gaps"].as_array().unwrap().len(), expected);
        }
        let Json(base)=plan(json!({"requestId":"b","name":"old","mode":"reference","rule":{"id":"rule","revision":1},
              "choices":{"one":releases[0],"two":releases[1]}})).await.map_err(|e|e.0)?;
        let Json(task)=plan(json!({"requestId":"p","name":"new","mode":"variation","rule":{"id":"rule","revision":1},
              "baseTask":base["id"],"lockNumbers":[1],"choices":{"two":"missing"}})).await.map_err(|e|e.0)?;
        assert_eq!(task["gaps"][0]["key"], "two");
        let original = task["cuts"][0].clone();
        let key = task["id"].as_str().unwrap();
        a.db.transaction(|db| {
            assert!(runs::refill(db, key, 1, "one", &releases[2], "s2", "test").is_err());
            assert!(runs::refill(db, key, 1, "two", &releases[2], "s3", "test").is_err());
            let out = runs::refill(db, key, 1, "two", &releases[2], "s2", "test")?;
            assert_eq!(out["projectId"], task["projectId"]);
            assert_eq!(out["status"], "ready");
            assert_eq!(out["cuts"][0], original);
            assert_eq!(out["cuts"][1]["releaseId"], releases[2]);
            assert!(runs::refill(db, key, 1, "two", &releases[3], "s3", "test").is_err());
            Ok(())
        })
    }
}
