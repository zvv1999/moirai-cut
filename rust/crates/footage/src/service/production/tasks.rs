//! Unified projection. Each engine keeps exactly one authoritative state.
use super::*;
const WORK: &str = "work_execution_v1";
const LOG: &str = "work_execution_event_v1";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Command {
    action: String,
    #[serde(default)]
    kind: String,
    #[serde(default)]
    id: String,
    base_revision: Option<u64>,
    input_hash: Option<String>,
    name: Option<String>,
    sku: Option<String>,
    stage: Option<String>,
    pending: Option<u32>,
    in_flight: Option<u32>,
    job: Option<String>,
    node: Option<String>,
    runs: Option<Vec<String>>,
    round: Option<u32>,
}
fn overview(db: &Connection) -> Result<Value> {
    let mut rows = store::list::<Value>(db, WORK)?;
    for r in store::list::<Value>(db, "production_run_v1")? {
        rows.push(json!({"kind":"production","id":r["id"],"revision":r["revision"],"status":r["status"],"at":r["at"],"name":r["input"]["name"],"sku":r["input"]["productId"],"rule":r["input"]["rule"],"projectId":r["projectId"],"projectRevision":r["projectRevision"],"pending":r["gaps"].as_array().map(Vec::len)}));
    }
    for g in store::list::<Value>(db, "production_graph_v1")? {
        let last = format!("{}:{}", g["id"].as_str().unwrap_or_default(), g["revision"]);
        let event = optional::<Value>(db, "production_graph_event_v1", &last)?.unwrap_or_default();
        rows.push(json!({"kind":"job","id":g["id"],"revision":g["revision"],"status":g["status"],"at":event["at"],"name":g["id"],"projectId":g["plan"]["projectId"],"productionId":g["plan"]["productionId"],"completed":g["last"]["completed"],"total":g["last"]["total"],"nodes":g["plan"]["nodes"].as_array().into_iter().flatten().map(|n|json!({"id":n["id"],"kind":n["kind"],"status":g["last"]["steps"].as_array().and_then(|xs|xs.iter().find(|x|x["id"]==n["id"])).map(|x|&x["status"])})).collect::<Vec<_>>() }));
    }
    rows.sort_by_key(|v| std::cmp::Reverse(v["at"].as_u64()));
    Ok(json!({"tasks":rows}))
}
fn execute(db: &Connection, app: &App, c: Command) -> Result<Value> {
    if c.action == "list" {
        return overview(db);
    }
    ensure!(valid(&c.id), "缺少任务编号");
    if c.kind == "job" || c.kind == "production" {
        ensure!(
            matches!(c.action.as_str(), "pause" | "resume" | "cancel" | "read"),
            "未知任务操作"
        );
        if c.action == "read" {
            return store::get(
                db,
                if c.kind == "job" {
                    "production_graph_v1"
                } else {
                    "production_run_v1"
                },
                &c.id,
            );
        }
        let revision = c.base_revision.context("缺少任务版本")?;
        return if c.kind == "job" {
            jobs::control(
                db,
                app,
                json!({"action":c.action,"id":c.id,"baseRevision":revision}),
            )
        } else {
            runs::control(db, &c.id, json!({"event":c.action,"baseRevision":revision}))
        };
    }
    ensure!(c.kind == "work", "未知任务类型");
    let old = optional::<Value>(db, WORK, &c.id)?;
    if c.action == "read" {
        let task = old.context("工单不存在")?;
        let revision = task["revision"].as_u64().context("版本损坏")?;
        let events = (revision.saturating_sub(99).max(1)..=revision)
            .map(|i| store::get::<Value>(db, LOG, &format!("{}:{i}", c.id)))
            .collect::<Result<Vec<_>>>()?;
        return Ok(json!({"task":task,"events":events}));
    }
    let mut task = old.unwrap_or_else(|| json!({"kind":"work","id":c.id,"revision":0}));
    let revision = task["revision"].as_u64().context("版本损坏")?;
    ensure!(revision > 0 || c.action == "open", "无此工单");
    if c.action == "open" {
        let hash = c.input_hash.context("缺少输入摘要")?;
        ensure!(
            hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()),
            "输入摘要无效"
        );
        if revision > 0 {
            ensure!(
                task["inputHash"] == hash,
                "工作目录的输入已经改变，请另建版本"
            );
            return Ok(task);
        }
        let name = c.name.context("缺少任务名")?;
        ensure!(
            label(&name) && c.sku.as_ref().is_none_or(|v| v.len() < 1024),
            "无效任务名"
        );
        task["name"] = json!(name);
        task["sku"] = json!(c.sku);
        task["inputHash"] = json!(hash);
        task["stage"] = json!("created");
        task["status"] = json!("ready");
    } else {
        ensure!(c.base_revision == Some(revision), "revision_conflict");
        let state = task["status"].as_str().unwrap_or_default();
        ensure!(!matches!(state, "cancelled" | "completed"), "工单已结束");
        match c.action.as_str() {
            "pause" if state != "paused" => task["status"] = json!("paused"),
            "resume" if state == "paused" => task["status"] = json!("ready"),
            "cancel" => task["status"] = json!("cancelled"),
            "checkpoint" if state != "paused" => {
                let stage = c.stage.context("缺少阶段")?;
                ensure!(
                    valid(&stage)
                        && c.job.as_deref().is_none_or(valid)
                        && c.node.as_deref().is_none_or(valid),
                    "无效工单进度"
                );
                ensure!(
                    c.input_hash == task["inputHash"].as_str().map(str::to_owned),
                    "输入不匹配"
                );
                if let Some(job) = &c.job {
                    let g: Value = store::get(db, "production_graph_v1", job)?;
                    ensure!(
                        c.node.as_ref().is_none_or(|n| g["plan"]["nodes"]
                            .as_array()
                            .is_some_and(|a| a.iter().any(|v| v["id"] == *n))),
                        "任务节点不存在"
                    );
                }
                let runs = c.runs.unwrap_or_default();
                ensure!(runs.len() <= 32, "关联条目过多");
                for run in &runs {
                    let _: Value = store::get(db, "production_run_v1", run)?;
                }
                task["stage"] = json!(stage);
                task["status"] = json!(match stage.as_str() {
                    "running" => "running",
                    "blocked" => "failed",
                    "verified" if !runs.is_empty() => "completed",
                    _ => "waiting",
                });
                task["pending"] = json!(c.pending);
                task["inFlight"] = json!(c.in_flight);
                task["job"] = json!(c.job);
                task["node"] = json!(c.node);
                task["runs"] = json!(runs);
                task["round"] = json!(c.round);
            }
            _ => anyhow::bail!("当前状态不能执行该操作"),
        }
    }
    task["at"] = json!(now());
    task["revision"] = json!(revision + 1);
    store::put(db, WORK, &c.id, &task)?;
    store::put(
        db,
        LOG,
        &format!("{}:{}", c.id, revision + 1),
        &json!({"action":c.action,"task":task}),
    )?;
    Ok(task)
}
pub(super) async fn handle(
    State(app): State<Shared>,
    Json(cmd): Json<Command>,
) -> ApiResult<Json<Value>> {
    local()?;
    blocking(move || app.db.transaction(|db| execute(db, &app, cmd).map(Json))).await
}
