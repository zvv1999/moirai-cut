//! The renderer projects protected subject regions and measures wrapped type.
//! Keep one fixed placement across all cuts covered by the same speech cue.
use super::{BoxPx, digest, key, number};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub(super) fn plan(
    recipe: &Value,
    sources: &BTreeMap<&str, &str>,
    width: u64,
    height: u64,
    duration: u64,
) -> Result<Value> {
    let visual = &recipe["visual"];
    let shots = visual["shots"].as_array().context("缺少镜头")?;
    let cues = visual["captions"].as_array().context("缺少字幕清单")?;
    ensure!(
        (1..=32).contains(&shots.len()) && cues.len() <= 128,
        "镜头或字幕数越界"
    );
    if !cues.is_empty() || visual["soundtrack"].is_string() {
        ensure!(
            sources.contains_key(key(visual, "soundtrack")?),
            "请指定口播原片"
        );
    }
    let mapping = &recipe["projection"];
    let frames = mapping["frames"].as_array().context("缺少投影")?;
    let layout = mapping["captions"].as_array().context("缺少排字测量")?;
    ensure!(
        frames.len() as u64 == duration && layout.len() == cues.len(),
        "投影与配方不一致"
    );
    let canvas = BoxPx {
        x_px: 0.,
        y_px: 0.,
        width_px: width as f64,
        height_px: height as f64,
    };
    let mut protected = Vec::new();
    let mut outliers = Vec::new();
    let mut offset = 0;
    for (n, shot) in shots.iter().enumerate() {
        let input = key(shot, "input")?;
        ensure!(sources.contains_key(input), "镜头 {n} 缺少来源 {input}");
        let end = offset + number(shot, "frames", 1, duration)? as usize;
        ensure!(end <= frames.len(), "镜头 {n} 超出时间线");
        for (i, frame) in frames[offset..end].iter().enumerate() {
            let f = offset + i;
            let mut regions = Vec::new();
            for item in frame["regions"].as_array().context("缺少商品区域")? {
                let b: BoxPx = serde_json::from_value(item["box"].clone())?;
                let area = b.width_px * b.height_px;
                ensure!(
                    b.width_px > 0. && b.height_px > 0. && area.is_finite(),
                    "第 {f} 帧商品框无效"
                );
                let visible = (canvas.overlap(b) / area).clamp(0., 1.);
                if visible < 0.999999 && outliers.len() < 100 {
                    outliers.push(json!({"frame":f,"input":input,"shot":n,"sourceFrame":frame["sourceFrame"],"region":item["id"],"visible":visible}));
                }
                regions.push(b);
            }
            protected.push(regions);
        }
        offset = end;
    }
    ensure!(offset == frames.len(), "镜头总长不足");
    let mut placed = vec![];
    let mut last = 0;
    for (cue, measured) in cues.iter().zip(layout) {
        let id = key(cue, "key")?;
        ensure!(measured["key"] == id, "字幕编号与词稿不一致");
        let from = number(measured, "startFrame", last, duration)?;
        let to = number(measured, "endFrameExclusive", from + 1, duration)?;
        last = to;
        let w = number(measured, "width", 1, width)?;
        let h = number(measured, "height", 1, height)?;
        let gap = (height / 60).max(2);
        let left = (width - w) / 2;
        let active = &protected[from as usize..to as usize];
        for (i, regions) in active.iter().enumerate() {
            ensure!(
                !regions.is_empty(),
                "字幕 {id} 第 {} 帧缺少包装观测，未确认避让",
                from + i as u64
            );
        }
        ensure!(h + 2 * gap <= height, "字幕 {id} 高度超出安全区");
        let bottom = height - gap - h;
        // All legal intervals have an endpoint next to the screen or a subject.
        let mut candidates = vec![bottom, gap];
        for b in active.iter().flatten() {
            candidates.push((b.y_px - h as f64 - gap as f64).floor().max(0.) as u64);
            candidates.push((b.y_px + b.height_px + gap as f64).ceil().max(0.) as u64);
        }
        candidates.sort_unstable();
        candidates.dedup();
        let top = candidates
            .into_iter()
            .rev()
            .filter(|y| (gap..=bottom).contains(y))
            .find(|&y| {
                let r = BoxPx {
                    x_px: left as f64 - gap as f64,
                    y_px: (y - gap) as f64,
                    width_px: (w + 2 * gap) as f64,
                    height_px: (h + 2 * gap) as f64,
                };
                active.iter().flatten().all(|b| r.overlap(*b) == 0.)
            })
            .with_context(|| {
                format!("字幕 {id} 第 {from}..{to} 帧无连续安全位置，请调整字号、构图或拆句")
            })?;
        let mut row = measured.clone();
        row["left"] = json!(left);
        row["top"] = json!(top);
        placed.push(row);
    }
    Ok(
        json!({"fingerprint":digest(recipe),"layers":[],"captions":placed,"cropped":outliers,
            "sourceTime":mapping["maps"],"export":{
            "editableInMoirai":["shots","motion","action points","captions","word timing","protected regions"],
            "editableInJianying":["clip timing","clip position","audio gain if present"],
            "bakedInJianying":["reframing","time map","caption layout","word emphasis"],
            "alphaOverlay":!cues.is_empty()
        }}),
    )
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phrase_requires_one_safe_position_across_both_shots() -> Result<()> {
        let source = BTreeMap::from([("A", "a"), ("B", "b")]);
        let mut recipe = json!({
            "visual":{"soundtrack":"A","shots":[{"input":"A","frames":1},{"input":"B","frames":1}],"captions":[{"key":"phrase"}]},
            "projection":{
                "frames":[
                    {"sourceFrame":3,"regions":[{"id":"box","box":{"xPx":40,"yPx":55,"widthPx":30,"heightPx":45}}]},
                    {"sourceFrame":8,"regions":[{"id":"box","box":{"xPx":40,"yPx":25,"widthPx":30,"heightPx":45}}]}
                ],
                "captions":[{"key":"phrase","startFrame":0,"endFrameExclusive":2,"width":80,"height":20}]
            }
        });
        let result = plan(&recipe, &source, 100, 100, 2)?;
        assert_eq!(result["captions"][0]["top"], 3);
        recipe["projection"]["frames"][1]["regions"][0]["box"]["yPx"] = json!(10);
        assert!(plan(&recipe, &source, 100, 100, 2).is_err());
        recipe["projection"]["frames"][1]["regions"] = json!([]);
        assert!(plan(&recipe, &source, 100, 100, 2).is_err());
        Ok(())
    }
}
