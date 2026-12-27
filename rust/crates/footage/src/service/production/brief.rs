//! Append-only brief revisions. Authored instructions and observed results
//! remain distinct. A Work turn identifier is provenance, not authentication.
use super::*;
use assets::Pin;
const HEAD: &str = "brief_head_v1";
const REV: &str = "brief_revision_v1";
const KEYS: &str = "brief_event_v1";
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Request {
    action: String,
    id: String,
    #[serde(default)]
    sku: String,
    #[serde(default)]
    base_revision: u64,
    #[serde(default)]
    event_id: String,
    #[serde(default)]
    actor: String,
    #[serde(default)]
    source: String,
    #[serde(default)]
    evidence: String,
    #[serde(default)]
    reason: String,
    #[serde(default)]
    changes: BTreeMap<String, String>,
}
pub(super) fn read_pin(db: &Connection, pin: &Pin, current: bool) -> Result<Value> {
    ensure!(valid(&pin.id) && pin.revision > 0, "版本编号无效");
    if current {
        let head: u64 = store::get(db, HEAD, &pin.id)?;
        ensure!(head == pin.revision, "制作要求已更新，需重新预检");
    }
    store::get(db, REV, &format!("{}:{}", pin.id, pin.revision))
}
fn execute(db: &Connection, q: Request) -> Result<Value> {
    ensure!(valid(&q.id), "工单编号无效");
    let head = optional::<u64>(db, HEAD, &q.id)?.unwrap_or(0);
    if q.action == "history" {
        let start = q.base_revision.min(head);
        let end = (start + 100).min(head);
        let history = (start + 1..=end)
            .map(|r| {
                read_pin(
                    db,
                    &Pin {
                        id: q.id.clone(),
                        revision: r,
                    },
                    false,
                )
            })
            .collect::<Result<Vec<_>>>()?;
        return Ok(json!({"head":head,"revisions":history,"next":end,"hasMore":end<head}));
    }
    if q.action == "read" {
        return read_pin(
            db,
            &Pin {
                id: q.id,
                revision: if q.base_revision == 0 {
                    head
                } else {
                    q.base_revision
                },
            },
            false,
        );
    }
    ensure!(
        q.action == "record"
            && valid(&q.event_id)
            && label(&q.sku)
            && label(&q.actor)
            && label(&q.reason)
            && matches!(
                q.source.as_str(),
                "user" | "reference" | "inferred" | "default"
            )
            && label(&q.evidence),
        "记录修改须提供来源、操作者、事件编号、依据和原因"
    );
    ensure!(
        !q.changes.is_empty()
            && q.changes.len() <= 16
            && q.changes.iter().all(|(k, v)| matches!(
                k.as_str(),
                "audio"
                    | "duration"
                    | "shots"
                    | "script"
                    | "style"
                    | "selection"
                    | "locks"
                    | "voice"
                    | "opening"
                    | "brand"
                    | "output"
                    | "intent"
            ) && label(v)),
        "未提供有效修改"
    );
    let event = format!("{}:{}", q.id, q.event_id);
    let hash = digest(&q)?;
    if let Some(previous) = optional::<Value>(db, KEYS, &event)? {
        ensure!(previous["hash"] == hash, "同一事件不可覆盖");
        return read_pin(
            db,
            &Pin {
                id: q.id,
                revision: previous["revision"].as_u64().context("损坏的事件")?,
            },
            false,
        );
    }
    ensure!(
        head == q.base_revision && head < 100000,
        "revision_conflict"
    );
    let rev = head + 1;
    let mut previous = if head > 0 {
        let v = read_pin(
            db,
            &Pin {
                id: q.id.clone(),
                revision: head,
            },
            true,
        )?;
        ensure!(v["sku"] == q.sku, "不同 SKU 请单独建工单");
        v
    } else {
        json!({"values":{},"attribution":{}})
    };
    let mut diff = json!({});
    for (k, v) in &q.changes {
        diff[k] = json!({"before":previous["values"][k],"after":v});
        previous["values"][k] = json!(v);
        previous["attribution"][k] =
            json!({"revision":rev,"eventId":q.event_id,"source":q.source,"actor":q.actor});
    }
    let entry = json!({"id":q.id,"revision":rev,"sku":q.sku,"at":now(),"values":previous["values"],
       "attribution":previous["attribution"],"eventId":q.event_id,"source":q.source,"actor":q.actor,
       "evidence":q.evidence,"reason":q.reason,"diff":diff,"previous":previous["digest"],"digest":hash});
    let key = format!("{}:{rev}", q.id);
    ensure!(
        optional::<Value>(db, REV, &key)?.is_none(),
        "已存在的版本不可改写"
    );
    store::put(db, REV, &key, &entry)?;
    store::put(db, HEAD, &q.id, &rev)?;
    store::put(db, KEYS, &event, &json!({"revision":rev,"hash":hash}))?;
    Ok(entry)
}
pub(super) async fn handle(
    State(app): State<Shared>,
    Json(req): Json<Request>,
) -> ApiResult<Json<Value>> {
    local()?;
    blocking(move || app.db.transaction(|db| execute(db, req).map(Json))).await
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn decisions_are_versioned_per_field_and_cannot_silently_overwrite() -> Result<()> {
        Store::open(Path::new(":memory:"))?.transaction(|db|{
           let input=json!({"id":"case","sku":"one","action":"record","changes":{"audio":"静音","shots":"10","duration":"30秒"},
               "source":"user","actor":"制作人","reason":"内部无声审片","eventId":"turn1","evidence":"对话第1轮"});
           let call=|v|execute(db,serde_json::from_value(v)?);
           let first=call(input.clone())?;
           assert_eq!(first,call(input.clone())?);
           let mut edit=input.clone();
           edit["changes"]=json!({"duration":"12秒"});
           assert!(call(edit.clone()).is_err());
           edit["eventId"]=json!("turn2");
           edit["source"]=json!("inferred");
           edit["actor"]=json!("planner");
           assert!(call(edit.clone()).is_err());
           edit["baseRevision"]=json!(1);
           let second=call(edit)?;
           assert_eq!(second["attribution"]["shots"]["actor"],"制作人");
           assert_eq!(second["attribution"]["duration"]["source"],"inferred");
           assert_eq!(second["diff"]["duration"]["before"],"30秒");
           assert!(read_pin(db,&Pin{id:"case".into(),revision:1},true).is_err());
           let list=call(json!({"action":"history","id":"case"}))?;
           assert_eq!(list["revisions"],json!([first,second]));Ok(())
        })
    }
}
