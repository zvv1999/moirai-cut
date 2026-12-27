use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Candidate {
    sku: String,
    source: String,
    id: String,
    from_ticks: i64,
    end_ticks: i64,
    at_ticks: i64,
    label: String,
    framing: String,
    description: String,
    #[serde(default)]
    terms: Vec<String>,
}
fn hits<'a>(q: &'a str, desc: &str) -> Vec<&'a str> {
    q.split([' ', '，', ',', '、', '|'])
        .filter(|s| s.chars().count() >= 2 && desc.contains(&s.to_lowercase()))
        .collect()
}
#[derive(Debug)]
struct Rank {
    index: usize,
    score: i64,
    why: String,
}
// Fill the scarcest positions first, reassigning earlier shots when needed.
fn assign(
    i: usize,
    candidates: &[Candidate],
    ranked: &[Vec<Rank>],
    assigned: &mut [Option<usize>],
    owners: &mut BTreeMap<String, usize>,
    tried: &mut BTreeSet<String>,
    distinct: bool,
) -> bool {
    for occupied in [false, true] {
        for (position, r) in ranked[i].iter().enumerate() {
            let v = &candidates[r.index];
            let key = if distinct { &v.source } else { &v.id };
            let prior = owners.get(key).copied();
            if prior.is_some() != occupied || !tried.insert(key.clone()) {
                continue;
            }
            if let Some(old) = prior
                && !assign(old, candidates, ranked, assigned, owners, tried, distinct)
            {
                continue;
            }
            owners.insert(key.clone(), i);
            assigned[i] = Some(position);
            return true;
        }
    }
    false
}
pub(super) fn choose(req: &Value) -> Result<Value> {
    let p = &req["plan"];
    ensure!(
        p["format"] == "moirai.edit-plan@1" && p["clock"] == 120000,
        "缺少可执行计划"
    );
    let sku = p["sku"]
        .as_str()
        .filter(|s| short(s))
        .context("未绑定商品")?;
    let distinct = p["distinctSources"].as_bool().context("缺少去重要求")?;
    let shots = p["shots"].as_array().context("缺少镜位")?;
    let candidates: Vec<Candidate> = serde_json::from_value(req["candidates"].clone())?;
    ensure!(
        (1..=500).contains(&shots.len()) && candidates.len() <= 10000,
        "选镜任务过大"
    );
    let mut ids = BTreeSet::new();
    let mut index = vec![];
    for (n, c) in candidates.iter().enumerate() {
        if c.sku != sku {
            continue;
        }
        ensure!(
            short(&c.id)
                && short(&c.source)
                && ids.insert(&c.id)
                && c.from_ticks >= 0
                && c.from_ticks <= c.at_ticks
                && c.at_ticks < c.end_ticks
                && c.end_ticks <= 10_368_000_000,
            "素材身份、区间或观察点无效"
        );
        if c.description.trim().is_empty() {
            continue;
        }
        index.push((
            n,
            format!("{} {} {}", c.label, c.description, c.terms.join(" ")).to_lowercase(),
        ));
    }
    let mut ranked = vec![];
    for shot in shots {
        let duration = shot["durationTicks"]
            .as_i64()
            .filter(|n| *n > 0)
            .context("镜位时长无效")?;
        let q = shot["query"]
            .as_str()
            .filter(|s| short(s))
            .context("缺选镜意图")?;
        let mut matches = vec![];
        for &(n, ref text) in &index {
            let c = &candidates[n];
            if c.end_ticks - c.from_ticks < duration {
                continue;
            }
            let terms = hits(q, text);
            if terms.is_empty() {
                continue;
            }
            let preferred = shot["framing"].as_str().unwrap_or("");
            let frame = preferred.split([' ', '、', '|']).any(|w| {
                !w.is_empty() && (c.framing.contains(w) || w.trim_end_matches('景') == c.framing)
            });
            let detail =
                shot["detail"] == true && (c.framing.contains("特写") || c.framing.contains("近"));
            let focus = hits(shot["visual"].as_str().unwrap_or(""), text);
            let quality = terms
                .iter()
                .map(|s| s.chars().count().min(6) as i64 * 8 + i64::from(c.label.contains(s)) * 16)
                .sum::<i64>();
            let score =
                quality + i64::from(frame) * 16 + i64::from(detail) * 28 + focus.len() as i64 * 10;
            matches.push(Rank {
                index: n,
                score,
                why: format!("{} · {} · {}", terms.join("、"), c.framing, c.label),
            });
        }
        matches.sort_by(|a, b| {
            b.score
                .cmp(&a.score)
                .then(candidates[a.index].id.cmp(&candidates[b.index].id))
        });
        ranked.push(matches);
    }
    let mut order = (0..shots.len()).collect::<Vec<_>>();
    order.sort_by_key(|&i| ranked[i].len());
    let mut assigned = vec![None; shots.len()];
    let mut owners = BTreeMap::new();
    for i in order {
        assign(
            i,
            &candidates,
            &ranked,
            &mut assigned,
            &mut owners,
            &mut BTreeSet::new(),
            distinct,
        );
    }
    let mut picks = vec![];
    let mut gaps = vec![];
    for (i, s) in shots.iter().enumerate() {
        let Some(pos) = assigned[i] else {
            gaps.push(
                json!({"number":i+1,"role":s["role"],"query":s["query"],"matches":ranked[i].len()}),
            );
            continue;
        };
        let rank = &ranked[i][pos];
        let c = &candidates[rank.index];
        let d = s["durationTicks"].as_i64().unwrap();
        let start = (c.at_ticks - d / 2).clamp(c.from_ticks, c.end_ticks - d);
        picks.push(json!({"number":i+1,"source":c.source,"receipt":c.id,"fromTicks":start,"durationTicks":d,
           "reason":rank.why,"framing":c.framing,"matches":ranked[i].len(),"score":rank.score}));
    }
    Ok(json!({"sku":sku,"complete":gaps.is_empty(),"picks":picks,"gaps":gaps}))
}
