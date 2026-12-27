//! Policy versions belong to the library. Provenance is optional when running
//! a portable rule. Do not resolve a project, its media or a template on apply.
use super::*;
use crate::knowledge;
use assets::Pin;
const SNAP: &str = "editorial_policy_v1";
const HEAD: &str = "editorial_policy_head_v1";
const BASIS: &str = "editorial_basis_v1";
const FACTS: &str = "editorial_observation_v1";
fn key(id: &str, revision: u64) -> Result<String> {
    ensure!(
        valid(id) && id.starts_with("policy-") && revision > 0,
        "无效规则编号或版本"
    );
    Ok(format!("{id}:{revision}"))
}
fn load(db: &Connection, pin: &Pin) -> Result<Value> {
    store::get(db, SNAP, &key(&pin.id, pin.revision)?)
}
pub(super) fn read(db: &Connection, id: &str, revision: u64) -> Result<Value> {
    let k = key(id, revision)?;
    let a: Value = store::get(db, SNAP, &k)?;
    let basis = optional::<Value>(db, BASIS, &k)?;
    Ok(json!({"asset":a,"basis":basis}))
}
pub(super) fn directory(
    db: &Connection,
    uses: &BTreeMap<String, BTreeSet<String>>,
) -> Result<Vec<Value>> {
    let mut rows = store::list::<Value>(db, SNAP)?;
    rows.sort_by_key(|v| std::cmp::Reverse((v["at"].as_u64(), v["revision"].as_u64())));
    for a in &mut rows {
        let pin = key(
            a["id"].as_str().context("规则编号遗失")?,
            a["revision"].as_u64().context("版本遗失")?,
        )?;
        let p = &a["policy"];
        let notes = format!(
            "{} · {} 份样本",
            p["phases"]
                .as_array()
                .context("缺少规则段落")?
                .iter()
                .filter_map(|ph| ph["role"].as_str())
                .collect::<Vec<_>>()
                .join(" → "),
            p["samples"]
        );
        a["tasks"] = json!(uses.get(&pin).cloned().unwrap_or_default());
        a["notes"] = json!(notes);
        a["slotCount"] = json!(0);
    }
    Ok(rows)
}
fn inspect(db: &Connection, q: &Value) -> Result<Value> {
    let mut report = knowledge::execute(q)?;
    if q["save"] == true {
        let id = if q["draft"].is_object() {
            let mut d = q["draft"].clone();
            d.sort_all_objects();
            let track = q["track"].as_u64().map(|v| v as usize);
            let (_, mut facts) = reference::parse(&d, track)?;
            facts["parent"] = d["origin"].clone();
            let k = digest(&facts)?;
            if optional::<Value>(db, reference::FACTS, &k)?.is_none() {
                // Index only the structural summary for new references.
                facts["parent"] = Value::Null;
                store::put(db, reference::FACTS, &k, &facts)?;
            }
            k
        } else {
            let k = digest(&report)?;
            let title = q["name"]
                .as_str()
                .filter(|s| label(s))
                .unwrap_or("工程观察");
            if optional::<Value>(db, reference::FACTS, &k)?.is_none() {
                store::put(
                    db,
                    reference::FACTS,
                    &k,
                    &json!({"kind":"timeline","sha256":k,"created":now(),"title":title}),
                )?;
            }
            k
        };
        store::put(db, FACTS, &id, &report)?;
        report["referenceId"] = json!(id);
    }
    Ok(report)
}
fn dispatch(db: &Connection, mut q: Value) -> Result<Value> {
    let action = q["action"].as_str().context("缺少操作")?.to_string();
    let save = q["save"] == true;
    if action == "inspect" {
        return inspect(db, &q);
    }
    if action == "observations" {
        let k = q["referenceId"]
            .as_str()
            .filter(|v| valid(v))
            .context("请选择参考工程")?;
        return store::get(db, FACTS, k).context("此历史工程缺字幕证据，请重新读取原工程文件");
    }
    let pin: Option<Pin> = serde_json::from_value(q["pin"].clone())?;
    if action == "read" {
        let p = pin.context("请固定规则版本")?;
        return read(db, &p.id, p.revision);
    }
    let mut basis = json!({"references":[]});
    let mut title = q["name"].as_str().unwrap_or("").to_owned();
    let mut target = None;
    if let Some(ref p) = pin {
        ensure!(
            matches!(action.as_str(), "tune" | "apply" | "check"),
            "此操作不接受规则版本"
        );
        let a = load(db, p)?;
        if title.is_empty() {
            title = a["name"].as_str().unwrap_or("").into();
        }
        q["policy"] = a["policy"].clone();
        if action == "tune" && save {
            let current: u64 = store::get(db, HEAD, &p.id)?;
            ensure!(current == p.revision, "revision_conflict");
            basis = store::get(db, BASIS, &key(&p.id, p.revision)?)?;
            target = Some((p.id.clone(), current + 1));
        }
    }
    if action == "distill" {
        let mut refs = vec![];
        for s in q["samples"].as_array_mut().context("请选择工程证据")? {
            if let Some(r) = s["referenceId"].as_str().map(str::to_owned) {
                ensure!(valid(&r), "参考编号无效");
                let source: Value = store::get(db, FACTS, &r)?;
                s["shots"] = source["shots"].clone();
                refs.push(r);
            } else {
                ensure!(!save, "先检查并保存工程观察，或直接导入脱离工程的完整规则");
            }
        }
        basis["references"] = json!(refs);
    }
    if action == "import" {
        q["action"] = json!("check");
    }
    let mut output = knowledge::execute(&q)?;
    if !save {
        return Ok(output);
    }
    ensure!(
        matches!(action.as_str(), "distill" | "tune" | "import"),
        "只可保存规则或工程观察"
    );
    ensure!(
        label(&title) && title.chars().count() <= 90,
        "请填写规则名称"
    );
    if action == "tune" {
        ensure!(target.is_some(), "保存变更须固定上一版本");
        let instruction = q["instruction"]
            .as_str()
            .filter(|s| label(s))
            .context("请附上修订意图")?;
        basis["change"] =
            json!({"instruction":instruction,"diff":output["changes"],"previous":pin});
    } else {
        basis["evidence"] = output["evidence"].clone();
        basis["source"] = json!(action);
    }
    let mut policy = output["policy"].clone();
    policy.sort_all_objects();
    let hash = digest(&policy)?;
    let (id, revision) = target.unwrap_or((
        format!("policy-{}", &digest(&(&title, &policy, &basis))?[..28]),
        1,
    ));
    let k = key(&id, revision)?;
    if let Some(old) = optional::<Value>(db, SNAP, &k)? {
        ensure!(old["sha256"] == hash, "版本冲突");
        output["reused"] = json!(true);
    } else {
        let a = json!({"id":id,"revision":revision,"name":title,"kind":"rule","at":now(),"sha256":hash,"policy":policy});
        store::put(db, SNAP, &k, &a)?;
        store::put(db, BASIS, &k, &basis)?;
        store::put(db, HEAD, &id, &revision)?;
    }
    output["pin"] = json!({"id":id,"revision":revision});
    Ok(output)
}
// A generated timeline is only a realization. Verify its shots against
// the policy and the new script before linking it to a policy version.
pub(super) fn realization(
    db: &Connection,
    draft: &Value,
    sku: &str,
    slots: &[assets::Slot],
    subs: &[Value],
) -> Result<Option<Value>> {
    let b = &draft["origin"]["editorial"];
    if b.is_null() {
        return Ok(None);
    }
    let pin: Pin = serde_json::from_value(b["pin"].clone())?;
    let rule = load(db, &pin)?;
    ensure!(
        b["target"]["sku"] == sku && draft["origin"]["sync"].is_null(),
        "不能继承参考开场或跨商品执行"
    );
    let plan = knowledge::execute(
        &json!({"action":"apply","policy":rule["policy"],"target":b["target"]}),
    )?;
    let shots = plan["shots"].as_array().unwrap();
    ensure!(
        slots.len() == shots.len()
            && slots
                .iter()
                .zip(shots)
                .all(|(s, t)| t["durationTicks"] == s.duration_ticks
                    && t["startTicks"] == s.start_ticks),
        "时间线不符合当前规则"
    );
    let caps = plan["captions"].as_array().unwrap();
    ensure!(
        caps.len() == subs.len()
            && subs.iter().zip(caps).all(|(s, t)| s["text"] == t["text"]
                && s["startTicks"] == t["startTicks"]
                && s["durationTicks"] == t["durationTicks"]),
        "台词和规则计划不一致"
    );
    Ok(Some(plan))
}
pub(super) async fn handle(
    State(app): State<Shared>,
    Json(q): Json<Value>,
) -> ApiResult<Json<Value>> {
    local()?;
    blocking(move || app.db.transaction(|db| dispatch(db, q).map(Json))).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn editorial_versions_are_independent_and_cannot_overwrite_each_other() -> Result<()> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE TABLE records(kind text,id text,body text,primary key(kind,id));",
        )?;
        let fact = dispatch(
            &db,
            json!({"action":"inspect","save":true,"shots":[{"startMs":0,"durationMs":1000,"text":"原文"}]}),
        )?;
        let a = dispatch(
            &db,
            json!({"action":"distill","save":true,"name":"测试手法","samples":[{"referenceId":fact["referenceId"],"phases":[{"through":1,"role":"引入","visual":"细节","framing":"近景","intent":"展示","reason":"首镜放大"}]}]}),
        )?;
        let p = &a["pin"];
        let change =
            json!({"action":"tune","pin":p,"instruction":"加快","patch":{"pace":1.3},"save":true});
        let next = dispatch(&db, change.clone())?;
        assert_eq!(next["pin"]["revision"], 2);
        assert!(dispatch(&db, change).is_err());
        db.execute("delete from records where kind!=?1", [SNAP])?;
        let result = dispatch(
            &db,
            json!({"action":"apply","pin":p,"target":{"sku":"乙","seconds":4,"script":[{"role":"引入","text":"新文案"}]}}),
        )?;
        assert_eq!(result["shots"].as_array().unwrap().len(), 4);
        assert!(!result.to_string().contains("原文"));
        Ok(())
    }
}
