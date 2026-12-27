use super::*;
const HEAD: &str = "creative_head_v1";
const SNAP: &str = "creative_revision_v1";
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Pin {
    pub id: String,
    pub revision: u64,
}
#[derive(Clone, Default, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub(super) struct Slot {
    pub key: String,
    pub start_ticks: i64,
    pub duration_ticks: i64,
    pub purpose: String,
    pub query: String,
    pub claim: String,
    pub caption: String,
    pub locked: bool,
}
pub(super) fn validate_slots(slots: &[Slot]) -> Result<()> {
    ensure!((1..=500).contains(&slots.len()), "请提供 1 到 500 个镜头");
    let mut keys = BTreeSet::new();
    let mut end = 0;
    for s in slots {
        ensure!(valid(&s.key) && keys.insert(&s.key), "镜头锚点重复或无效");
        ensure!(
            s.start_ticks >= end
                && s.start_ticks <= TICKS * 3600 * 8
                && s.duration_ticks >= TICKS / 120
                && s.duration_ticks <= TICKS * 3600,
            "主轨镜头重叠、过短或时间越界"
        );
        ensure!(
            [&s.query, &s.purpose, &s.claim, &s.caption]
                .iter()
                .all(|v| v.len() <= 2000),
            "镜头文案过长"
        );
        end = s.start_ticks + s.duration_ticks;
    }
    Ok(())
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Style {
    pub font: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub font_sha256: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub fallback: String,
    pub size: u32,
    pub color: String,
    pub y: i32,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Component {
    pub kind: String,
    pub parameter: String,
    #[serde(default)]
    pub source_ref: String,
    #[serde(default)]
    pub rendered_release_id: String,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Grant {
    pub asset_ref: String,
    pub scope: String,
    pub authorization_ref: String,
    pub expires_at: u64,
}
#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Derivation {
    pub pin: Pin,
    pub target: Value,
}
#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub(super) struct Content {
    pub notes: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<super::retarget::Scope>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub script: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub derivation: Option<Derivation>,
    pub reference_id: String,
    pub slots: Vec<Slot>,
    pub style: Option<Style>,
    pub component: Option<Component>,
    pub grant: Option<Grant>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub layers: Vec<layers::Layer>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Edit {
    #[serde(default)]
    pub id: String,
    pub base_revision: u64,
    pub name: String,
    pub kind: String,
    pub content: Content,
}
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(super) struct Asset {
    pub id: String,
    pub revision: u64,
    pub name: String,
    pub kind: String,
    pub content: Content,
    pub at: u64,
    pub sha256: String,
}
pub(super) fn get_version(db: &Connection, p: &Pin) -> Result<Asset> {
    ensure!(valid(&p.id) && p.revision > 0, "请固定资产编号和版本");
    store::get(db, SNAP, &format!("{}:{}", p.id, p.revision))
}
pub(super) fn update(db: &Connection, e: Edit) -> Result<Asset> {
    ensure!(e.content.script.is_none(), "请通过脚本投影保存脚本资产");
    ensure!(e.content.target.is_none(), "跨商品规则需经品牌迁移保存");
    projected(db, e)
}
pub(super) fn projected(db: &Connection, mut e: Edit) -> Result<Asset> {
    ensure!(
        label(&e.name) && e.content.notes.len() <= 10000,
        "缺少资产名或说明过长"
    );
    // Legacy clients call a fixed list of slots a rule. Store only templates from here on.
    if e.kind == "rule" {
        e.kind = "template".into();
    }
    let key = if e.id.is_empty() { id() } else { e.id };
    ensure!(valid(&key), "无效资产编号");
    ensure!(!key.starts_with("policy-"), "规则须经提炼或版本修订保存");
    let prev = optional::<Asset>(db, HEAD, &key)?;
    ensure!(
        prev.as_ref().map_or(0, |p| p.revision) == e.base_revision,
        "revision_conflict"
    );
    ensure!(
        prev.as_ref()
            .is_none_or(|p| p.kind == e.kind || (p.kind == "rule" && e.kind == "template")),
        "不能更改资产类型"
    );
    if let Some(previous) = &prev {
        for locked in previous.content.slots.iter().filter(|s| s.locked) {
            let mut next = e
                .content
                .slots
                .iter()
                .find(|s| s.key == locked.key)
                .context("请先解锁要删除的镜头")?
                .clone();
            next.locked = true;
            ensure!(
                digest(&next)? == digest(locked)?,
                "请先单独解锁镜头 {}",
                locked.key
            );
        }
        ensure!(
            previous.content.target == e.content.target,
            "不能去掉或替换已固定的商品约束"
        );
    }
    let c = &e.content;
    ensure!(
        usize::from(!c.slots.is_empty())
            + usize::from(c.style.is_some())
            + usize::from(c.component.is_some())
            + usize::from(c.grant.is_some())
            + usize::from(!c.layers.is_empty())
            == 1,
        "每种创作资产独立保存"
    );
    if let Some(d) = &c.derivation {
        ensure!(
            e.kind == "template" && c.reference_id.is_empty() && !c.slots.is_empty(),
            "脚本规则只绑定独立模板"
        );
        let source = editorial::read(db, &d.pin.id, d.pin.revision)?;
        let projection = crate::knowledge::execute(&json!({
            "action":"apply", "policy":source["asset"]["policy"], "target":d.target
        }))?;
        let plan = projection["shots"].as_array().context("规则结果缺少分镜")?;
        ensure!(
            plan.len() == c.slots.len()
                && c.slots
                    .iter()
                    .zip(plan)
                    .all(|(slot, item)| item["key"] == slot.key
                        && item["startTicks"] == slot.start_ticks
                        && item["durationTicks"] == slot.duration_ticks),
            "模板切点与规则版本不一致"
        );
    }
    if !c.reference_id.is_empty() {
        ensure!(
            matches!(e.kind.as_str(), "rule" | "template"),
            "该资产不支持参考工程"
        );
        let _: Value = store::get(db, reference::FACTS, &c.reference_id)?;
    }
    match e.kind.as_str() {
        "rule" | "template" => validate_slots(&c.slots)?,
        "tracks" => layers::validate(db, &c.layers)?,
        "style" => {
            let style = c.style.as_ref().context("缺少文字样式")?;
            if !style.font_sha256.is_empty() {
                extensions::check_font(db, style)?;
            }
            ensure!(
                label(&style.font)
                    && (6..=400).contains(&style.size)
                    && style.color.len() == 7
                    && style.color.starts_with('#')
                    && style.color[1..].bytes().all(|b| b.is_ascii_hexdigit())
                    && style.y.unsigned_abs() <= 8192,
                "文字样式无效"
            );
        }
        "component" => {
            let comp = c.component.as_ref().context("缺少组件描述")?;
            ensure!(
                valid(&comp.parameter) && matches!(comp.kind.as_str(), "text" | "price" | "layer"),
                "不支持该组件"
            );
            if comp.kind == "layer" {
                ensure!(
                    valid(&comp.source_ref) && valid(&comp.rendered_release_id),
                    "图层需保留组件源引用与已渲染素材版本"
                )
            }
        }
        "voice" | "rights" => {
            let grant = c.grant.as_ref().context("缺少授权信息")?;
            // A revocation closes this exact local grant. It cannot replace
            // the speaker, evidence or scope with a different expired grant.
            let revoking = e.kind == "voice"
                && grant.expires_at == 0
                && prev
                    .as_ref()
                    .and_then(|a| a.content.grant.as_ref())
                    .is_some_and(|old| {
                        old.expires_at > 0
                            && old.asset_ref == grant.asset_ref
                            && old.scope == grant.scope
                            && old.authorization_ref == grant.authorization_ref
                    });
            ensure!(
                valid(&grant.asset_ref)
                    && valid(&grant.authorization_ref)
                    && valid(&grant.scope)
                    && (grant.expires_at > now() || revoking),
                "请提供有效资产、授权记录编号、使用范围和到期时间，不要传入密钥"
            );
        }
        _ => anyhow::bail!("不支持的创作资产类型"),
    }
    let a = Asset {
        id: key,
        revision: e.base_revision + 1,
        at: now(),
        sha256: digest(&(&e.kind, &e.name, &e.content))?,
        name: e.name,
        kind: e.kind,
        content: e.content,
    };
    let snapshot = format!("{}:{}", a.id, a.revision);
    ensure!(
        optional::<Value>(db, SNAP, &snapshot)?.is_none(),
        "revision_conflict"
    );
    store::put(db, SNAP, &snapshot, &a)?;
    store::put(db, HEAD, &a.id, &a)?;
    Ok(a)
}
pub(super) fn template_type(a: &Asset) -> &str {
    if a.kind == "rule" {
        "template"
    } else {
        &a.kind
    }
}
pub(super) async fn list(State(app): State<Shared>) -> ApiResult<Json<Value>> {
    blocking(move||{
 let mut assets=app.db.list::<Asset>(HEAD)?;
 assets.sort_by_key(|a|std::cmp::Reverse(a.at));
 let items:Vec<_>=assets.iter().filter(|a|!a.id.starts_with("instance-")).map(|a|json!({"id":a.id,"revision":a.revision,"name":a.name,"kind":template_type(a),"at":a.at,"sha256":a.sha256,"slotCount":a.content.slots.len(),"referenceId":a.content.reference_id})).collect();
 Ok(Json(json!({"assets":items})))
 }).await
}
pub(super) async fn read(
    State(app): State<Shared>,
    ApiPath((key, revision)): ApiPath<(String, u64)>,
) -> ApiResult<Json<Value>> {
    blocking(move || {
        app.db.transaction(|db| {
            if key.starts_with("policy-") {
                return Ok(Json(super::editorial::read(db, &key, revision)?));
            }
            let mut a = get_version(db, &Pin { id: key, revision })?;
            a.kind = template_type(&a).to_owned();
            let reference = optional::<Value>(db, reference::FACTS, &a.content.reference_id)?;
            Ok(Json(json!({"asset":a,"reference":reference})))
        })
    })
    .await
}
pub(super) async fn write(
    State(app): State<Shared>,
    Json(req): Json<Edit>,
) -> ApiResult<Json<Asset>> {
    local()?;
    blocking(move || app.db.transaction(|db| Ok(Json(update(db, req)?)))).await
}
