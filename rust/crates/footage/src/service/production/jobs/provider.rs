//! The SQLite transaction is the submission gate. An operation belongs to its
//! input fingerprint across graphs. The provider adapter never owns a database.
use super::*;

const BILL: &str = "production_bill_v1";
const BILL_REF: &str = "production_bill_ref_v1";
const QUOTED: &str = "production_authorized_quote_v1";

pub(super) fn reserve(
    db: &Connection,
    graph: &Graph,
    n: &Node,
    key: &str,
    cmd: &Command,
) -> Result<Value> {
    ensure!(
        cmd.choice == key && !graph.incompatible.contains_key(&n.id),
        "请求已改变或组件不兼容，请重新检查"
    );
    ensure!(
        !graph.selected.contains_key(&n.id) && optional::<External>(db, REMOTE, key)?.is_none(),
        "已有候选或已提交，请恢复任务，不能重新扣费"
    );
    for cid in graph.candidates.get(&n.id).into_iter().flatten() {
        ensure!(
            store::get::<Value>(db, RECEIPT, cid)?["fingerprint"] != key,
            "已有候选待审核"
        );
    }
    let e = cmd.external.as_ref().context("缺少提交凭据")?;
    ensure!(
        e.job_ref == format!("op_{key}") && e.cost_micros.is_none() && e.state == "submitted",
        "提交凭据无效"
    );
    record_external(db, &graph.plan, n, key, e)?;
    let q = n
        .generator
        .as_ref()
        .and_then(|g| g.quote.as_ref())
        .context("报价不可用")?;
    store::put(db, QUOTED, key, q)?;
    Ok(json!({"state":"reserved","jobRef":e.job_ref,"quote":q}))
}

// Record actual charges independently of quoted prices, even when a provider
// bills a failed operation. An invoice line cannot be applied to a second job.
pub(super) fn reconcile(db: &Connection, n: &Node, key: &str, cmd: &Command) -> Result<Value> {
    let r: External = store::get(db, REMOTE, key)?;
    let bill = cmd.external.as_ref().context("缺少对账凭据")?;
    let actual = bill.cost_micros.context("缺少实扣金额")?;
    let g = n.generator.as_ref().context("仅生成节点需要核销")?;
    ensure!(
        r.job_ref == bill.job_ref
            && matches!(r.state.as_str(), "completed" | "failed" | "cancelled")
            && valid(&cmd.choice)
            && currency(&bill.currency),
        "任务未终结或付款凭证不匹配"
    );
    let q = optional::<Quote>(db, QUOTED, key)?
        .or_else(|| g.quote.clone())
        .context("缺少原报价")?;
    ensure!(
        q.currency == bill.currency
            && (r.cost_micros.is_none()
                || (r.cost_micros == Some(actual) && r.currency == bill.currency)),
        "币种或实扣金额冲突"
    );
    let line = digest(&(&g.provider, &cmd.choice))?;
    let row = json!({"jobRef":r.job_ref,"provider":g.provider,"invoiceLine":cmd.choice,"currency":bill.currency,
            "quotedMicros":q.micros,"actualMicros":actual,"overBudget":actual>q.micros,
            "differenceMicros":actual.abs_diff(q.micros)});
    if let Some(prior) = optional::<Value>(db, BILL, key)? {
        ensure!(prior == row, "账单已核销且内容冲突");
        return Ok(row);
    }
    ensure!(
        optional::<String>(db, BILL_REF, &line)?.is_none(),
        "同一账单行已使用"
    );
    store::put(db, BILL_REF, &line, &key)?;
    store::put(db, BILL, key, &row)?;
    Ok(row)
}

pub(super) fn describe(
    db: &Connection,
    p: &Plan,
    n: &Node,
    key: &str,
    step: &mut Value,
) -> Result<()> {
    if let Some(generator) = &n.generator {
        step["remote"] = json!(optional::<External>(db, REMOTE, key)?);
        step["bill"] = json!(optional::<Value>(db, BILL, key)?);
        step["provider"] = json!(generator.provider);
        step["quote"] =
            json!(optional::<Quote>(db, QUOTED, key)?.or_else(|| generator.quote.clone()));
        match grant(db, p, n) {
            Ok(Some(a)) => {
                step["permission"] =
                    json!({"authorizationRef":a.authorization_ref,"expiresAt":a.expires_at})
            }
            Err(e) => step["authorizationIssue"] = json!(e.to_string()),
            _ => (),
        }
    }
    Ok(())
}

// Return matching generated candidates in another Moirai project without
// re-running inference. Revalidate the grant before exposing a stored result.
const OUTPUTS: &str = "production_provider_outputs_v1";

pub(super) fn index_outputs(db: &Connection, key: &str, ids: &[String]) -> Result<()> {
    store::put(db, OUTPUTS, key, &ids)
}

pub(super) fn restore(db: &Connection, g: &mut Graph, n: &Node, key: &str) -> Result<()> {
    if n.generator.is_none() {
        return Ok(());
    }
    let Some(ids) = optional::<Vec<String>>(db, OUTPUTS, key)? else {
        return Ok(());
    };
    if grant(db, &g.plan, n).is_err() {
        return Ok(());
    }
    let set = g.candidates.entry(n.id.clone()).or_default();
    for cid in ids {
        if set.len() < 128 && !set.contains(&cid) {
            set.push(cid)
        }
    }
    Ok(())
}
