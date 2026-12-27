//! Copy structural timing only. Never transport an old release, claim, price,
//! authorization, free-form notes or speech into another product.
use super::*;
use assets::{Pin, Slot};

#[derive(Deserialize, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Scope {
    brand: Pin,
    product_id: String,
    product_revision: u64,
    reusable: Vec<Pin>,
}
impl Scope {
    pub(super) fn check(&self, db: &Connection, product: &str, assets: &[Pin]) -> Result<()> {
        ensure!(self.product_id == product, "当前规则不属于指定商品");
        let sku: Product = store::get(db, "product", product)?;
        ensure!(
            sku.revision == self.product_revision,
            "商品定义已更新，需要重新核对"
        );
        for pin in &self.reusable {
            ensure!(assets.contains(pin), "品牌样式或组件版本缺失");
        }
        Ok(())
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Line {
    key: String,
    query: String,
    #[serde(default)]
    caption: String,
    #[serde(default)]
    claim: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Request {
    name: String,
    brand: Pin,
    product_id: String,
    product_revision: u64,
    #[serde(default)]
    reusable: Vec<Pin>,
    lines: Vec<Line>,
    #[serde(default)]
    save: bool,
}
fn project(db: &Connection, q: Request) -> Result<Value> {
    ensure!(
        valid(&q.product_id) && q.product_revision > 0 && label(&q.name),
        "缺商品、商品版本或规则名"
    );
    let source = assets::get_version(db, &q.brand)?;
    ensure!(source.kind == "template", "请使用已保存的品牌模板");
    let template = source.content.slots;
    ensure!(
        !template.is_empty() && template.len() == q.lines.len(),
        "应为每个槽位提供新选镜意图"
    );
    let mut slots = Vec::new();
    let mut required = BTreeSet::new();
    let mut unique = BTreeSet::new();
    for pin in &q.reusable {
        ensure!(unique.insert(&pin.id), "不能多次引用同一组件");
        let a = assets::get_version(db, pin)?;
        match a.kind.as_str() {
            "style" => {}
            "component" => {
                let c = a.content.component.context("缺少组件")?;
                ensure!(
                    matches!(c.kind.as_str(), "price" | "text")
                        && c.rendered_release_id.is_empty()
                        && c.source_ref.is_empty(),
                    "只允许无素材引用的参数化文字或价格组件"
                );
                required.insert(c.parameter);
            }
            _ => anyhow::bail!("请为新商品重新绑定声音、媒体和授权"),
        }
    }
    let last = template.len() - 1;
    for (n, (old, new)) in template.iter().zip(q.lines).enumerate() {
        ensure!(
            old.key == new.key && label(&new.query),
            "镜头编号或新意图不匹配"
        );
        let purpose = match old.purpose.as_str() {
            "开场" | "展示" | "过程" | "证明" | "收尾" | "过渡" => old.purpose.as_str(),
            _ if n == 0 => "开场",
            _ if n == last => "收尾",
            _ => "展示",
        };
        slots.push(Slot {
            key: old.key.clone(),
            purpose: purpose.into(),
            start_ticks: old.start_ticks,
            duration_ticks: old.duration_ticks,
            claim: new.claim,
            query: new.query,
            caption: new.caption,
            locked: false,
        });
    }
    assets::validate_slots(&slots)?;
    let scope = Scope {
        brand: q.brand,
        product_id: q.product_id,
        product_revision: q.product_revision,
        reusable: q.reusable,
    };
    scope.check(db, &scope.product_id, &scope.reusable)?;
    let content = assets::Content {
        target: Some(scope.clone()),
        slots,
        ..Default::default()
    };
    let mut response = json!({"target":scope,"slots":content.slots,"requireParameters":required,
        "needsFresh":["speech","rights","sourceMedia","price","claims"],"saved":false});
    if q.save {
        let key = format!("target-{}", &digest(&(&q.name, &content))?[..28]);
        let saved = match optional::<assets::Asset>(db, "creative_head_v1", &key)? {
            Some(a)
                if matches!(a.kind.as_str(), "rule" | "template")
                    && digest(&a.content)? == digest(&content)? =>
            {
                a
            }
            Some(_) => anyhow::bail!("目标规则已被修改"),
            None => assets::projected(
                db,
                assets::Edit {
                    id: key,
                    name: q.name,
                    kind: "template".into(),
                    base_revision: 0,
                    content,
                },
            )?,
        };
        response["pin"] = json!({"id":saved.id,"revision":saved.revision});
        response["saved"] = json!(true);
    }
    Ok(response)
}

pub(super) async fn plan(
    State(app): State<Shared>,
    Json(q): Json<Request>,
) -> ApiResult<Json<Value>> {
    local()?;
    blocking(move || app.db.transaction(|db| project(db, q).map(Json))).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn transfer_rebuilds_claims_and_fences_new_product_and_price() -> Result<()> {
        let store = Store::open(Path::new(":memory:"))?;
        store.transaction(|db|{
            let mut product:Product=serde_json::from_value(json!({"id":"newsku","revision":3,"alias":"新品","images":[]}))?;
            store::put(db,"product",&product.id,&product)?;
            assets::update(db,serde_json::from_value(json!({"id":"master","name":"品牌","kind":"template","baseRevision":0,"content":{"notes":"旧口播","slots":[
                {"key":"s1","startTicks":0,"durationTicks":144000,"claim":"旧功效","query":"旧商品","caption":"旧价格","locked":true,"purpose":"旧卖点"}
            ]}}))?)?;
            assets::update(db,serde_json::from_value(json!({"id":"price","name":"动态价","kind":"component","baseRevision":0,"content":{"component":{"kind":"price","parameter":"offer"}}}))?)?;
            let q=json!({"name":"新版","productId":"newsku","productRevision":3,"brand":{"id":"master","revision":1},
                 "reusable":[{"id":"price","revision":1}],"lines":[{"key":"s1","query":"新包装"}]});
            let mut input=q.clone();
            let preview=project(db,serde_json::from_value(q)?)?;
            assert_eq!(preview["saved"],false);
            assert_eq!(preview["slots"][0]["durationTicks"],144000);
            assert_eq!(preview["slots"][0]["locked"],false);
            assert_eq!(preview["requireParameters"],json!(["offer"]));
            assert!(!preview.to_string().contains("旧"));
            input["save"]=json!(true);
            let result=project(db,serde_json::from_value(input.clone())?)?;
            assert_eq!(result,project(db,serde_json::from_value(input.clone())?)?);
            let asset=assets::get_version(db,&serde_json::from_value(result["pin"].clone())?)?;
            let target=asset.content.target.unwrap();
            assert!(target.check(db,"other",&target.reusable).is_err());
            assert!(target.check(db,"newsku",&[]).is_err());
            target.check(db,"newsku",&target.reusable)?;
            product.revision+=1;
            store::put(db,"product",&product.id,&product)?;
            assert!(target.check(db,"newsku",&target.reusable).is_err());
            assert!(project(db,serde_json::from_value(input)?).is_err());
            Ok(())
        })
    }
}
