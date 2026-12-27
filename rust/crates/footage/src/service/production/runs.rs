use super::*;
use assets::{Asset, Pin, Slot, get_version, validate_slots};
use understanding::catalog;
pub(super) mod direct;
mod legacy;
mod selection;
pub(super) mod trace;
const RUN: &str = "production_run_v1";
const LOG: &str = "production_event_v1";
const REQUEST: &str = "production_request_v1";

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Alignment {
    key: String,
    text: String,
    start_ticks: i64,
    end_ticks: i64,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Input {
    request_id: String,
    name: String,
    mode: String,
    rule: Pin,
    #[serde(default)]
    assets: Vec<Pin>,
    #[serde(default)]
    product_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    review_source_product: String,
    #[serde(default)]
    scope: String,
    #[serde(default)]
    base_task: String,
    #[serde(default)]
    lock_numbers: Vec<usize>,
    #[serde(default)]
    words: Vec<Alignment>,
    #[serde(default)]
    parameters: BTreeMap<String, String>,
    #[serde(default)]
    choices: BTreeMap<String, String>,
    // Relative to the frozen release, never an offset into an arbitrary file.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    source_offsets: BTreeMap<String, i64>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    source_durations: BTreeMap<String, i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    phrase_captions: Option<bool>,
    #[serde(default)]
    allow_repeat: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    context_keys: Vec<String>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Cut {
    key: String,
    element_id: String,
    release_id: String,
    shot_id: String,
    source_id: String,
    start_ticks: i64,
    duration_ticks: i64,
    trim_start: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_duration: Option<i64>,
    caption: String,
    locked: bool,
    keep_original_audio: bool,
    reason: String,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Run {
    id: String,
    project_id: String,
    revision: u64,
    at: u64,
    input: Input,
    request_hash: String,
    cuts: Vec<Cut>,
    gaps: Vec<Value>,
    status: String,
    project_revision: u64,
    #[serde(default)]
    external: BTreeMap<String, External>,
    #[serde(default)]
    delivery: Option<Delivery>,
}
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct External {
    step: String,
    provider_ref: String,
    job_ref: String,
    state: String,
    cost_state: String,
    #[serde(default)]
    output_ref: String,
}
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Delivery {
    project_revision: u64,
    video_name: String,
    snapshot_sha256: String,
    video_sha256: String,
    package_sha256: String,
    export_ref: String,
    #[serde(default)]
    issues: Vec<String>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Change {
    base_revision: u64,
    #[serde(flatten)]
    event: Event,
}
#[derive(Serialize, Deserialize)]
#[serde(
    tag = "event",
    deny_unknown_fields,
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Event {
    Pause,
    Resume,
    Cancel,
    Checkout,
    Failure {
        message: String,
    },
    Materialized {
        project_revision: u64,
    },
    External {
        task: External,
    },
    Delivered {
        output: Delivery,
    },
    Feedback {
        creative_id: String,
        note: String,
        #[serde(default)]
        metrics: BTreeMap<String, f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        campaign: Option<trace::Campaign>,
    },
}
fn receipt(db: &Connection, r: &Run, event: Value) -> Result<()> {
    let key = format!("{}:{}", r.id, r.revision);
    ensure!(
        optional::<Value>(db, LOG, &key)?.is_none(),
        "revision_conflict"
    );
    store::put(
        db,
        LOG,
        &key,
        &json!({"at":now(),"revision":r.revision,"status":r.status,"event":event}),
    )?;
    store::put(db, RUN, &r.id, r)
}
fn pins(db: &Connection, input: &Input) -> Result<Vec<Asset>> {
    let mut seen = BTreeSet::new();
    input
        .assets
        .iter()
        .map(|pin| {
            let a = get_version(db, pin)?;
            ensure!(seen.insert(a.id.clone()), "资产重复");
            ensure!(
                matches!(
                    a.kind.as_str(),
                    "style" | "voice" | "rights" | "component" | "tracks"
                ),
                "附加资产类型无效"
            );
            if let Some(g) = &a.content.grant {
                ensure!(
                    g.expires_at > now() && g.scope == input.scope,
                    "授权过期或不覆盖当前用途"
                );
                let current: Asset = store::get(db, "creative_head_v1", &a.id)?;
                ensure!(current.revision == pin.revision, "授权已变更，请重新核实");
            }
            Ok(a)
        })
        .collect()
}
fn create(db: &Connection, input: Input) -> Result<Run> {
    ensure!(
        valid(&input.request_id)
            && label(&input.name)
            && input.assets.len() <= 64
            && input.words.len() <= 5000
            && input.parameters.len() <= 80,
        "无效任务输入"
    );
    let fingerprint = digest(&input)?;
    if let Some(prev) = optional::<String>(db, REQUEST, &input.request_id)? {
        let r: Run = store::get(db, RUN, &prev)?;
        ensure!(r.request_hash == fingerprint, "相同请求编号的参数不一致");
        return Ok(r);
    }
    let rule = get_version(db, &input.rule)?;
    if let Some(d) = &rule.content.derivation {
        let product: Product = store::get(db, "product", &input.product_id)?;
        ensure!(
            d.target["sku"] == product.alias
                && input.words.is_empty()
                && matches!(input.mode.as_str(), "script" | "variation"),
            "规则目标商品或节奏不一致"
        );
    }
    if let Some(target) = &rule.content.target {
        target.check(db, &input.product_id, &input.assets)?;
    }
    ensure!(
        if input.mode == "preview" {
            label(&input.review_source_product)
                && input.product_id.is_empty()
                && input.base_task.is_empty()
                && input.lock_numbers.is_empty()
                && rule
                    .content
                    .slots
                    .iter()
                    .all(|s| s.claim.is_empty() && !s.locked)
        } else if !input.review_source_product.is_empty() {
            false
        } else if store::list::<Product>(db, "product")?.is_empty() {
            input.product_id != "unmatched"
        } else {
            valid(&input.product_id)
                && optional::<Product>(db, "product", &input.product_id)?.is_some()
        },
        "已配置商品时需选择有效 SKU，不能混用未确认分镜"
    );
    ensure!(
        matches!(rule.kind.as_str(), "rule" | "template"),
        "请使用规则或模板版本"
    );
    ensure!(
        matches!(
            input.mode.as_str(),
            "reference" | "variation" | "script" | "preview"
        ),
        "不支持该制作模式"
    );
    ensure!(
        input.mode != "variation" || valid(&input.base_task),
        "裂变必须指定基础任务"
    );
    ensure!(
        input.parameters.iter().all(|(k, v)| valid(k) && label(v)),
        "无效组件参数"
    );
    let bound = pins(db, &input)?;
    if rule.content.script.is_some() {
        ensure!(
            input.words.is_empty(),
            "脚本含绑定锚点，请通过脚本投影重新定时"
        );
    }
    ensure!(
        bound.iter().filter(|a| a.kind == "style").count() <= 1
            && bound.iter().filter(|a| a.kind == "voice").count() <= 1,
        "一次任务只支持一套基础样式和音色"
    );
    for c in bound.iter().filter_map(|a| a.content.component.as_ref()) {
        if c.kind != "layer" {
            ensure!(
                input.parameters.contains_key(&c.parameter),
                "缺少组件参数 {}",
                c.parameter
            )
        }
    }
    let (cuts, gaps) = selection::build(db, &input, &rule, &bound)?;
    layers::check(
        &bound,
        if gaps.is_empty() {
            cuts.last().map(|c| c.start_ticks + c.duration_ticks)
        } else {
            None
        },
    )?;
    let status = if gaps.is_empty() { "ready" } else { "gaps" };
    let run = Run {
        id: id(),
        project_id: id(),
        revision: 1,
        at: now(),
        input,
        request_hash: fingerprint,
        cuts,
        gaps,
        status: status.into(),
        project_revision: 0,
        external: BTreeMap::new(),
        delivery: None,
    };
    receipt(
        db,
        &run,
        json!({"event":"planned","inputSha256":run.request_hash}),
    )?;
    store::put(db, REQUEST, &run.input.request_id, &run.id)?;
    Ok(run)
}
// Reuse the existing project. A returned candidate must already have a published,
// reviewed release. Do not alter an accepted cut or fill any unrequested gap.
pub(super) fn refill(
    db: &Connection,
    key: &str,
    base: u64,
    slot: &str,
    release: &str,
    source: &str,
    receipt_id: &str,
) -> Result<Value> {
    let mut run: Run = store::get(db, RUN, key)?;
    ensure!(run.revision == base, "revision_conflict");
    ensure!(
        run.status == "gaps" && run.project_revision == 0,
        "任务不在待补镜阶段"
    );
    let gap = run
        .gaps
        .iter()
        .find(|g| g["key"] == slot)
        .context("槽位已选、锁定或不存在")?;
    ensure!(
        !jobs::requires_capture(
            gap["purpose"].as_str().unwrap_or_default(),
            gap["claim"].as_str().unwrap_or_default(),
        ),
        "合成候选不能用作实拍证明"
    );
    let bound = pins(db, &run.input)?;
    let rule = get_version(db, &run.input.rule)?;
    let mut input = run.input.clone();
    for cut in &run.cuts {
        input
            .choices
            .insert(cut.key.clone(), cut.release_id.clone());
    }
    input.choices.insert(slot.into(), release.into());
    let (cuts, _) = selection::build(db, &input, &rule, &bound)?;
    let replacement = cuts
        .iter()
        .find(|c| c.key == slot && c.source_id == source && c.release_id == release && !c.locked)
        .cloned()
        .context("候选未发布或未通过 SKU、授权、去重、锚点与时长检查")?;
    // Recheck previously accepted releases, including lock constraints, via
    // the same selection path. A stale release must not survive the replan.
    let validated = cuts;
    ensure!(
        run.cuts
            .iter()
            .all(|c| validated.iter().any(|v| v.key == c.key
                && v.release_id == c.release_id
                && v.start_ticks == c.start_ticks
                && v.duration_ticks == c.duration_ticks
                && v.locked == c.locked)),
        "原镜头已失效，请先复核"
    );
    run.cuts.push(replacement);
    run.cuts.sort_by_key(|c| c.start_ticks);
    run.input.choices.insert(slot.into(), release.into());
    run.gaps.retain(|g| g["key"] != slot);
    if run.gaps.is_empty() {
        layers::check(
            &bound,
            run.cuts.last().map(|c| c.start_ticks + c.duration_ticks),
        )?;
        run.status = "ready".into();
    }
    run.revision += 1;
    run.at = now();
    receipt(
        db,
        &run,
        json!({"event":"refilled","slot":slot,"releaseId":release,"receiptId":receipt_id}),
    )?;
    Ok(serde_json::to_value(run)?)
}

pub(super) fn control(db: &Connection, key: &str, v: Value) -> Result<Value> {
    Ok(serde_json::to_value(change_run(
        db,
        key,
        serde_json::from_value(v)?,
    )?)?)
}
fn change_run(db: &Connection, key: &str, req: Change) -> Result<Run> {
    let mut r: Run = store::get(db, RUN, key)?;
    ensure!(req.base_revision == r.revision, "revision_conflict");
    let state = r.status.as_str();
    ensure!(state != "cancelled", "已取消，无法继续");
    let next = match &req.event {
        Event::Pause if state == "ready" => "paused",
        Event::Resume if matches!(state, "paused" | "failed") => "ready",
        Event::Cancel if matches!(state, "ready" | "paused" | "failed" | "gaps") => "cancelled",
        Event::Checkout if state == "ready" => {
            pins(db, &r.input)?;
            ensure!(
                r.external.values().all(|t| t.state == "done"),
                "外部任务未完成，先核实原任务"
            );
            "applying"
        }
        Event::Failure { message } if state == "applying" && label(message) => "failed",
        Event::Materialized { project_revision }
            if state == "applying" && *project_revision > 0 =>
        {
            r.project_revision = *project_revision;
            "editable"
        }
        Event::External { task } if matches!(state, "ready" | "gaps" | "paused" | "failed") => {
            pins(db, &r.input)?;
            ensure!(
                valid(&task.step)
                    && valid(&task.provider_ref)
                    && valid(&task.job_ref)
                    && matches!(
                        task.state.as_str(),
                        "submitted" | "running" | "unknown" | "done" | "failed"
                    )
                    && matches!(
                        task.cost_state.as_str(),
                        "free" | "pending" | "charged" | "unknown" | "refunded"
                    )
                    && (task.state != "done" || valid(&task.output_ref)),
                "无效外部执行凭据"
            );
            if let Some(old) = r.external.get(&task.step) {
                ensure!(
                    old.job_ref == task.job_ref
                        && old.provider_ref == task.provider_ref
                        && old.state != "done",
                    "请查询原任务，禁止重复提交或覆盖已完成结果"
                );
            }
            r.external.insert(task.step.clone(), task.clone());
            state
        }
        Event::Delivered { output } if matches!(state, "editable" | "delivered") => {
            pins(db, &r.input)?;
            ensure!(
                output.project_revision >= r.project_revision
                    && valid(&output.export_ref)
                    && output.video_name.strip_suffix(".mp4").is_some_and(valid)
                    && [
                        &output.snapshot_sha256,
                        &output.video_sha256,
                        &output.package_sha256
                    ]
                    .iter()
                    .all(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())),
                "交付版本或文件校验不完整"
            );
            r.project_revision = output.project_revision;
            r.delivery = Some(output.clone());
            "delivered"
        }
        Event::Feedback {
            creative_id,
            note,
            metrics,
            campaign,
        } if state == "delivered"
            && r.input.mode != "preview"
            && valid(creative_id)
            && label(note)
            && metrics.len() <= 100
            && metrics.keys().all(|k| valid(k)) =>
        {
            if let Some(c) = campaign {
                trace::validate(db, &r, creative_id, c, metrics)?;
            }
            state
        }
        _ => anyhow::bail!("当前步骤不允许该操作"),
    };
    r.status = next.into();
    r.revision += 1;
    receipt(db, &r, serde_json::to_value(&req.event)?)?;
    Ok(r)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct RenderRequest {
    base_revision: u64,
    project_revision: u64,
}

// Only an existing pinned local project may be rendered. Never take a path, URL or
// a command from the request. Chrome and the private profile belong to the desktop.
pub(super) async fn render(
    State(app): State<Shared>,
    ApiPath(key): ApiPath<String>,
    headers: axum::http::HeaderMap,
    Json(req): Json<RenderRequest>,
) -> ApiResult<Json<Value>> {
    local()?;
    blocking(move||{
        let library=headers.get("x-footage-library").context("缺少素材库")?.to_str()?;
        ensure!(valid(library)&&valid(&key),"无效的制作请求");
        let dir=app.config.data_dir.join("process");
        fs::create_dir_all(&dir)?;
        let lock=fs::OpenOptions::new().read(true).write(true).create(true).truncate(false).open(dir.join(format!("render-{key}.lock")))?;
        fs2::FileExt::try_lock_exclusive(&lock).context("此工程正在导出")?;
        let r:Run=app.db.transaction(|db|{
            let r:Run=store::get(db,RUN,&key)?;
            ensure!(r.id==key&&valid(&r.project_id)&&r.revision==req.base_revision&&r.gaps.is_empty()&&matches!(r.status.as_str(),"editable"|"delivered"),"任务未就绪或已变更");
            pins(db,&r.input)?;
            Ok(r)
        })?;
        if let Some(delivery)=r.delivery.as_ref().filter(|d|d.project_revision==req.project_revision){
            return Ok(Json(json!({"reused":true,"delivery":delivery})))
        }
        let exe=std::env::current_exe()?.canonicalize()?;
        let root=exe.parent().and_then(|v|v.parent()).context("请使用 Moirai 桌面版")?;
        let node=root.join("bin").join(if cfg!(windows){"node.exe"}else{"node"});
        let entry=root.join("work/src/render.mjs");
        ensure!(node.is_file()&&entry.is_file()&&entry.canonicalize()?.starts_with(root)&&node.canonicalize()?.starts_with(root),"缺少随包导出器");
        let mut cmd=std::process::Command::new(node);
        cmd.current_dir(&dir).env_clear();
        for name in ["PATH","HOME","TMPDIR","TEMP","TMP","LANG","SystemRoot","LOCALAPPDATA","ProgramFiles","OPENCUT_BASE_URL"]{
            if let Some(v)=std::env::var_os(name){cmd.env(name,v);}
        }
        let job=json!({"projectId":r.project_id,"libraryId":library,"projectRevision":req.project_revision,"baseRevision":r.revision,"taskId":r.id});
        cmd.arg(entry).arg(serde_json::to_string(&job)?);
        let out=app.media.run_command(&mut cmd,1850)?;
        let result:Value=serde_json::from_str(&out)?;
        let final_run:Run=app.db.transaction(|db|store::get(db,RUN,&key))?;
        ensure!(final_run.delivery.as_ref().is_some_and(|d|d.project_revision==req.project_revision),"编辑器没有回写同一工程版本");
        Ok(Json(result))
    }).await
}
pub(super) async fn plan(
    State(app): State<Shared>,
    Json(input): Json<Input>,
) -> ApiResult<Json<Value>> {
    local()?;
    blocking(move || {
        app.db
            .transaction(|db| Ok(Json(serde_json::to_value(create(db, input)?)?)))
    })
    .await
}
pub(super) async fn change(
    State(app): State<Shared>,
    ApiPath(key): ApiPath<String>,
    Json(input): Json<Change>,
) -> ApiResult<Json<Value>> {
    local()?;
    blocking(move || {
        app.db
            .transaction(|db| Ok(Json(serde_json::to_value(change_run(db, &key, input)?)?)))
    })
    .await
}
pub(super) async fn read(
    State(app): State<Shared>,
    ApiPath(key): ApiPath<String>,
) -> ApiResult<Json<Value>> {
    blocking(move||app.db.transaction(|db|{
 let run:Run=store::get(db,RUN,&key)?;
 let events=(1..=run.revision).map(|n|store::get::<Value>(db,LOG,&format!("{key}:{n}"))).collect::<Result<Vec<_>>>()?;
 let assets=run.input.assets.iter().map(|p|get_version(db,p)).collect::<Result<Vec<_>>>()?;
 Ok(Json(json!({"run":run,"events":events,"assets":assets,"rule":get_version(db,&run.input.rule)?})))
 })).await
}
pub(super) async fn list(State(app): State<Shared>) -> ApiResult<Json<Value>> {
    blocking(move||{
 let mut all=app.db.list::<Run>(RUN)?;all.sort_by_key(|r|std::cmp::Reverse(r.at));
 let rows=all.iter().map(|r|json!({"id":r.id,"name":r.input.name,"mode":r.input.mode,"projectId":r.project_id,"revision":r.revision,"at":r.at,"rule":r.input.rule,"projectRevision":r.project_revision,"cuts":r.cuts.len(),"gaps":r.gaps.len(),"status":r.status})).collect::<Vec<_>>();
 Ok(Json(json!({"runs":rows})))
 }).await
}

pub(super) fn sequence(
    db: &Connection,
    request_id: String,
    name: String,
    product_id: String,
    release_ids: Vec<String>,
) -> Result<Value> {
    ensure!(
        (1..=100).contains(&release_ids.len())
            && release_ids.iter().collect::<BTreeSet<_>>().len() == release_ids.len(),
        "请按顺序选择 1 至 100 个不同的已发布分镜"
    );
    let eligible = selection::eligible(db, &product_id)?;
    let mut slots = vec![];
    let mut choices = BTreeMap::new();
    let mut start_ticks = 0;
    for (i, rid) in release_ids.iter().enumerate() {
        let item = eligible
            .iter()
            .find(|v| v["releaseId"] == *rid)
            .context("分镜已下架或 SKU 不匹配")?;
        let duration_ticks = item["endTicks"]
            .as_i64()
            .context("缺少结束")?
            .checked_sub(item["startTicks"].as_i64().context("缺少起点")?)
            .context("分镜越界")?;
        ensure!(
            (TICKS / 120..=TICKS * 3600).contains(&duration_ticks),
            "无效分镜时长"
        );
        let key = format!("shot-{}", i + 1);
        choices.insert(key.clone(), rid.clone());
        slots.push(Slot {
            key,
            start_ticks,
            duration_ticks,
            ..Default::default()
        });
        start_ticks += duration_ticks;
    }
    let key = format!("sequence-{}", digest(&(&product_id, &release_ids, &slots))?);
    if optional::<Asset>(db, "creative_head_v1", &key)?.is_none() {
        assets::update(
            db,
            assets::Edit {
                id: key.clone(),
                name: format!("{name} · 分镜顺序"),
                base_revision: 0,
                kind: "template".into(),
                content: assets::Content {
                    slots,
                    ..Default::default()
                },
            },
        )?;
    } else {
        let pinned = get_version(
            db,
            &Pin {
                id: key.clone(),
                revision: 1,
            },
        )?;
        ensure!(
            digest(&pinned.content.slots)? == digest(&slots)?,
            "分镜顺序冲突"
        );
    }
    let run = create(
        db,
        serde_json::from_value(
            json!({"requestId":request_id,"mode":"reference","name":name,"productId":product_id,"rule":{"id":key,"revision":1},"choices":choices}),
        )?,
    )?;
    ensure!(run.gaps.is_empty(), "有镜头不可用，未创建工程");
    Ok(serde_json::to_value(run)?)
}
#[cfg(test)]
mod tests;
