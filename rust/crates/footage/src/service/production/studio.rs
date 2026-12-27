//! Editor and Work use the same immutable rule versions as selection.
use super::*;
use assets::{Asset, Content, Edit, Pin, Slot, get_version, projected};
const TRACE: &str = "rule_change_v1";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Delta {
    key: String,
    query: Option<String>,
    purpose: Option<String>,
    caption: Option<String>,
    duration_ticks: Option<i64>,
    locked: Option<bool>,
}
#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(super) enum Op {
    Extract {
        name: String,
        reference: reference::Input,
    },
    Capture {
        name: String,
        slots: Vec<Slot>,
        project_id: String,
    },
    History {
        id: String,
    },
    Patch {
        base: Pin,
        changes: Vec<Delta>,
        reason: String,
        #[serde(default)]
        preview: bool,
    },
    Restore {
        base: Pin,
        revision: u64,
        reason: String,
    },
    Sequence {
        request_id: String,
        name: String,
        #[serde(default)]
        product_id: String,
        release_ids: Vec<String>,
    },
}
fn revise(slots: &mut [Slot], changes: Vec<Delta>) -> Result<()> {
    ensure!(
        !changes.is_empty() && changes.len() <= slots.len(),
        "请指定要改的镜头"
    );
    let mut todo = BTreeMap::new();
    for c in changes {
        ensure!(todo.insert(c.key.clone(), c).is_none(), "同一镜头重复修改");
    }
    let mut shift = 0;
    for s in slots.iter_mut() {
        ensure!(!s.locked || shift == 0, "不能移动锁定镜头 {}", s.key);
        s.start_ticks += shift;
        if let Some(d) = todo.remove(&s.key) {
            ensure!(
                !s.locked
                    || (d.locked == Some(false)
                        && d.caption.is_none()
                        && d.query.is_none()
                        && d.purpose.is_none()
                        && d.duration_ticks.is_none()),
                "请先单独解锁镜头 {}",
                s.key
            );
            if let Some(t) = d.duration_ticks {
                ensure!((TICKS / 120..=TICKS * 3600).contains(&t), "时长越界");
                shift += t - s.duration_ticks;
                s.duration_ticks = t;
            }
            if let Some(v) = d.caption {
                s.caption = v
            }
            if let Some(v) = d.query {
                s.query = v
            }
            if let Some(v) = d.purpose {
                s.purpose = v
            }
            if let Some(v) = d.locked {
                s.locked = v
            }
        }
    }
    ensure!(todo.is_empty(), "未知镜头锚点");
    assets::validate_slots(slots)
}
fn current(db: &Connection, p: &Pin) -> Result<Asset> {
    let a: Asset = store::get(db, "creative_head_v1", &p.id)?;
    ensure!(a.revision == p.revision, "revision_conflict");
    ensure!(
        matches!(a.kind.as_str(), "rule" | "template") && a.content.script.is_none(),
        "脚本请从原脚本修改"
    );
    Ok(a)
}
fn save(
    db: &Connection,
    prev: Option<&Asset>,
    name: String,
    content: Content,
    reason: String,
    preview: bool,
    source: Value,
) -> Result<Value> {
    ensure!(label(&reason), "需记录修改原因");
    let mut diff = vec![];
    if let Some(a) = prev {
        for (old, new) in a.content.slots.iter().zip(&content.slots) {
            if digest(old)? != digest(new)? {
                diff.push(json!({"key":old.key,"before":old,"after":new}));
            }
        }
        ensure!(digest(&a.content)? != digest(&content)?, "规则未变化");
    }
    if preview {
        return Ok(json!({"preview":true,"changes":diff,"slots":content.slots}));
    }
    let a = projected(
        db,
        Edit {
            id: prev.map(|v| v.id.clone()).unwrap_or_default(),
            base_revision: prev.map_or(0, |v| v.revision),
            kind: prev.map_or_else(|| "template".into(), |v| v.kind.clone()),
            name,
            content,
        },
    )?;
    let trace = json!({"reason":reason,"source":source,"changed":diff.iter().map(|v|&v["key"]).collect::<Vec<_>>()});
    store::put(db, TRACE, &format!("{}:{}", a.id, a.revision), &trace)?;
    Ok(json!({"asset":a,"trace":trace,"changes":diff,"pin":{"id":a.id,"revision":a.revision}}))
}
fn apply(db: &Connection, op: Op) -> Result<Value> {
    match op {
        Op::Sequence {
            request_id,
            name,
            product_id,
            release_ids,
        } => runs::sequence(db, request_id, name, product_id, release_ids),
        Op::Extract { name, reference } => {
            let r = reference::create(db, reference)?;
            let mut slots: Vec<Slot> = serde_json::from_value(r["slots"].clone())?;
            let len = slots.len();
            for (i, s) in slots.iter_mut().enumerate() {
                s.purpose = if i == 0 {
                    "开场"
                } else if i + 1 == len {
                    "收尾"
                } else {
                    "展示"
                }
                .into()
            }
            save(
                db,
                None,
                name,
                Content {
                    slots,
                    reference_id: r["referenceId"].as_str().context("缺少参考")?.into(),
                    ..Default::default()
                },
                "从参考提取切点".into(),
                false,
                r["facts"]["kind"].clone(),
            )
        }
        Op::Capture {
            name,
            slots,
            project_id,
        } => {
            ensure!(valid(&project_id), "工程编号无效");
            save(
                db,
                None,
                name,
                Content {
                    slots,
                    ..Default::default()
                },
                "主时间线保存".into(),
                false,
                json!({"projectId":project_id}),
            )
        }
        Op::History { id } => {
            let mut a: Asset = store::get(db, "creative_head_v1", &id)?;
            a.kind = assets::template_type(&a).to_owned();
            ensure!(
                matches!(a.kind.as_str(), "rule" | "template"),
                "请选择剪辑模板"
            );
            let mut versions = vec![];
            for revision in (1..=a.revision).rev() {
                let key = format!("{id}:{revision}");
                let v = get_version(
                    db,
                    &Pin {
                        id: id.clone(),
                        revision,
                    },
                )?;
                versions.push(json!({"revision":revision,"at":v.at,"sha256":v.sha256,"trace":optional::<Value>(db,TRACE,&key)?}));
            }
            Ok(json!({"asset":a,"versions":versions}))
        }
        Op::Patch {
            base,
            changes,
            reason,
            preview,
        } => {
            let a = current(db, &base)?;
            let mut c = a.content.clone();
            revise(&mut c.slots, changes)?;
            save(
                db,
                Some(&a),
                a.name.clone(),
                c,
                reason,
                preview,
                json!({"from":base}),
            )
        }
        Op::Restore {
            base,
            revision,
            reason,
        } => {
            let a = current(db, &base)?;
            ensure!(revision < base.revision, "请选择历史版本");
            let old = get_version(
                db,
                &Pin {
                    id: base.id,
                    revision,
                },
            )?;
            ensure!(old.content.script.is_none(), "请从原脚本恢复");
            for s in a.content.slots.iter().filter(|s| s.locked) {
                let prior = old
                    .content
                    .slots
                    .iter()
                    .find(|v| v.key == s.key)
                    .context("请先解锁")?;
                ensure!(digest(s)? == digest(prior)?, "请先解锁");
            }
            save(
                db,
                Some(&a),
                old.name,
                old.content,
                reason,
                false,
                json!({"restored":revision}),
            )
        }
    }
}
pub(super) async fn rules(State(app): State<Shared>, Json(op): Json<Op>) -> ApiResult<Json<Value>> {
    local()?;
    blocking(move || app.db.transaction(|db| apply(db, op).map(Json))).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preview_does_not_write_and_locked_anchor_survives_general_editor() -> Result<()> {
        let s = Store::open(Path::new(":memory:"))?;
        s.transaction(|db|{
            let first=apply(db,serde_json::from_value(json!({"action":"capture","projectId":"project","name":"film","slots":[
                {"key":"a","startTicks":0,"durationTicks":120000},
                {"key":"b","startTicks":130000,"durationTicks":120000}]}))?)?;
            let mut patch=json!({"action":"patch","base":first["pin"],"reason":"shorten","preview":true,"changes":[{"key":"a","durationTicks":60000}]});
            let diff=apply(db,serde_json::from_value(patch.clone())?)?;
            assert_eq!(diff["slots"][1]["startTicks"],70000);
            assert_eq!(current(db,&serde_json::from_value(first["pin"].clone())?)?.revision,1);
            patch["preview"]=json!(false);
            patch["changes"]=json!([{"key":"b","locked":true}]);
            let second=apply(db,serde_json::from_value(patch.clone())?)?;
            assert!(apply(db,serde_json::from_value(patch.clone())?).is_err());
            patch["base"]=second["pin"].clone();
            patch["changes"]=json!([{"key":"a","durationTicks":60000}]);
            assert!(apply(db,serde_json::from_value(patch)?).is_err());
            let mut next:Asset=serde_json::from_value(second["asset"].clone())?;
            next.content.slots[1].query="overwrite".into();
            assert!(assets::update(db,Edit{id:next.id,base_revision:2,kind:next.kind,name:next.name,content:next.content}).is_err());
            Ok(())
        })
    }

    #[test]
    fn unreadable_reference_creates_no_asset() -> Result<()> {
        let s = Store::open(Path::new(":memory:"))?;
        s.transaction(|db|{
            let request=serde_json::from_value(json!({"action":"extract","name":"missing","reference":{"draft":{"preview":"ignored"}}}))?;
            assert!(apply(db,request).is_err());
            assert!(store::list::<Value>(db,"creative_head_v1")?.is_empty());
            Ok(())
        })
    }
}
