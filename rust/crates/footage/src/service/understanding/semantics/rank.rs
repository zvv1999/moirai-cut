use super::*;
// Work supplies the concepts and paraphrases. Never rank from exclusions, neighbours, or SKU hints.
fn normalize(txt: &str) -> String {
    let mut s = txt
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect::<String>()
        .to_lowercase();
    for w in [
        "帮我找一个",
        "给我找一个",
        "帮我找到",
        "我想看",
        "给我找",
        "有没有",
        "找一个",
        "帮我找",
        "给我",
        "适合",
        "镜头",
        "画面",
        "分镜",
        "素材",
        "片段",
        "一下",
        "的",
        "一个",
        "用来",
    ] {
        s = s.replace(w, "");
    }
    s
}
fn grams(s: &str) -> BTreeSet<String> {
    let c = s.chars().collect::<Vec<_>>();
    if c.len() < 2 {
        return BTreeSet::from([s.to_owned()]);
    }
    c.windows(2).map(|v| v.iter().collect()).collect()
}
pub(in crate::service) fn score(v: &Value, q: &str) -> Option<(i64, String)> {
    let r = &v["reading"];
    if !r.is_object() || q.len() > 1600 {
        return None;
    }
    let mut fields = vec![];
    for (name, weight) in [
        ("subject", 94),
        ("action", 96),
        ("scene", 84),
        ("camera", 84),
        ("text", 100),
        ("role", 86),
        ("intent", 89),
    ] {
        if let Some(text) = r[name].as_str() {
            fields.push((normalize(text), text, weight));
        }
    }
    // A compact Work reading and its verified source framing are separate evidence.
    // Keep the explicit camera description in preference to older archive metadata.
    if r["camera"].as_str().is_none()
        && let Some(framing) = v["source"]["framing"]
            .as_str()
            .or_else(|| v["framing"].as_str())
        && !matches!(framing, "看不清" | "未知" | "不确定")
    {
        fields.push((normalize(framing), framing, 82));
    }
    for t in [&r["terms"], &v["suggestedTags"]]
        .into_iter()
        .filter_map(|v| v.as_array())
        .flatten()
        .filter_map(Value::as_str)
        .chain(v["businessUse"].as_str())
    {
        fields.push((normalize(t), t, 92));
    }
    let mut score = 0;
    let mut weak = false;
    let mut evidence = vec![];
    let mut words = 0;
    for raw in q.split_whitespace().take(17) {
        if words >= 16 {
            return None;
        }
        let word = normalize(raw);
        if word.is_empty() {
            continue;
        }
        words += 1;
        // A request like “茶汤特写” must match both subject and framing. A match on
        // “特写” alone would otherwise also retrieve unrelated packaging.
        if let Some((subject, framing)) = ["大特写", "特写", "近景", "中景", "全景", "远景"]
            .into_iter()
            .find_map(|k| {
                word.strip_suffix(k)
                    .filter(|s| !s.is_empty())
                    .map(|s| (s, k))
            })
            && !fields.iter().any(|(txt, _, _)| txt.contains(&word))
        {
            let a = fields
                .iter()
                .filter(|(txt, _, _)| txt.contains(subject))
                .max_by_key(|f| f.2)?;
            let b = fields
                .iter()
                .filter(|(txt, _, _)| txt.contains(framing))
                .max_by_key(|f| f.2)?;
            score += (a.2 + b.2) / 2;
            evidence.push(a.1);
            if a.1 != b.1 {
                evidence.push(b.1)
            }
            continue;
        }
        let want = grams(&word);
        let mut hit = BTreeSet::new();
        let mut best = None;
        for (txt, original, weight) in &fields {
            let n = if txt.contains(&word) {
                *weight + if txt == &word { 4 } else { 0 }
            } else {
                let matching = want
                    .iter()
                    .filter(|p| txt.contains(p.as_str()))
                    .collect::<Vec<_>>();
                hit.extend(matching.iter().copied());
                80 * matching.len() as i64 / want.len() as i64
            };
            if best.is_none_or(|(val, _)| val < n) {
                best = Some((n, *original))
            }
        }
        let (n, why) = best?;
        let n = n.max(72 * hit.len() as i64 / want.len() as i64);
        if n < 34 {
            return None;
        }
        weak |= n <= 80;
        score += n;
        evidence.push(why);
    }
    if evidence.is_empty() {
        return None;
    }
    let value = score / words + r["quality"].as_i64().unwrap_or_default() / 10;
    Some((
        if weak { value.min(79) } else { value },
        evidence.join(" · "),
    ))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn compound_framing_queries_use_two_pieces_of_evidence_and_reject_unrelated_subjects() {
        let mut v = json!({"source":{"framing":"近景特写"},"reading":{"action":"公道杯盛满茶汤","terms":["玻璃杯"]}});
        let (n, why) = score(&v, "帮我找一个茶汤特写的镜头").unwrap();
        assert!(n >= 80 && why.contains("茶汤") && why.contains("近景特写"));
        assert!(score(&v, "开箱特写").is_none());
        assert!(score(&v, "茶汤全景").is_none());
        v["reading"]["camera"] = json!("茶席全景");
        assert!(score(&v, "茶汤全景").is_some());
        assert!(score(&v, "茶汤特写").is_none());
    }
    #[test]
    fn understands_paraphrases_but_excludes_negative_evidence() {
        let v = json!({"reading":{"terms":["礼赠场景","开箱"],"subject":"盒子","action":"手揭盖","avoid":["保健功效"],"before":"冲泡","quality":80}});
        assert!(score(&v, "帮我找一个礼赠场景的镜头 开箱").is_some());
        for q in ["保健功效", "冲泡", "开箱 健康", "镜头"] {
            assert!(score(&v, q).is_none())
        }
    }
}

#[cfg(test)]
#[test]
fn partial_word_overlap_cannot_be_used_as_a_strong_match() {
    let r = json!({"reading":{"action":"干茶","quality":100}});
    assert!(score(&r, "干茶叶").is_some_and(|(v, _)| v < 80));
    assert!(score(&r, "帮我找一个干茶镜头").is_some_and(|(v, _)| v >= 80));
}
