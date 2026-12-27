use super::*;

fn sample() -> Source {
    serde_json::from_value(
        json!({"id":"test-source","name":"样例礼盒.MP4","product":"推测商品","batch":"test",
        "sha256":"sha","path":"original","durationTicks":8*TICKS,"width":360,"height":640,
        "fps":30.,"colorTransfer":"bt709","rotation":0,"status":"review","createdAt":1}),
    )
    .unwrap()
}

pub(super) fn init(db: &Connection) -> Result<(String, String)> {
    let src = sample();
    let rev = id();
    store::put(db, "source", &src.id, &src)?;
    store::put(
        db,
        "hypit_index",
        &src.id,
        &json!({"sourceId":src.id,"sha256":src.sha256,"revision":rev,
        "engine":hypit::ENGINE,"rate":30,"threshold":0.1,
        "segments":[{"startTicks":0,"endTicks":8*TICKS,"change":null,"shotId":null}]}),
    )?;
    let product = Product {
        id: "p".into(),
        revision: 1,
        alias: "样例礼盒".into(),
        images: vec![],
        appearance: String::new(),
    };
    store::put(db, "product", "p", &product)?;
    let info = describe(db, &src.id)?;
    assert_eq!(info["windows"].as_array().unwrap().len(), 2);
    for i in 0..2 {
        let times = (0..6)
            .map(|n| 4. * (i as f64) + (n as f64 + 0.5) * 4. / 6.)
            .collect::<Vec<_>>();
        store::put(
            db,
            "visual_sheet_v1",
            &format!("{rev}:{i}"),
            &json!({"id":i,"times":times,"engine":"test","digest":"test"}),
        )?;
    }
    Ok((rev, policy(db)?.digest))
}

pub(super) fn data(rev: &str, dictionary: &str) -> Value {
    json!({"revision":rev,"dictionaryId":dictionary,"observations":[{"segment":0,
        "actions":[{"name":"开盒","startSeconds":0.,"endSeconds":3.5,"description":"手部开盒","evidence":"打开红盒",
            "details":{"action":"打开盒盖"},"unsupportedClaims":["茶叶口感"],
            "matches":[{"productId":"p","confidence":0.96,"evidence":"金色圆形商品标识"}]},
            {"name":"取罐","startSeconds":4.,"endSeconds":7.9,"description":"取罐","evidence":"手握罐身",
            "matches":[{"productId":"p","confidence":0.64,"evidence":"部分遮挡"}]}]}]})
}

pub(super) fn submit(store: &Store, input: Value) -> Result<Value> {
    let frames = (0..=240).map(|n| n * TICKS / 30).collect::<Vec<_>>();
    store.transaction(|db| commit(db, "test-source", serde_json::from_value(input)?, &frames))
}

#[test]
fn action_ranges_are_distinct_reusable_and_catalog_requires_product_evidence() -> Result<()> {
    let db = Store::open(Path::new(":memory:"))?;
    let (rev, dict) = db.transaction(init)?;
    let input = data(&rev, &dict);
    let first = submit(&db, input.clone())?;
    assert_eq!(first["created"], 2);
    assert_eq!(submit(&db, input.clone())?["reused"], 1);
    let shots = db.list::<Shot>("shot")?;
    assert!(
        shots
            .iter()
            .all(|s| s.status == "draft" && !s.is_featured && !s.keep_original_audio)
    );
    let query = |v| db.transaction(|c| catalog::lookup(c, &serde_json::from_value(v)?));
    let found = query(json!({"productId":"p","q":"盒盖 红盒"}))?;
    assert_eq!(found["items"][0]["name"], "开盒");
    assert_eq!(query(json!({"productId":"p"}))?["total"], 1);
    assert_eq!(query(json!({"publishedOnly":true}))?["total"], 0);
    assert_eq!(query(json!({"productId":"unmatched"}))?["total"], 1);
    assert_eq!(query(json!({"productId":"推测商品"}))?["total"], 0);
    let batch = query(json!({"sourceProduct":"推测商品","limit":1}))?;
    assert_eq!(batch["sourceProducts"]["推测商品"], 2);
    assert_eq!(batch["actions"]["打开盒盖"], 1);
    assert_eq!(batch["total"], 2);
    assert_eq!(batch["items"].as_array().unwrap().len(), 1);
    assert_eq!(query(json!({"sourceProduct":"其他商品"}))?["total"], 0);
    assert_eq!(query(json!({"action":"打开盒盖"}))?["total"], 1);
    assert_eq!(
        query(json!({"productId":"unmatched","action":"打开盒盖"}))?["total"],
        0
    );
    let view = db.transaction(|c| describe(c, "test-source"))?;
    assert_eq!(view["pending"], json!([]));
    let mut changed = input;
    changed["observations"][0]["actions"][0]["description"] = "覆盖".into();
    assert!(submit(&db, changed).is_err());
    assert_eq!(db.list::<Shot>("shot")?.len(), 2);
    Ok(())
}

