use super::*;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Block {
    role: String,
    text: String,
    #[serde(default)]
    cues: Vec<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Target {
    sku: String,
    seconds: f64,
    script: Vec<Block>,
}
fn split(text: &str, limit: usize) -> Vec<String> {
    let mut lines = vec![];
    let mut buf = String::new();
    for c in text.chars() {
        if "，、。！？；,!?;|\n".contains(c) {
            if !buf.trim().is_empty() {
                lines.push(buf.trim().to_owned());
            }
            buf.clear();
        } else {
            buf.push(c)
        }
    }
    if !buf.trim().is_empty() {
        lines.push(buf.trim().to_owned());
    }
    let mut output = vec![];
    for line in lines {
        let chars = line.chars().collect::<Vec<_>>();
        let n = chars.len().div_ceil(limit);
        for c in chars.chunks(chars.len().div_ceil(n)) {
            let s = c.iter().collect::<String>();
            if !s.trim().is_empty() {
                output.push(s.trim().to_string())
            }
        }
    }
    output
}
pub(super) fn apply(p: &Policy, input: &Value) -> Result<Value> {
    let t: Target = serde_json::from_value(input.clone())
        .context("须提供新 sku、seconds 和按角色分段的 script")?;
    ensure!(
        short(&t.sku) && (1.0..=1800.).contains(&t.seconds) && t.script.len() == p.phases.len(),
        "商品、目标时长或脚本段数不匹配"
    );
    let frames = (t.seconds * 30.).round() as i64;
    let mut weight = vec![];
    let mut lines = vec![];
    let mut units = vec![];
    for (s, b) in p.phases.iter().zip(&t.script) {
        ensure!(
            s.role == b.role
                && !b.text.trim().is_empty()
                && b.text.chars().count() <= 1200
                && b.cues.len() <= 80
                && b.cues.iter().all(|q| short(q)),
            "请按顺序填写{}的脚本与画面意图",
            s.role
        );
        let subs = split(&b.text, p.caption_chars);
        ensure!(!subs.is_empty(), "段落不能仅含标点");
        units.push(subs.iter().map(|s| s.chars().count()).sum::<usize>() as f64);
        lines.push(subs);
    }
    let total: f64 = units.iter().sum();
    for (s, u) in p.phases.iter().zip(&units) {
        weight.push(s.share * 0.8 + u / total * 0.2);
    }
    let all = weight.iter().sum::<f64>();
    let mut sections = vec![];
    let mut clips = vec![];
    let mut captions = vec![];
    let mut warnings = vec![];
    let mut head = 0;
    let mut w = 0.;
    for (i, (s, b)) in p.phases.iter().zip(&t.script).enumerate() {
        w += weight[i];
        let end = (w / all * frames as f64).round() as i64;
        let len = end - head;
        let seconds = len as f64 / 30.;
        ensure!(len >= 9, "目标时长过短，无法保留{}段", s.role);
        let min = s.min_beats as i64;
        ensure!(
            len >= min * 9,
            "{}无法容纳必要的语义节拍，请延长时长",
            s.role
        );
        let count = ((seconds * p.pace / s.seconds_per_cut).round() as i64).clamp(min, len / 9);
        ensure!(clips.len() + count as usize <= 500, "超过 500 镜，请拆章节");
        let lengths = &lines[i];
        let mut cumulative = 0;
        let mut start = head;
        let mut anchors = vec![];
        for line in lengths {
            cumulative += line.chars().count();
            let to = head + (len as f64 * cumulative as f64 / units[i]).round() as i64;
            ensure!(to > start, "字幕过密");
            if to - start < 9 || line.chars().count() as f64 * 30. / (to - start) as f64 > 8.5 {
                warnings.push(format!("{}段字幕偏快，请检查口播", s.role));
            }
            captions.push(json!({"text":line,"role":s.role,"startTicks":start*4000,"durationTicks":(to-start)*4000}));
            anchors.push(to);
            start = to;
        }
        let mut from = head;
        for j in 0..count {
            let ideal = head + (len * (j + 1) + count / 2) / count;
            let to = if j + 1 == count {
                end
            } else {
                let nearest = anchors
                    .iter()
                    .filter(|&&t| {
                        t >= from + 9 && end - t >= (count - j - 1) * 9 && (t - ideal).abs() <= 4
                    })
                    .min_by_key(|&&t| (ideal - t).abs());
                nearest
                    .copied()
                    .unwrap_or(ideal)
                    .clamp(from + 9, end - (count - j - 1) * 9)
            };
            let cue = if b.cues.is_empty() {
                s.visual.clone()
            } else {
                {
                    let n = b.cues.len();
                    let at = if count > 1 && n > count as usize {
                        (j as usize * (n - 1) + (count as usize - 1) / 2) / (count as usize - 1)
                    } else {
                        j as usize % n
                    };
                    b.cues[at].clone()
                }
            };
            let emphasize = ((j + 1) as f64 * s.emphasis).round() > (j as f64 * s.emphasis).round();
            let fx = p.effects
                && ((j + 1) as f64 * s.effect_rate + 0.001).floor()
                    > (j as f64 * s.effect_rate + 0.001).floor();
            clips.push(
                json!({"key":format!("shot-{}",clips.len()+1),"role":s.role,"intent":s.intent,
                "visual":s.visual,"query":cue,"framing":s.framing,"detail":emphasize,"effect":fx,
                "startTicks":from*4000,"durationTicks":(to-from)*4000}),
            );
            from = to;
        }
        sections.push(json!({"role":s.role,"count":count,"seconds":round(seconds),"startTicks":head*4000,
          "targetShare":s.share,"share":round(len as f64/frames as f64),
          "targetCutSeconds":round(s.seconds_per_cut/p.pace),"actualCutSeconds":round(seconds/count as f64)}));
        head = end;
    }
    warnings.dedup();
    ensure!(captions.len() <= 500, "字幕过多，请拆章节");
    Ok(
        json!({"format":"moirai.edit-plan@1","sku":t.sku,"clock":120000,"durationTicks":frames*4000,
        "sections":sections,"shots":clips,"captions":captions,"warnings":warnings,
        "distinctSources":p.distinct_sources,"audio":{"narration":p.narration,"effects":p.effects,"requireFresh":true}}),
    )
}
