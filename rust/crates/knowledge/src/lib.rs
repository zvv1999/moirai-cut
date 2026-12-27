//! Portable editing policy. No service, database, media paths or model access.
//! Evidence, a fixed edit and a transferable policy have different schemas.
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
mod inspect;
mod plan;
mod select;
#[cfg(test)]
mod tests;

pub const FORMAT: &str = "moirai.edit-policy@1";
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Phase {
    role: String,
    intent: String,
    visual: String,
    framing: String,
    share: f64,
    seconds_per_cut: f64,
    emphasis: f64,
    effect_rate: f64,
    min_beats: usize,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Policy {
    format: String,
    phases: Vec<Phase>,
    samples: usize,
    caption_chars: usize,
    caption_coverage: f64,
    narration: bool,
    effects: bool,
    distinct_sources: bool,
    pace: f64,
}
fn short(s: &str) -> bool {
    !s.trim().is_empty() && s.chars().count() <= 180 && !s.chars().any(char::is_control)
}
fn round(v: f64) -> f64 {
    (v * 10000.).round() / 10000.
}
fn median(mut v: Vec<f64>) -> f64 {
    v.sort_by(f64::total_cmp);
    (v[v.len() / 2] + v[(v.len() - 1) / 2]) * 0.5
}
fn valid(p: &Policy) -> Result<()> {
    ensure!(
        p.format == FORMAT && (1..=32).contains(&p.samples) && (1..=32).contains(&p.phases.len()),
        "规则版本或段落数量无效"
    );
    ensure!(
        (0.4..=2.5).contains(&p.pace)
            && (1..=100).contains(&p.caption_chars)
            && (0.0..=1.).contains(&p.caption_coverage),
        "节奏或字幕参数无效"
    );
    let mut seen = BTreeSet::new();
    for s in &p.phases {
        ensure!(
            short(&s.role)
                && short(&s.intent)
                && short(&s.visual)
                && short(&s.framing)
                && seen.insert(&s.role),
            "段落名必须唯一，需填写目的、选镜依据和景别"
        );
        ensure!(
            (0.0001..=1.).contains(&s.share)
                && (0.1..=120.).contains(&s.seconds_per_cut)
                && (0.0..=1.).contains(&s.emphasis)
                && (0.0..=1.).contains(&s.effect_rate)
                && (1..=16).contains(&s.min_beats),
            "段落权重、剪辑密度或强调比例越界"
        );
    }
    ensure!(
        (p.phases.iter().map(|p| p.share).sum::<f64>() - 1.).abs() < 0.003,
        "段落总权重不为一"
    );
    Ok(())
}
pub fn validate(v: &Value) -> Result<()> {
    valid(&serde_json::from_value(v.clone())?)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Change {
    role: String,
    pace: Option<f64>,
    weight: Option<f64>,
    min_beats: Option<usize>,
    visual: Option<String>,
    framing: Option<String>,
    intent: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Patch {
    pace: Option<f64>,
    caption_chars: Option<usize>,
    distinct_sources: Option<bool>,
    narration: Option<bool>,
    effects: Option<bool>,
    #[serde(default)]
    phases: Vec<Change>,
}
fn tune(mut p: Policy, raw: &Value) -> Result<Value> {
    let before = serde_json::to_value(&p)?;
    let patch: Patch = serde_json::from_value(raw.clone())?;
    if let Some(v) = patch.pace {
        p.pace = v
    }
    if let Some(v) = patch.caption_chars {
        p.caption_chars = v
    }
    if let Some(v) = patch.distinct_sources {
        p.distinct_sources = v
    }
    if let Some(v) = patch.narration {
        p.narration = v
    }
    if let Some(v) = patch.effects {
        p.effects = v
    }
    let mut seen = BTreeSet::new();
    for a in patch.phases {
        ensure!(seen.insert(a.role.clone()), "同一段不能重复设置");
        let s = p
            .phases
            .iter_mut()
            .find(|s| s.role == a.role)
            .context("找不到要调整的段落")?;
        if let Some(v) = a.min_beats {
            s.min_beats = v;
        }
        if let Some(k) = a.weight {
            ensure!((0.25..=4.).contains(&k), "权重倍率越界");
            s.share *= k;
        }
        if let Some(k) = a.pace {
            ensure!((0.4..=2.5).contains(&k), "速度倍率越界");
            s.seconds_per_cut = round(s.seconds_per_cut / k);
        }
        if let Some(v) = a.visual {
            s.visual = v
        }
        if let Some(v) = a.framing {
            s.framing = v
        }
        if let Some(v) = a.intent {
            s.intent = v
        }
    }
    let sum: f64 = p.phases.iter().map(|s| s.share).sum();
    if !seen.is_empty() {
        for ph in &mut p.phases {
            ph.share = round(ph.share / sum);
        }
    }
    valid(&p)?;
    let after = serde_json::to_value(&p)?;
    ensure!(after != before, "没有有效改动");
    let mut changes = vec![];
    for (k, v) in after.as_object().unwrap() {
        if k == "phases" {
            for (i, s) in p.phases.iter().enumerate() {
                for (field, new) in v[i].as_object().unwrap() {
                    let old = &before[k][i][field];
                    if old != new {
                        changes.push(json!({"role":s.role,"field":field,"before":old,"after":new}));
                    }
                }
            }
        } else if before[k] != *v {
            changes.push(json!({"field":k,"before":before[k],"after":v}));
        }
    }
    Ok(json!({"policy":after,"changes":changes}))
}
pub fn execute(req: &Value) -> Result<Value> {
    match req["action"].as_str().unwrap_or("") {
        "inspect" => inspect::inspect(req),
        "distill" => inspect::distill(req),
        "tune" | "apply" | "check" => {
            let p: Policy = serde_json::from_value(req["policy"].clone())?;
            valid(&p)?;
            match req["action"].as_str() {
                Some("tune") => tune(p, &req["patch"]),
                Some("apply") => plan::apply(&p, &req["target"]),
                _ => Ok(json!({"valid":true,"policy":p})),
            }
        }
        "select" => select::choose(req),
        _ => bail!("请选择 inspect、distill、tune、apply、select 或 check"),
    }
}
pub fn cli() -> Result<()> {
    use std::io::Read;
    let mut bytes = vec![];
    std::io::stdin().take(33554433).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 33554432, "输入限制 32 MiB");
    println!(
        "{}",
        serde_json::to_string(&execute(&serde_json::from_slice(&bytes)?)?)?
    );
    Ok(())
}
