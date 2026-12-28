//! A production review is a decision about an existing semantic revision.
//! Never use it as an alternative source of scene descriptions or business tags.
use super::*;

pub(super) const IMAGE: &str = "semantic_sheet_v1";
const SCREEN: &str = "semantic_screen_v1";

pub(super) fn cached(app: &App, path: &Path, key: &str) -> Result<Option<Vec<u8>>> {
    let expected = app
        .db
        .transaction(|db| optional::<String>(db, IMAGE, key))?;
    if let Some(expected) = expected
        && path
            .symlink_metadata()
            .is_ok_and(|m| m.is_file() && m.len() <= 4194304)
    {
        let bytes = fs::read(path)?;
        if format!("{:x}", Sha256::digest(&bytes)) == expected {
            return Ok(Some(bytes));
        }
    }
    Ok(None)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Check {
    semantic_revision: u64,
    shot_revision: u64,
    product_id: String,
    product_revision: u64,
    code: String,
    confidence: u8,
    mark: String,
    card_sha256: String,
    runs: Vec<(i64, String, String)>,
}
impl Check {
    fn validate(&self, ticks: i64) -> Result<()> {
        let cells = (ticks * 2 + TICKS - 1) / TICKS;
        ensure!(
            matches!(self.code.as_str(), "A" | "-" | "?")
                && self.confidence <= 100
                && matches!(self.mark.as_str(), "净" | "原字" | "录屏" | "片尾" | "存疑")
                && (1..=7200).contains(&cells),
            "无效的画面审核"
        );
        let mut prev = 0;
        let mut blocked = false;
        for (end, role, detail) in &self.runs {
            ensure!(
                *end > prev
                    && *end <= cells
                    && matches!(
                        role.as_str(),
                        "人物" | "场景" | "使用" | "制作" | "细节" | "成品" | "展示" | "避开"
                    )
                    && valid(detail)
                    && detail.chars().count() <= 85,
                "时序复核区间无效"
            );
            blocked |= role == "避开";
            prev = *end;
        }
        ensure!(
            prev == cells && (self.mark != "原字" || blocked),
            "时序复核未覆盖分镜或未排除原字"
        );
        Ok(())
    }
}

fn slot(t: &Shot, v: &Value) -> Result<String> {
    hash(&(&t.id, &v["key"], &v["revision"]))
}
pub(super) fn current(db: &Connection, t: &Shot, v: &Value) -> Result<Value> {
    Ok(optional::<Value>(db, SCREEN, &slot(t, v)?)?.unwrap_or(Value::Null))
}
fn commit(db: &Connection, shot: &str, k: &str, check: &Check) -> Result<Value> {
    let (_, t) = get_pair(db, shot, k)?;
    let v: Value = store::get(db, HEAD, k)?;
    ensure!(
        v["revision"] == check.semantic_revision,
        "revision_conflict"
    );
    let card: String = store::get(db, IMAGE, k)?;
    ensure!(check.card_sha256 == card, "语义证据图已变化");
    let product: Product = store::get(db, "product", &check.product_id)?;
    ensure!(product.revision == check.product_revision, "商品版本已变化");
    check.validate(t.end_ticks - t.start_ticks)?;
    let key = slot(&t, &v)?;
    let value = serde_json::to_value(check)?;
    if let Some(prev) = optional::<Value>(db, SCREEN, &key)? {
        // A publication advances the shot, but retrying the original evidence
        // is read-only. Accept only the original revision or its own release.
        ensure!(prev == value, "已有复核结论，不能覆盖");
        ensure!(
            t.revision == check.shot_revision
                || (!t.labels_need_review
                    && match t.status.as_str() {
                        "rendering" => t.revision == check.shot_revision + 1,
                        "publishing" => t.revision == check.shot_revision + 2,
                        "published" => t.revision == check.shot_revision + 3,
                        _ => false,
                    }),
            "revision_conflict"
        );
    } else {
        ensure!(t.revision == check.shot_revision, "revision_conflict");
        store::put(db, SCREEN, &key, &value)?;
    }
    Ok(value)
}

pub(crate) async fn save(
    State(app): State<Shared>,
    ApiPath((shot, k)): ApiPath<(String, String)>,
    Json(check): Json<Check>,
) -> ApiResult<Json<Value>> {
    ensure_api(!crate::edge::coordinator(), "仅本机复核")?;
    blocking(move || {
        Ok(Json(
            app.db.transaction(|db| commit(db, &shot, &k, &check))?,
        ))
    })
    .await
}

pub(in crate::service::understanding) fn verify(
    db: &Connection,
    t: &Shot,
    choice: &SkuReview,
    agent: &AgentEvidence,
) -> Result<()> {
    let src: Source = store::get(db, "source", &t.source_id)?;
    let k = key(&src, t)?;
    let v: Value = store::get(db, HEAD, &k)?;
    let check: Check = serde_json::from_value(current(db, t, &v)?)?;
    let image: String = store::get(db, IMAGE, &k)?;
    let product: Product = store::get(db, "product", &check.product_id)?;
    ensure!(
        agent.receipt_id == k
            && check.shot_revision + 1 == t.revision
            && v["atTicks"] == agent.at_ticks
            && v["reading"]["evidence"] == choice.evidence
            && image == agent.card_sha256
            && image == check.card_sha256
            && check.confidence == agent.confidence
            && check.semantic_revision == v["revision"]
            && matches!(check.mark.as_str(), "净" | "原字")
            && check.runs.iter().any(|x| x.1 != "避开")
            && product.revision == check.product_revision
            && match check.code.as_str() {
                "A" =>
                    choice.products.len() == 1
                        && choice.products[0].id == check.product_id
                        && !agent.neutral,
                "-" => agent.neutral,
                _ => false,
            },
        "分镜语义、商品或画面复核不一致"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn covers_all_cells_and_excludes_overlays() {
        let mut c = Check {
            semantic_revision: 1,
            shot_revision: 1,
            product_id: "sku".into(),
            product_revision: 1,
            code: "A".into(),
            confidence: 98,
            mark: "原字".into(),
            card_sha256: "a".repeat(64),
            runs: vec![(2, "展示".into(), "展示商品".into())],
        };
        assert!(c.validate(TICKS).is_err());
        c.runs.push((3, "避开".into(), "画面角标".into()));
        assert!(c.validate(TICKS + 1).is_ok());
        assert!(c.validate(2 * TICKS).is_err());
        c.runs[0].0 = 3;
        assert!(c.validate(TICKS + 1).is_err());
    }
}