#[test]
fn bad_range_tag_product_revision_or_partial_evidence_roll_back_entire_submission() -> Result<()> {
    let db = Store::open(Path::new(":memory:"))?;
    let (rev, dict) = db.transaction(init)?;
    for (path, value) in [
        ("/revision", json!("stale")),
        ("/dictionaryId", json!("stale")),
        ("/observations/0/actions/1/startSeconds", json!(-1.)),
        ("/observations/0/actions/1/endSeconds", json!(9.)),
        (
            "/observations/0/actions/1/matches/0/productId",
            json!("unknown"),
        ),
        ("/observations/0/actions/1/evidence", json!(" ")),
        ("/observations/0/actions/1", json!({"isFeatured":true})),
    ] {
        let mut req = data(&rev, &dict);
        *req.pointer_mut(path).unwrap() = value;
        assert!(submit(&db, req).is_err(), "{path}");
        assert!(db.list::<Shot>("shot")?.is_empty());
    }
    let mut req = data(&rev, &dict);
    req["observations"][0]["actions"][1]["tagEvidence"] = json!([{"tag":"自造标签","reason":"手部","startSeconds":4.0,"endSeconds":5.0,"confidence":0.8}]);
    assert!(submit(&db, req).is_err());
    db.transaction(|c| {
        c.execute("DELETE FROM records WHERE kind='visual_sheet_v1'", [])?;
        Ok(())
    })?;
    assert!(submit(&db, data(&rev, &dict)).is_err());
    assert!(db.list::<Shot>("shot")?.is_empty());
    Ok(())
}

#[test]
fn same_range_is_suggestion_and_no_usable_content_is_cacheable() -> Result<()> {
    let db = Store::open(Path::new(":memory:"))?;
    let (rev, dict) = db.transaction(init)?;
    let mut old = manual_shot(&sample());
    old.end_ticks = TICKS * 7 / 2;
    old.is_featured = true;
    old.name = "人工确认".into();
    db.put("shot", &old.id, &old)?;
    assert_eq!(submit(&db, data(&rev, &dict))?["suggestions"], 1);
    assert_eq!(db.get::<Shot>("shot", &old.id)?.name, "人工确认");
    assert!(db.get::<Shot>("shot", &old.id)?.is_featured);
    let suggestion = db.get::<Suggestion>("analysis_suggestion", &old.id)?;
    assert_eq!(suggestion.shot.name, "开盒");
    let db = Store::open(Path::new(":memory:"))?;
    let (rev, dict) = db.transaction(init)?;
    let skip = json!({"revision":rev,"dictionaryId":dict,"observations":[{"segment":0,"unusableReason":"画面全黑","actions":[]}]});
    assert_eq!(submit(&db, skip.clone())?["created"], 0);
    assert_eq!(submit(&db, skip)?["reused"], 1);
    Ok(())
}
