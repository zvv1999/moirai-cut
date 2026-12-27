//! Portable transforms on versioned project facts. No file reads, model access or publication.
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::collections::BTreeSet;

fn arr<'a>(v: &'a Value, k: &str) -> Result<&'a Vec<Value>> {
    v[k].as_array().with_context(|| format!("缺少 {k}"))
}
fn at(v: &Value) -> Result<(i64, i64)> {
    let a = v["startTicks"].as_i64().context("缺时间")?;
    let n = v["durationTicks"].as_i64().context("缺时长")?;
    ensure!(
        (0..=10_368_000_000).contains(&a) && (1..=10_368_000_000).contains(&n),
        "无效时间"
    );
    Ok((a, a + n))
}
fn median(values: &mut [i64]) -> i64 {
    values.sort_unstable();
    (values[(values.len() - 1) / 2] + values[values.len() / 2]) / 2
}
fn sentences(s: &str, pronounce: &Value) -> Result<Vec<Value>> {
    let mut out = vec![];
    let mut dict = vec![];
    if let Some(entries) = pronounce.as_object() {
        ensure!(entries.len() <= 256, "读音表过长");
        for (key, value) in entries {
            let v = value.as_str().context("请用文字表示读音")?;
            ensure!(
                !key.trim().is_empty()
                    && key.len() <= 120
                    && !v.trim().is_empty()
                    && v.len() <= 120,
                "读音为空或过长"
            );
            dict.push((key.as_str(), v));
        }
        dict.sort_by_key(|(key, _)| std::cmp::Reverse(key.len()));
    }
    for line in s.lines().map(str::trim).filter(|s| !s.is_empty()) {
        let mut role = "旁白";
        for part in line
            .split_inclusive(['。', '！', '？', '!', '?'])
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let mut body = part;
            if let Some((r, line_body)) = part.split_once(['：', ':']).filter(|(r, _)| {
                r.chars().count() <= 14
                    && !r.chars().all(|c| c.is_ascii_digit())
                    && !r.contains(['，', ',', '、'])
            }) {
                role = r.trim();
                body = line_body.trim();
            }
            ensure!(!role.is_empty() && !body.is_empty(), "角色或台词为空");
            ensure!(body.len() <= 1800 && out.len() < 500, "脚本过长");
            let mut rest = body;
            let mut spoken = String::new();
            while !rest.is_empty() {
                if let Some((key, replacement)) = dict.iter().find(|(key, _)| rest.starts_with(key))
                {
                    spoken.push_str(replacement);
                    rest = &rest[key.len()..];
                } else {
                    let ch = rest.chars().next().unwrap();
                    spoken.push(ch);
                    rest = &rest[ch.len_utf8()..];
                }
                ensure!(spoken.len() <= 3000, "展开的读音过长");
            }
            out.push(json!({"role":role,"display":body,"spoken":spoken,"timing":"unverified","weight":body.chars().count().max(1)}))
        }
    }
    Ok(out)
}
fn brand(req: &Value) -> Result<Value> {
    let samples = arr(req, "samples")?;
    ensure!(
        !samples.is_empty() && samples.len() <= 32,
        "需要 1–32 个显式参考"
    );
    let mut counts = vec![];
    let mut lengths = vec![];
    let mut summaries = vec![];
    let mut seen = BTreeSet::new();
    for s in samples {
        ensure!(
            seen.insert(s["origin"].as_str().context("来源未知")?),
            "不能重复计入同一参考"
        );
        let list = arr(s, "slots")?;
        ensure!((1..=500).contains(&list.len()), "参考镜头数越界");
        let mut end = 0;
        for slot in list {
            let (a, b) = at(slot)?;
            ensure!(a >= end, "主轨有重叠");
            end = b;
        }
        counts.push(list.len() as i64);
        lengths.push(end);
        summaries.push(
            json!({"id":s["origin"],"source":s["kind"],"revision":s["revision"],"shots":list.len(),
            "durationTicks":end,"openingTicks":list[0]["durationTicks"]}),
        );
    }
    let script = sentences(req["script"].as_str().unwrap_or(""), &req["pronunciation"])?;
    let count = if script.is_empty() {
        median(&mut counts) as usize
    } else {
        script.len()
    };
    let length = req["targetTicks"]
        .as_i64()
        .unwrap_or_else(|| median(&mut lengths));
    ensure!(
        count <= 500 && length >= count as i64 * 1200 && length <= 3_456_000_000,
        "时长或句子数无效"
    );
    // Resample each reference at equally spaced positions. Persist deviations
    // along with the median. A single example is never a consensus.
    let mut weights = vec![];
    let mut common = vec![];
    let mut differences = vec![];
    for i in 0..count {
        let mut values = vec![];
        let mut cues = vec![];
        for s in samples {
            let list = arr(s, "slots")?;
            let k = if count == 1 {
                0
            } else {
                (i * (list.len() - 1) + (count - 1) / 2) / (count - 1)
            };
            let slot = &list[k];
            let (a, b) = at(slot)?;
            values.push(b - a);
            cues.push(
                slot["purpose"]
                    .as_str()
                    .unwrap_or_default()
                    .split_whitespace()
                    .next()
                    .unwrap_or_default(),
            );
        }
        let m = median(&mut values);
        let same = values.len() >= 2 && values.iter().all(|&v| (v - m).abs() * 5 <= m);
        let detail = json!({"number":i+1,"lengths":values,"median":m});
        if same {
            common.push(detail)
        } else {
            differences.push(detail)
        }
        let w = if script.is_empty() {
            m
        } else {
            (script[i]["weight"].as_i64().unwrap() * 12000 + m) / 2
        };
        // Only retain generic editorial purposes. Product facts never cross SKUs.
        // A shared generic shot role may transfer. Descriptions of specific products stay local.
        let shared = cues.len() > 1
            && cues.iter().all(|x| x == &cues[0])
            && matches!(
                cues[0],
                "开场"
                    | "展示"
                    | "过程"
                    | "证明"
                    | "过渡"
                    | "收尾"
                    | "细节"
                    | "人物"
                    | "环境"
                    | "互动"
            );
        weights.push((w, if shared { cues[0] } else { "" }));
    }
    let sum: i128 = weights.iter().map(|(w, _)| i128::from(*w)).sum();
    let mut slots = vec![];
    let mut total = 0i128;
    let mut a = 0;
    for (i, (w, action)) in weights.iter().enumerate() {
        total += i128::from(*w);
        let b = ((total * i128::from(length) + sum / 2) / sum) as i64;
        let purpose = if i == 0 {
            "开场"
        } else if i == count - 1 {
            "收尾"
        } else {
            "展示"
        };
        let query = if i == 0 {
            req["opening"].as_str().unwrap_or(action)
        } else {
            action
        };
        ensure!(b - a >= 1000, "脚本节奏过快，请增加时长");
        slots.push(json!({"key":format!("shot-{}",i+1),"startTicks":a,"durationTicks":b-a,"query":query,"purpose":purpose}));
        a = b;
    }
    let mut audio: BTreeSet<&str> = BTreeSet::new();
    for s in samples {
        let kinds = s["audioKinds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|x| matches!(*x, "narration" | "effect" | "sync" | "ambience" | "music"))
            .collect::<BTreeSet<_>>();
        if std::ptr::eq(s, &samples[0]) {
            audio = kinds
        } else {
            audio = audio.intersection(&kinds).copied().collect()
        }
    }
    let style = &samples[0]["textStyles"];
    let shared_style = if samples.len() > 1 && samples.iter().all(|s| s["textStyles"] == *style) {
        style.clone()
    } else {
        Value::Null
    };
    Ok(
        json!({"slots":slots,"script":script,"recipe":{"version":1,"clock":120000,
        "references":summaries,"commonTiming":common,"exceptions":differences,"style":shared_style,
        "editorial":req["editorial"],"audioRoles":audio,"overrides":{"opening":req["opening"],"targetTicks":req["targetTicks"]},
        "requiresFresh":["sku","claim","price","voiceRights","musicRights","licence"]}}),
    )
}
fn conform(req: &Value) -> Result<Value> {
    let native = &req["native"];
    ensure!(
        native["recipe"]["sku"] == req["sku"] && req["sku"].as_str().is_some_and(|s| !s.is_empty()),
        "不能跨 SKU 复用录音"
    );
    let target = req["targetTicks"].as_i64().context("缺目标时长")?;
    let subs = arr(native, "captions")?;
    let audio = arr(native, "audio")?;
    let begin = if req["trimIntro"] == true {
        at(subs.first().context("无口播字幕")?)?.0
    } else {
        0
    };
    let mut best = None;
    // Only finish on a complete subtitle and a gap between real recordings.
    for (i, c) in subs.iter().enumerate() {
        let (a, b) = at(c)?;
        if a < begin || b - begin > target {
            continue;
        }
        let next = subs
            .get(i + 1)
            .and_then(|s| at(s).ok())
            .map_or(b, |(a, _)| a);
        let mut cut = b;
        let mut covered = false;
        let mut crossing = false;
        for wav in audio {
            if wav["kind"] != "narration" {
                continue;
            }
            let (x, y) = at(wav)?;
            if x < begin && y > begin + 120 {
                crossing = true
            }
            if x < b - 120 && y > a {
                covered = true;
                cut = cut.max(y)
            }
            if x < b - 120 && y > next + 120 {
                crossing = true
            }
        }
        if !crossing && covered && cut - begin <= target {
            best = Some((i, cut))
        }
    }
    let (i, end) = best.context("没有可独立使用的完整口播，需更换录音或增加时长")?;
    let mut audio_out = vec![];
    for v in audio {
        let (a, b) = at(v)?;
        if a >= begin && b <= end + 2 {
            let mut row = v.clone();
            row["startTicks"] = json!(a - begin);
            audio_out.push(row)
        }
    }
    let mut kept = vec![];
    for c in &subs[..=i] {
        let mut c = c.clone();
        c["startTicks"] = json!(at(&c)?.0 - begin);
        if let Some(words) = c["words"].as_array_mut() {
            for w in words {
                for k in ["startTicks", "endTicks"] {
                    w[k] = json!(w[k].as_i64().context("字词缺少时间码")? - begin)
                }
            }
        }
        kept.push(c)
    }
    Ok(
        json!({"kept":kept,"omitted":&subs[i+1..],"audio":audio_out,"sourceFromTicks":begin,
             "sourceEndTicks":end,"roomToneOrSilenceTicks":target-(end-begin),"boundary":"project-caption-and-audio"}),
    )
}
pub fn run() -> Result<()> {
    let r: Value = serde_json::from_reader(std::io::stdin().lock())?;
    let v = match r["op"].as_str() {
        Some("brand") => brand(&r)?,
        Some("conform") => conform(&r)?,
        _ => anyhow::bail!("未知创作操作"),
    };
    println!("{}", serde_json::to_string(&v)?);
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn roles_do_not_bleed_and_pronunciation_is_longest_single_pass() {
        let result = sentences(
            "主持：重庆！重吗？\n来宾：好。\n12:00",
            &json!({"重":"中","重庆":"崇庆","崇":"错"}),
        )
        .unwrap();
        assert_eq!(result[0]["spoken"], "崇庆！");
        assert_eq!(result[1]["role"], "主持");
        assert_eq!(result[1]["spoken"], "中吗？");
        assert_eq!(result[2]["role"], "来宾");
        assert_eq!(result[3]["display"], "12:00");
        assert!(sentences("主持：", &Value::Null).is_err());
    }
    #[test]
    fn no_claims_or_old_audio_in_brand() {
        let mut s = json!({"origin":"1","slots":[{"startTicks":0,"durationTicks":120000,"claim":"旧商品","purpose":"旧价"}]});
        let copy = s.clone();
        s["origin"] = json!("2");
        let d=brand(&json!({"samples":[copy,s],"script":"主持：开场。茶师：品茗。","pronunciation":{"茗":"铭"}})).unwrap();
        assert!(!d.to_string().contains("旧"));
        assert_eq!(d["script"][1]["role"], "茶师");
        assert_eq!(d["script"][1]["spoken"], "品铭。");
        assert_eq!(d["recipe"]["commonTiming"].as_array().unwrap().len(), 2);
    }
    #[test]
    fn refuses_split_and_cross_product() {
        let mut req = json!({"targetTicks":120000,"sku":"x","native":{"recipe":{"sku":"x"},"captions":[{"startTicks":0,"durationTicks":120000}],"audio":[{"kind":"narration","startTicks":0,"durationTicks":140000}]}});
        assert!(conform(&req).is_err());
        req["targetTicks"] = json!(180000);
        req["sku"] = json!("y");
        assert!(conform(&req).is_err());
    }
}
