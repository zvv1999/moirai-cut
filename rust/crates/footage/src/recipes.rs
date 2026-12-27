//! Immutable material recipes and per-layer invalidation. No host path, remote URL
//! or browser script is needed to resolve a recipe. The renderer supplies bytes.
use crate::{
    domain::{Shot, Source, now},
    service::{ApiError, App, audit, manual_shot},
    store,
};
use anyhow::{Context, Result, ensure};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::get,
};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};

const KIND: &str = "material_recipe";
const VERSION: &str = "material_recipe_version";
mod visual;
type Response = Result<Json<Value>, ApiError>;

pub fn router() -> Router<Arc<App>> {
    Router::new()
        .route("/material-recipes", get(list).post(process))
        .route("/material-recipes/{id}", get(read))
        .route("/material-recipes/{id}/{revision}", get(history))
}
async fn list(State(app): State<Arc<App>>) -> Response {
    let rows=app.db.list::<Value>(KIND)?.into_iter().map(|r|json!({"id":r["id"],"revision":r["revision"],"kind":r["recipe"]["kind"],"product":r["recipe"]["product"],"sourceId":r["receipt"]["sourceId"],"updatedAt":r["updatedAt"]})).collect::<Vec<_>>();
    Ok(Json(json!({"items":rows})))
}
async fn read(State(app): State<Arc<App>>, Path(id): Path<String>) -> Response {
    Ok(Json(app.db.get(KIND, &id)?))
}
async fn history(State(app): State<Arc<App>>, Path((id, rev)): Path<(String, u64)>) -> Response {
    Ok(Json(app.db.get(VERSION, &format!("{id}:{rev}"))?))
}

