use super::*;
pub(super) fn purpose(text: &str, role: &str) -> String {
    if !text.trim().is_empty() {
        return text.chars().take(140).collect();
    }
    match role {
        "开场" => "开场 商品展示",
        "收尾" => "收尾 包装 正面",
        _ => "商品展示",
    }
    .into()
}
pub(super) fn choose(
    db: &Connection,
    r: &Request,
    slots: &[Slot],
    facts: &Value,
    plan: Option<&Value>,
) -> Result<(Vec<Value>, Vec<Cut>)> {
    let archive = understanding::archive::for_director(db)?;
    let items = archive["items"]
        .as_array()
        .context("请先由 Agent 理解原素材")?;
    let mut seen = BTreeSet::<String>::new();
    let generated = jobs::derived_video_hashes(db)?;
    ensure!(
        r.supplements
            .values()
            .all(|v| generated.contains(v) && r.source_hashes.contains(v)),
        "补镜缺少本库生成回执或文件校验"
    );

    let mut picks = Value::Null;
    if let Some(plan) = plan {
        let scope: BTreeSet<String> =
            serde_json::from_value(r.draft["origin"]["editorial"]["receipts"].clone())
                .context("独立编排须提供当前商品的观察范围")?;
        ensure!(!scope.is_empty(), "空候选范围");
        let mut inputs = vec![];
        for v in items {
            let src = &v["source"];
            let sha = src["originalSha256"].as_str().unwrap_or("");
            let receipt = src["receiptId"].as_str().unwrap_or("");
            let folder = v["file"]
                .as_str()
                .unwrap_or("")
                .split('/')
                .next()
                .unwrap_or("");
            let read = &v["reading"];
            if !scope.contains(receipt)
                || generated.contains(sha)
                || !r.source_hashes.contains(sha)
                || !r.folders.iter().any(|x| x == folder)
                || !read.is_object()
                || r.exclusions.iter().any(|x| x == receipt || x == sha)
                || matches!(src["label"].as_str(), Some("看不清" | "其他产品"))
            {
                continue;
            }
            let description = ["action", "intent", "text"]
                .iter()
                .filter_map(|&k| read[k].as_str())
                .collect::<Vec<_>>()
                .join(" ");
            inputs.push(json!({"sku":r.sku,"id":receipt,"source":sha,"label":src["label"],"description":description,
                "framing":src["framing"],"terms":read["terms"],"fromTicks":src["originalStartTicks"],"endTicks":src["originalEndTicks"],"atTicks":v["atTicks"]}));
        }
        let result =
            crate::knowledge::execute(&json!({"action":"select","plan":plan,"candidates":inputs}))?;
        ensure!(
            result["complete"] == true,
            "缺少同商品有效镜头 {}",
            result["gaps"]
        );
        picks = result["picks"].clone();
    }
    let mut prev = vec![];
    if !r.base_task.is_empty() {
        let base: Run = store::get(db, RUN, &r.base_task)?;
        let doc: Value = store::get(db, PLAN, &base.input.request_id)?;
        ensure!(
            base.input.review_source_product == r.sku
                && doc["native"]["reference"]["sha256"] == facts["sha256"],
            "局部替换需同一商品、同一时间线"
        );
        prev = doc["native"]["origins"]
            .as_array()
            .context("缺少原镜头记录")?
            .clone();
        ensure!(prev.len() == slots.len(), "主轨镜数不同");
        for v in &prev {
            seen.insert(v["sha256"].as_str().unwrap_or("").into());
        }
    } else {
        ensure!(r.lock_numbers.is_empty(), "锁镜需指定原版制作任务")
    }
    let repair = if !r.repair_task.is_empty() {
        ensure!(
            valid(&r.repair_task)
                && !r.replace.is_empty()
                && r.replace
                    .iter()
                    .all(|n| *n > 0 && *n <= slots.len() && !r.lock_numbers.contains(n))
                && r.avoid_labels.keys().all(|n| r.replace.contains(n)),
            "修正范围无效或包含锁镜"
        );
        let run: Run = store::get(db, RUN, &r.repair_task)?;
        let prior: Value = store::get(db, PLAN, &run.input.request_id)?;
        let n = &prior["native"];
        ensure!(
            run.input.review_source_product == r.sku
                && run.input.base_task == r.base_task
                && run.input.lock_numbers == r.lock_numbers
                && n["reference"]["sha256"] == facts["sha256"]
                && n["recipe"]["folders"] == json!(r.folders)
                && n["origins"]
                    .as_array()
                    .is_some_and(|v| v.len() == slots.len()),
            "修正任务与已复核版本不一致"
        );
        let frozen = n["origins"].as_array().unwrap().clone();
        for (i, v) in frozen.iter().enumerate() {
            let sha = v["sha256"].as_str().context("旧版本缺少摘要")?;
            ensure!(
                (v["sync"] == true || r.source_hashes.contains(sha))
                    && v["startTicks"] == slots[i].start_ticks
                    && v["durationTicks"] == slots[i].duration_ticks,
                "旧镜头已经离线或时间线发生变化"
            );
            ensure!(
                v["sync"] != true || !r.replace.contains(&(i + 1)),
                "同期声开场不能自动替换"
            );
            seen.insert(sha.into());
        }
        Some(frozen)
    } else {
        ensure!(
            r.replace.is_empty() && r.avoid_labels.is_empty(),
            "局部修正缺基础版本"
        );
        None
    };
    let mut cuts = vec![];
    let mut origins = vec![];
    let mut last = String::new();
    for (i, s) in slots.iter().enumerate() {
        let no = i + 1;
        let intro = i == 0 && r.draft["origin"]["sync"].is_object();
        let lock = r.lock_numbers.contains(&no);
        let mut v = if let Some(frozen) = repair.as_ref().filter(|_| !r.replace.contains(&no)) {
            frozen[i].clone()
        } else if lock {
            let v = prev[i].clone();
            ensure!(
                intro
                    || r.source_hashes
                        .contains(v["sha256"].as_str().unwrap_or_default()),
                "锁定原片离线或不属于本批次"
            );
            ensure!(
                v["durationTicks"] == s.duration_ticks && v["startTicks"] == s.start_ticks,
                "锁镜时间发生变化"
            );
            v
        } else if intro {
            let h = digest(&r.draft["origin"]["sync"])?;
            json!({"file":r.draft["origin"]["sync"]["file"],"sha256":h,"startTicks":s.start_ticks,
            "durationTicks":s.duration_ticks,"fromTicks":r.draft["origin"]["sync"]["fromTicks"],
            "sync":true,"source":"工程同期声源片","reason":"保留外层工程指定的同期声开场","key":s.key,"receipt":h})
        } else {
            let mut candidates = vec![];
            for row in items {
                let Some(file) = row["file"].as_str() else {
                    continue;
                };
                let folder = file.split('/').next().unwrap_or("");
                let src = &row["source"];
                let sha = src["originalSha256"].as_str().unwrap_or_default();
                let receipt = src["receiptId"].as_str().unwrap_or_default();
                let label = src["label"].as_str().unwrap_or_default();
                let read = &row["reading"];
                let supplemental = r.supplements.get(&no);
                if plan.is_some() && picks[i]["receipt"] != receipt {
                    continue;
                }
                if (generated.contains(sha)
                    && (supplemental.is_none_or(|v| v != sha)
                        || jobs::requires_capture(&s.purpose, &s.claim)
                        || s.query.contains("证明")
                        || s.query.contains("实拍")))
                    || (supplemental.is_some_and(|v| v != sha))
                    || (!generated.contains(sha) && !r.folders.iter().any(|x| x == folder))
                    || !r.source_hashes.contains(sha)
                    || (seen.contains(sha) && plan.is_none_or(|p| p["distinctSources"] == true))
                    || !read.is_object()
                    || matches!(label, "看不清" | "其他产品")
                    || r.avoid_labels.get(&no).is_some_and(|a| a.contains(label))
                    || r.exclusions.iter().any(|x| x == receipt || x == sha)
                {
                    continue;
                }
                let a = src["originalStartTicks"].as_i64().context("原片入点缺失")?;
                let end = src["originalEndTicks"].as_i64().context("原片出点缺失")?;
                if end - a < s.duration_ticks {
                    continue;
                }
                let point = row["atTicks"]
                    .as_i64()
                    .or_else(|| {
                        row["sampleTicks"]
                            .get(read["frame"].as_u64()?.checked_sub(1)? as usize)?
                            .as_i64()
                    })
                    .unwrap_or((a + end) / 2);
                let from = (point - s.duration_ticks / 2).clamp(a, end - s.duration_ticks);
                let (rank, why) =
                    understanding::semantics::score(row, &s.query).unwrap_or((0, String::new()));
                if plan.is_none() && (1..80).contains(&rank) && !s.query.contains(label) {
                    continue;
                }
                let score = rank.min(140)
                    + if s.query.contains(label) { 180 } else { 0 }
                    + read["quality"].as_i64().unwrap_or(56) / 4
                    + if last == label { -98 } else { 0 }
                    + if point >= from && point < from + s.duration_ticks {
                        12
                    } else {
                        -90
                    };
                candidates.push((score, receipt, from, row, why, point));
            }
            candidates.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(b.1)));
            let (score, receipt, from, row, why, point) =
                candidates.first().with_context(|| {
                    format!(
                        "第 {no} 镜没有可用原片，请补充同商品素材或调整时长 [gap:{no}:{}]",
                        s.duration_ticks
                    )
                })?;
            let sha = row["source"]["originalSha256"].as_str().unwrap();
            let measurement = sound::summarize(db, sha, *from, *from + s.duration_ticks)?;
            ensure!(measurement["state"] != "unknown", "原片尚未完成音频核验");
            let why = format!(
                "{} · {} · {} {}",
                s.query,
                row["source"]["label"].as_str().unwrap_or(""),
                row["reading"]["action"].as_str().unwrap_or(""),
                why
            );
            json!({"key":s.key,"file":row["file"],"source":row["file"],"sha256":sha,"fromTicks":from,"durationTicks":s.duration_ticks,
              "startTicks":s.start_ticks,"receipt":receipt,"score":score,"label":row["source"]["label"],"reason":why,
              "cardSha256":row["source"]["cardSha256"],"audio":measurement,"sampleTicks":point,"reading":row["reading"],
              "candidateCount":candidates.len(),"eligible":"internal-preview","alternatives":candidates.iter().skip(1).take(3).map(|c|json!({"receipt":c.1,"label":c.3["source"]["label"],"score":c.0,"source":c.3["file"]})).collect::<Vec<_>>()})
        };
        if plan.is_some() {
            ensure!(picks[i]["fromTicks"] == v["fromTicks"], "选镜证据已变化");
            v["candidateCount"] = picks[i]["matches"].clone();
            v["reason"] = json!(format!(
                "{} · {} · {}",
                s.purpose,
                s.query,
                picks[i]["reason"].as_str().unwrap_or("")
            ));
        }
        last = v["label"].as_str().unwrap_or("").into();
        seen.insert(v["sha256"].as_str().unwrap_or_default().into());
        let receipt = v["receipt"].as_str().context("未核实来源")?.to_string();
        if generated.contains(v["sha256"].as_str().unwrap_or("")) {
            v["generated"] = json!(true);
            v["eligible"] = json!("generated-illustration");
        }
        v["locked"] = json!(lock);
        cuts.push(Cut {
            key: s.key.clone(),
            element_id: id(),
            shot_id: receipt.clone(),
            source_id: v["sha256"].as_str().unwrap_or("").into(),
            release_id: format!("preview-{receipt}"),
            start_ticks: s.start_ticks,
            duration_ticks: s.duration_ticks,
            trim_start: 0,
            source_duration: None,
            caption: String::new(),
            locked: lock,
            keep_original_audio: false,
            reason: v["reason"].as_str().unwrap_or("").into(),
        });
        origins.push(v);
    }
    Ok((origins, cuts))
}
#[cfg(test)]
mod tests {
    #[test]
    fn product_independent() {
        assert_eq!(super::purpose("打开瓶盖", "展示"), "打开瓶盖");
        assert_eq!(super::purpose("", "收尾"), "收尾 包装 正面");
    }
}
