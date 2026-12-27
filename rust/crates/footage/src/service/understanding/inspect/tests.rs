use super::*;
#[test]
fn srt_preserves_cues_and_overlapping_shots() {
    let mut doc=transcript::from_srt("\u{feff}1\r\n00:00:00,000 --> 00:00:02,100\r\n示例茶\r\n\r\n2\r\n00:00:02,100 --> 00:00:03,000\r\n开盒","zh").unwrap();
    assert_eq!(doc.check("s", 3.).unwrap(), 2);
    let words: Vec<_> = doc.passages.into_iter().flat_map(|p| p.words).collect();
    assert_eq!(spoken(&words, 0, 252000), "示例茶");
    assert_eq!(spoken(&words, 252000, 360000), "开盒");
    assert_eq!(spoken(&words, 250000, 260000), "示例茶开盒");
}
#[test]
fn bad_cues_and_foreign_sources_are_rejected() {
    assert!(transcript::from_srt("01:62:37,000 --> 01:62:37,030\nX", "zh").is_err());
    let mut doc = transcript::from_srt("00:00:02,000 --> 00:00:07,000\nX", "zh").unwrap();
    assert!(doc.check("x", 2.).is_err());
    let mut doc:transcript::Document=serde_json::from_value(json!({"format":"hypit.transcript@1","source":"a".repeat(64),"passages":[{"words":[{"text":"X"}]}]})).unwrap();
    assert!(doc.check("b", 10.).is_err());
    assert_eq!(doc.check(&"a".repeat(64), 10.).unwrap(), 1);
    assert_eq!(spoken(&doc.passages[0].words, 0, 100000), "");
}
#[test]
fn cannot_overwrite_another_edit() {
    let old = json!({"revision":"v2"});
    assert!(transcript::can_save(Some(&old), Some("v1"), "v3").is_err());
    assert!(transcript::can_save(Some(&old), None, "v3").is_err());
    assert!(!transcript::can_save(Some(&old), None, "v2").unwrap());
    assert!(transcript::can_save(Some(&old), Some("v2"), "v3").unwrap());
}
#[test]
fn only_safe_bounded_media_requests() {
    let valid = |mut v: Value| {
        v["sourceSha256"] = json!("sha");
        serde_json::from_value::<study::Study>(v).is_ok_and(|q| q.check(30., 30.).is_ok())
    };
    assert!(valid(json!({"kind":"tile","frames":5})));
    assert!(valid(
        json!({"kind":"tiles","everyFrame":true,"spans":[{"start":0,"end":2}]})
    ));
    assert!(valid(
        json!({"kind":"locate","transcriptRevision":"x","at":[0.1]})
    ));
    assert!(!valid(json!({"kind":"frames","at":[30.0]})));
    assert!(!valid(json!({"kind":"tile","every":0.000001})));
    assert!(!valid(json!({"kind":"tiles","everyFrame":true})));
    assert!(!valid(
        json!({"kind":"clip","spans":[{"start":1,"end":3},{"start":2,"end":4}]})
    ));
    assert!(!valid(
        json!({"kind":"audio","spans":[{"start":0,"end":2}],"to":"../a"})
    ));
    assert!(!valid(json!({"kind":"tile","phrase":"茶"})));
}
#[test]
fn regions_require_a_bound_set_of_frames() {
    let mut q = json!({"sourceSha256":"x","kind":"regions","projection":{"frameDigest":"f".repeat(64),"width":1080,"height":1920,"fit":"cover","series":[{"id":"box","boxes":[null,[0.1,0.1,0.5,0.6]]}]}});
    let check = |v: Value| {
        serde_json::from_value::<study::Study>(v).is_ok_and(|s| s.check(30., 30.).is_ok())
    };
    assert!(check(q.clone()));
    q["projection"]["frameDigest"] = json!("../frames");
    assert!(!check(q));
}

#[test]
fn transcript_stays_native_except_at_the_component_boundary() {
    for tag in ["moirai.transcript@1", "hypit.transcript@1"] {
        let mut d:transcript::Document=serde_json::from_value(json!({"format":tag,
            "source":"a".repeat(64),"passages":[{"words":[{"text":"茶","start_seconds":0.1,"end_seconds":0.8}]}]})).unwrap();
        assert_eq!(d.check(&"a".repeat(64), 1.).unwrap(), 1);
        let adapter: Value = serde_json::from_slice(&d.for_component().unwrap()).unwrap();
        assert_eq!(adapter["format"], "hypit.transcript@1");
        assert_eq!(
            serde_json::to_value(&d).unwrap()["format"],
            "moirai.transcript@1"
        );
        assert_eq!(
            transcript::public_head(json!({"origin":tag}))["origin"],
            "moirai.transcript@1"
        );
    }
}