fn valid_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}
fn sha(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}
fn digest(value: &Value) -> String {
    format!("{:x}", Sha256::digest(value.to_string().as_bytes()))
}
fn key<'a>(v: &'a Value, name: &str) -> Result<&'a str> {
    v[name]
        .as_str()
        .filter(|s| valid_id(s))
        .with_context(|| format!("{name} 无效"))
}
fn number(v: &Value, name: &str, min: u64, max: u64) -> Result<u64> {
    v[name]
        .as_u64()
        .filter(|n| (min..=max).contains(n))
        .with_context(|| format!("{name} 超出范围"))
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Receipt {
    sha256: String,
    #[serde(default)]
    source_id: Option<String>,
    #[serde(default)]
    shot_id: Option<String>,
    #[serde(default)]
    evidence: Value,
}

fn compile(recipe: &Value, previous: &Value) -> Result<Value> {
    let kind = key(recipe, "kind")?;
    ensure!(
        matches!(
            kind,
            "video" | "still" | "component" | "page" | "recording" | "visual"
        ),
        "未知素材类型"
    );
    for field in ["origin", "rightsRef", "product"] {
        ensure!(
            recipe[field]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty() && s.len() <= 1000),
            "{field} 不可为空"
        );
    }
    let fps = number(recipe, "fps", 1, 60)?;
    let width = number(recipe, "width", 16, 4096)?;
    let height = number(recipe, "height", 16, 4096)?;
    ensure!(
        width % 2 == 0 && height % 2 == 0 && width * height <= 9_000_000,
        "画布宽高需为偶数，最多 900 万像素"
    );
    let duration = number(recipe, "frames", 1, 60 * fps)?;
    if !previous.is_null() {
        ensure!(
            previous["recipe"]["kind"] == kind,
            "不能改变已有配方的媒体类型"
        );
    }
    let mut sources = BTreeMap::new();
    let inputs = recipe["inputs"].as_array().context("需要来源指纹")?;
    ensure!(inputs.len() <= 32, "来源过多");
    for input in inputs {
        let id = key(input, "id")?;
        let hash = input["sha256"]
            .as_str()
            .filter(|s| sha(s))
            .context("来源指纹无效")?;
        ensure!(sources.insert(id, hash).is_none(), "重复的来源");
    }
    let layers = recipe["layers"].as_array().context("缺少图层列表")?;
    if kind == "visual" {
        ensure!(layers.is_empty(), "画面配方请使用镜头与字幕");
        return visual::plan(recipe, &sources, width, height, duration);
    }
    if matches!(kind, "video" | "recording" | "page") {
        ensure!(
            inputs.len() == 1 && layers.is_empty(),
            "录像、原片与网页仅使用一个来源"
        );
    } else {
        ensure!((1..=24).contains(&layers.len()), "需要 1 至 24 个图层");
    }
    let mut seen = BTreeSet::new();
    let mut effective = vec![];
    let mut caption_layers = vec![];
    let mut changed = vec![];
    let mut previous_keys = BTreeMap::new();
    if let Some(old) = previous["plan"]["layers"].as_array() {
        for layer in old {
            previous_keys.insert(key(layer, "id")?, &layer["cacheKey"]);
        }
    }
    for layer in layers {
        let id = key(layer, "id")?;
        ensure!(seen.insert(id), "重复的图层 ID");
        let mut params = recipe["shared"]
            .as_object()
            .context("共享参数无效")?
            .clone();
        params.extend(layer["params"].as_object().context("图层参数无效")?.clone());
        let mut p = Value::Object(params);
        let style = key(layer, "type")?;
        let image = style == "image";
        ensure!(
            image
                || (kind == "component"
                    && matches!(
                        style,
                        "price" | "outro" | "ranking" | "comment" | "emoji" | "label"
                    )),
            "不支持的图层类型"
        );
        // Text-only master edits must never invalidate an image-only instance.
        let src = if image {
            p.as_object_mut().unwrap().retain(|k, _| {
                matches!(
                    k.as_str(),
                    "input" | "fit" | "opacity" | "rotation" | "flip"
                )
            });
            Some(
                *sources
                    .get(key(&p, "input")?)
                    .context("图层引用的图片不存在")?,
            )
        } else {
            p.as_object_mut().unwrap().retain(|k, _| {
                matches!(
                    k.as_str(),
                    "text"
                        | "color"
                        | "background"
                        | "font"
                        | "fontSize"
                        | "opacity"
                        | "price"
                        | "rank"
                )
            });
            if style != "price" {
                p.as_object_mut().unwrap().remove("price");
            }
            if style != "ranking" {
                p.as_object_mut().unwrap().remove("rank");
            }
            ensure!(
                p["text"]
                    .as_str()
                    .is_some_and(|t| !t.trim().is_empty() && t.len() <= 2000),
                "缺少组件文案"
            );
            None
        };
        let x = number(layer, "x", 0, width - 1)?;
        let y = number(layer, "y", 0, height - 1)?;
        let w = number(layer, "width", 1, width - x)?;
        let h = number(layer, "height", 1, height - y)?;
        let start = number(layer, "startFrame", 0, duration - 1)?;
        let end = layer
            .get("endFrame")
            .map(|_| number(layer, "endFrame", start + 1, duration))
            .transpose()?
            .unwrap_or(duration);
        let motion = key(layer, "motion")?;
        ensure!(matches!(motion, "none" | "fade" | "rise"), "未知动效");
        if kind == "still" {
            ensure!(
                start == 0 && end == duration && motion == "none",
                "静帧不支持分时，请使用组件模式"
            );
        }
        let signature = digest(&json!(["moirai-raster-v1", style, p, w, h, src]));
        let mut entry = json!({"id":id,"type":style,"params":p,"width":w,"height":h,"x":x,"y":y,"motion":motion,"startFrame":start,"endFrame":end,"cacheKey":signature});
        if !image {
            let label = p["text"].as_str().context("缺少组件文案")?;
            let display = match style {
                "price" if p["price"].is_string() => {
                    format!("{}  {}", label, p["price"].as_str().unwrap_or_default())
                }
                "ranking" => format!("{}. {}", p["rank"].as_u64().unwrap_or(1), label),
                _ => label.to_string(),
            };
            let tick = |f: u64| (f * 120000 + fps / 2) / fps;
            entry["display"] = json!(display);
            caption_layers.push(json!({"kind":"caption","text":display,"startTicks":tick(start),"durationTicks":tick(end)-tick(start)}));
        }
        if previous_keys.remove(id) != Some(&entry["cacheKey"]) {
            changed.push(id);
        }
        effective.push(entry);
    }
    let previous = previous["plan"]["layers"].as_array();
    let timing_or_order_changed = previous.is_none_or(|old| {
        old.len() != effective.len()
            || old.iter().zip(&effective).any(|(a, b)| {
                ["id", "startFrame", "endFrame", "motion", "x", "y"]
                    .iter()
                    .any(|&k| a[k] != b[k])
            })
    });
    Ok(json!({
        "layers":effective,
        "captionLayers":caption_layers,
        "changedLayers":changed,
        "removedLayers":previous_keys.keys().collect::<Vec<_>>(),
        "layoutOrTimingChanged":timing_or_order_changed,
        "fingerprint":digest(recipe),
        "export":{
            "editableInMoirai":["recipe","shared","layers","timing"],
            "editableInJianying":["clip position","duration","audio track if present"],
            "bakedInJianying":if layers.is_empty(){vec!["normalized video"]}else{vec!["style","composite pixels","motion"]},
            "layers":effective.iter().map(|l|{
                let image=l["type"]=="image";
                let rendered=image || l["motion"]!="none" || l["params"]["opacity"].as_f64().unwrap_or(1.)!=1.;
                json!({"layerId":l["id"],"type":l["type"],"renderedFile":"baked",
                    "textTracks":if image{"excluded"}else{"editable"},
                    "jianyingAfterTextBinding":if image{"excluded"}else if rendered{"baked"}else{"editable text"},
                    "animation":l["motion"], "cssGeometry":"rendered file only"})
            }).collect::<Vec<_>>()
        }
    }))
}
fn process_recipe(db: &Connection, body: &Value) -> Result<Value> {
    let id = key(body, "id")?;
    let previous = match store::get::<Value>(db, KIND, id) {
        Ok(p) => p,
        Err(e)
            if matches!(
                e.downcast_ref::<rusqlite::Error>(),
                Some(rusqlite::Error::QueryReturnedNoRows)
            ) =>
        {
            Value::Null
        }
        Err(e) => return Err(e),
    };
    let rev = previous["revision"].as_u64().unwrap_or(0);
    let recipe = &body["recipe"];
    let plan = compile(recipe, &previous)?;
    if body["action"] == "plan" {
        return Ok(
            json!({"id":id,"revision":rev,"plan":plan,"previousReceipt":previous["receipt"]}),
        );
    }
    ensure!(body["action"] == "record", "操作无效");
    ensure!(
        body["baseRevision"].as_u64() == Some(rev),
        "revision_conflict"
    );
    let mut receipt: Receipt = serde_json::from_value(body["receipt"].clone())?;
    ensure!(sha(&receipt.sha256), "缺少输出校验值");
    if let Some(source_id) = &receipt.source_id {
        let source: Source = store::get(db, "source", source_id)?;
        ensure!(
            source.status != "deleted" && source.sha256 == receipt.sha256,
            "成品与原片指纹不一致"
        );
        if receipt.shot_id.is_none() && body["createDraft"] == true {
            ensure!(
                source.status == "review" && source.batch == "素材加工",
                "仅限刚导入的素材加工原片"
            );
            ensure!(
                !store::list::<Shot>(db, "shot")?
                    .iter()
                    .any(|s| s.source_id == source.id),
                "该原片已有分镜"
            );
            let mut shot = manual_shot(&source);
            shot.model_id = "moirai-material".into();
            shot.input_mode = "recipe".into();
            shot.name = format!("{} · {} v{}", source.product, id, rev + 1);
            shot.evidence = format!("由素材配方 {} v{} 生成，待审核", id, rev + 1);
            audit(db, &shot, "material_recipe")?;
            store::put(db, "shot", &shot.id, &shot)?;
            receipt.shot_id = Some(shot.id);
        }
    }
    if let Some(shot_id) = &receipt.shot_id {
        let shot: Shot = store::get(db, "shot", shot_id)?;
        ensure!(
            Some(&shot.source_id) == receipt.source_id.as_ref(),
            "分镜与原片不一致"
        );
    }
    for input in recipe["inputs"].as_array().unwrap() {
        if let Some(source_id) = input["sourceId"].as_str() {
            let source: Source = store::get(db, "source", source_id)?;
            ensure!(
                source.status != "deleted" && source.sha256 == input["sha256"],
                "来源已变化"
            );
        }
    }
    let result = json!({"id":id,"recipe":recipe,"plan":plan,"revision":rev+1,"receipt":receipt,"updatedAt":now()});
    store::put(db, VERSION, &format!("{id}:{}", rev + 1), &result)?;
    store::put(db, KIND, id, &result)?;
    Ok(result)
}

