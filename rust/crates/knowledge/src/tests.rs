use super::*;

fn sample() -> Value {
    json!({"shots":[{"startMs":0,"durationMs":420,"text":"旧商品 名称","effect":true},
 {"startMs":420,"durationMs":500},{"startMs":920,"durationMs":2000,"emphasis":true}],
 "phases":[{"through":2,"role":"引入","intent":"反差","visual":"动作","framing":"近景","minBeats":2,"reason":"先后两句相反"},
 {"through":3,"role":"证明","intent":"可见结果","visual":"纹理","framing":"特写","reason":"停留在细节"}]})
}
fn policy() -> Value {
    execute(&json!({"action":"distill","samples":[sample()]})).unwrap()["policy"].clone()
}
fn target(sec: f64) -> Value {
    json!({"sku":"独立商品","seconds":sec,"script":[{"role":"引入","text":"再看一眼","cues":["拿起","放下"]},{"role":"证明","text":"质地如何","cues":["细节"]}]})
}
#[test]
fn evidence_stays_outside_portable_rule() -> Result<()> {
    let v = policy();
    for forbidden in [
        "旧商品",
        "durationMs",
        "startMs",
        "reason",
        "through",
        "referenceId",
        "shots",
        "sha256",
    ] {
        assert!(!v.to_string().contains(forbidden));
    }
    assert_eq!(v["phases"][0]["secondsPerCut"], 0.46);
    assert_eq!(v["phases"][1]["emphasis"], 1.);
    assert_eq!(v["phases"][0]["effectRate"], 0.5);
    let mut malicious = v.clone();
    malicious["path"] = json!("/hidden/source");
    assert!(validate(&malicious).is_err());
    Ok(())
}
#[test]
fn no_video_fallback_hidden_tracks_and_bad_ranges() {
    assert!(execute(&json!({"action":"inspect","draft":{"preview":"in.mp4"}})).is_err());
    let v = json!({"type":"video","segments":[{"target_timerange":{"duration":500000}}]});
    let q = json!({"action":"inspect","draft":{"tracks":[v,v,{"type":"text","segments":[{"visible":false}]}]}});
    assert!(execute(&q).is_err());
    let mut specific = q;
    specific["track"] = json!(1);
    let o = execute(&specific).unwrap();
    assert_eq!(o["shots"][0]["text"], "");
    assert_eq!(o["activeMs"], 500);
}
#[test]
fn cross_sample_conflict_is_not_an_average() {
    let a = sample();
    let mut b = a.clone();
    assert!(execute(&json!({"action":"distill","samples":[a,b]})).is_err());
    b["shots"][2]["durationMs"] = json!(30000);
    assert!(execute(&json!({"action":"distill","samples":[a,b]})).is_err());
    b["phases"][1]["through"] = json!(2);
    assert!(execute(&json!({"action":"distill","samples":[b]})).is_err());
}
#[test]
fn different_scripts_and_lengths_reflow_with_frame_exact_boundaries() -> Result<()> {
    let p = policy();
    let mut count = 0;
    for sec in [2., 4., 16.] {
        let plan = execute(&json!({"action":"apply","policy":p,"target":target(sec)}))?;
        let mut end = 0;
        for s in plan["shots"].as_array().unwrap() {
            assert_eq!(s["startTicks"], end);
            end += s["durationTicks"].as_i64().unwrap();
            assert_eq!(end % 4000, 0);
        }
        assert_eq!(end, sec as i64 * 120000);
        assert!(plan["shots"].as_array().unwrap().len() > count);
        assert!(plan["sections"][0]["count"].as_i64().unwrap() >= 2);
        count = plan["shots"].as_array().unwrap().len();
    }
    Ok(())
}
#[test]
fn edits_affect_the_execution_only_where_requested() -> Result<()> {
    let p = policy();
    let changed = execute(
        &json!({"action":"tune","policy":p,"patch":{"phases":[{"role":"证明","pace":2.}]}}),
    )?;
    let a = execute(&json!({"action":"apply","policy":p,"target":target(16.)}))?;
    let b = execute(&json!({"action":"apply","policy":changed["policy"],"target":target(16.)}))?;
    assert_eq!(a["sections"][0], b["sections"][0]);
    assert_ne!(a["sections"][1]["count"], b["sections"][1]["count"]);
    assert!(execute(&json!({"action":"tune","policy":p,"patch":{"files":[]}})).is_err());
    assert!(execute(&json!({"action":"tune","policy":p,"patch":{"pace":-3}})).is_err());
    Ok(())
}
#[test]
fn no_weak_or_other_product_fill_and_scarce_shots_are_reserved() -> Result<()> {
    let plan = json!({"format":"moirai.edit-plan@1","clock":120000,"distinctSources":true,"sku":"A",
 "shots":[{"query":"开箱","durationTicks":64000},{"query":"按压","durationTicks":64000}]});
    let item = |id: &str, sku: &str, label: &str| json!({"id":id,"sku":sku,"source":id,"description":label,"label":label,"framing":"近","atTicks":0,"fromTicks":0,"endTicks":120000});
    let a = item("one", "A", "开箱 按压");
    let b = item("two", "B", "开箱");
    let c = item("three", "A", "无关");
    let d = item("four", "A", "开箱");
    let gap = execute(&json!({"action":"select","plan":plan,"candidates":[a,b,c]}))?;
    assert_eq!(gap["complete"], false);
    let good = execute(&json!({"action":"select","plan":plan,"candidates":[a,b,c,d]}))?;
    assert_eq!(good["picks"][0]["receipt"], "four");
    assert_eq!(good["picks"][1]["receipt"], "one");
    Ok(())
}