async fn process(State(app): State<Arc<App>>, Json(body): Json<Value>) -> Response {
    Ok(Json(app.db.transaction(|db| {
        if body["action"] == "regions" {
            assess(&body)
        } else {
            process_recipe(db, &body)
        }
    })?))
}

#[derive(Deserialize, Serialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
struct BoxPx {
    x_px: f64,
    y_px: f64,
    width_px: f64,
    height_px: f64,
}
impl BoxPx {
    fn clipped(self, o: Self) -> Self {
        let x = self.x_px.max(o.x_px);
        let y = self.y_px.max(o.y_px);
        Self {
            x_px: x,
            y_px: y,
            width_px: ((self.x_px + self.width_px).min(o.x_px + o.width_px) - x).max(0.),
            height_px: ((self.y_px + self.height_px).min(o.y_px + o.height_px) - y).max(0.),
        }
    }
    fn overlap(self, o: Self) -> f64 {
        let overlap = self.clipped(o);
        overlap.width_px * overlap.height_px
    }
}
fn assess(body: &Value) -> Result<Value> {
    let fps = number(body, "fps", 1, 120)? as f64;
    let start = number(body, "sourceStartTicks", 0, u32::MAX as u64 * 100)?;
    let target = number(body, "targetStartTicks", 0, u32::MAX as u64 * 100)?;
    let speed = body["speed"]
        .as_f64()
        .filter(|s| (0.05..=20.).contains(s))
        .context("变速无效")?;
    let mut rows = Vec::new();
    for view in body["views"].as_array().context("缺少画幅")? {
        let canvas: BoxPx = serde_json::from_value(view["canvas"].clone())?;
        let content =
            serde_json::from_value::<Option<BoxPx>>(view["content"].clone())?.unwrap_or(canvas);
        let visible_area = canvas.clipped(content);
        let safe = body["margin"]
            .as_f64()
            .filter(|s| (0.0..=0.4).contains(s))
            .context("安全边距无效")?;
        let safe_area = BoxPx {
            x_px: canvas.width_px * safe,
            y_px: canvas.height_px * safe,
            width_px: canvas.width_px * (1. - 2. * safe),
            height_px: canvas.height_px * (1. - 2. * safe),
        };
        let bands = [("bottom", 0.78), ("top", 0.08), ("middle", 0.44)].map(|(name, y)| {
            (
                name,
                BoxPx {
                    x_px: canvas.width_px * 0.08,
                    y_px: canvas.height_px * y,
                    width_px: canvas.width_px * 0.84,
                    height_px: canvas.height_px * 0.14,
                },
            )
        });
        for sample in view["samples"].as_array().context("缺少投影")? {
            let at = number(sample, "sourceTicks", start, u32::MAX as u64 * 100)?;
            let tick = target + ((at - start) as f64 / speed).round() as u64;
            let mut boxes = vec![];
            let mut unknown = false;
            let mut regions = vec![];
            for reg in sample["regions"].as_array().context("缺少主体")? {
                let id = key(reg, "id")?;
                let Some(rect) = serde_json::from_value::<Option<BoxPx>>(reg["box"].clone())?
                else {
                    unknown = true;
                    regions.push(json!({"id":id,"state":"unknown","visible":null}));
                    continue;
                };
                let area = rect.width_px * rect.height_px;
                ensure!(
                    rect.width_px > 0. && rect.height_px > 0. && area.is_finite(),
                    "主体框无效"
                );
                let visible = (visible_area.overlap(rect) / area).clamp(0., 1.);
                let state = if visible < 0.999999 {
                    "cropped"
                } else if safe_area.overlap(rect) / area < 0.999999 {
                    "edge"
                } else {
                    "safe"
                };
                let clipped = visible_area.clipped(rect);
                if visible > 0. {
                    boxes.push(clipped);
                }
                regions.push(json!({"id":id,"box":rect,"state":state,"visible":visible,"blockedBands":bands.iter().filter(|(_,r)|clipped.overlap(*r)>0.).map(|(n,_)|n).collect::<Vec<_>>()}));
            }
            let subtitle = if unknown || boxes.is_empty() {
                None
            } else {
                bands
                    .iter()
                    .find(|(_, r)| boxes.iter().all(|b| b.overlap(*r) == 0.))
            };
            rows.push(json!({"canvas":canvas,"sourceTicks":at,"targetTicks":tick,"frame":(tick as f64*fps/120000.).round() as u64,"regions":regions,"suggestedSubtitle":subtitle.map(|(name,r)|json!({"position":name,"rect":r}))}));
        }
    }
    Ok(json!({"samples":rows,"observedFramesOnly":true}))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn shared_parameter_edits_only_invalidate_inheriting_layers() -> Result<()> {
        let mut recipe = json!({"kind":"component","fps":30,"frames":60,"width":640,"height":360,"origin":"demo","rightsRef":"test","product":"sku","inputs":[],"shared":{"text":"T","price":"10"},"layers":[]});
        for (id, p) in [("A", json!({})), ("B", json!({"price":"20"}))] {
            recipe["layers"].as_array_mut().unwrap().push(json!({"id":id,"type":"price","params":p,"x":0,"y":0,"width":100,"height":100,"startFrame":0,"motion":"none"}));
        }
        let db = store::Store::open(std::path::Path::new(":memory:"))?;
        let mut body = json!({"action":"record","baseRevision":0,"id":"card","recipe":recipe,"receipt":{"sha256":"a".repeat(64)}});
        let save = |input: &Value| db.transaction(|conn| process_recipe(conn, input));
        let a = save(&body)?;
        assert!(save(&body).is_err());
        body["baseRevision"] = json!(1);
        body["recipe"]["shared"]["price"] = json!("30");
        let b = save(&body)?;
        assert_eq!(b["plan"]["changedLayers"], json!(["A"]));
        assert_eq!(b["plan"]["layers"][1], a["plan"]["layers"][1]);
        assert_eq!(db.get::<Value>(VERSION, "card:1")?, a);
        body["recipe"]["layers"][0]["endFrame"] = json!(61);
        assert!(compile(&body["recipe"], &b).is_err());
        Ok(())
    }
    #[test]
    fn sample_time_avoidance_and_unknown_are_explicit() -> Result<()> {
        let rows = assess(
            &json!({"fps":30,"sourceStartTicks":120000,"targetStartTicks":0,"speed":2,"margin":0.05,"views":[{"canvas":{"xPx":0,"yPx":0,"widthPx":100,"heightPx":100},"samples":[{"sourceTicks":240000,"regions":[{"id":"p","box":{"xPx":-10,"yPx":80,"widthPx":50,"heightPx":10}}]},{"sourceTicks":320000,"regions":[{"id":"p","box":null}]}]}]}),
        )?;
        let a = &rows["samples"][0];
        assert_eq!(a["frame"], 15);
        assert_eq!(a["regions"][0]["visible"], 0.8);
        assert_eq!(a["suggestedSubtitle"]["position"], "top");
        assert!(rows["samples"][1]["suggestedSubtitle"].is_null());
        Ok(())
    }
}
