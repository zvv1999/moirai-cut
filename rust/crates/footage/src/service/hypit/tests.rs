use super::*;

fn source() -> Source {
    serde_json::from_value(
        json!({"id":"original","name":"茶.mp4","product":"A","batch":"b",
        "sha256":"aaa","path":"original.mp4","durationTicks":5*TICKS,"width":360,"height":640,
        "fps":30.0,"colorTransfer":"bt709","rotation":0,"status":"review","createdAt":1}),
    )
    .unwrap()
}
fn detection(pairs: &[(f64, f64)]) -> Detection {
    Detection {
        sample_rate: 30,
        threshold: THRESHOLD,
        candidates: pairs
            .iter()
            .map(|&(at, score)| Candidate { at, score })
            .collect(),
    }
}
#[test]
fn frame_snap_strongest_neighbor_and_short_tail_keep_continuity() {
    let s = source();
    let out = split(
        &s,
        detection(&[
            (0.033, 0.3),
            (1.0, 0.2),
            (1.067, 0.7),
            (1.10, 0.1),
            (4.9, 0.9),
        ]),
    )
    .unwrap();
    assert_eq!(out.segments.len(), 2);
    assert_eq!(out.segments[0].start_ticks, 0);
    assert_eq!(out.segments[0].end_ticks, 32 * TICKS / 30);
    assert_eq!(out.segments[1].start_ticks, 32 * TICKS / 30);
    assert_eq!(out.segments[1].end_ticks, 5 * TICKS);
    assert_eq!(out.segments[1].change, Some(0.7));
}
#[test]
fn no_cuts_means_one_full_shot_and_malformed_output_is_rejected() {
    let s = source();
    let out = split(&s, detection(&[])).unwrap();
    assert_eq!(out.segments.len(), 1);
    assert_eq!(
        (out.segments[0].start_ticks, out.segments[0].end_ticks),
        (0, 5 * TICKS)
    );
    assert!(split(&s, detection(&[(2., 0.3), (1., 0.1)])).is_err());
    assert!(split(&s, detection(&[(1., 1.5)])).is_err());
    assert!(split(&s, detection(&[(100., 0.3)])).is_err());
}

#[test]
fn selection_is_transactional_scoped_and_preserves_manual_changes() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("test.sqlite")).unwrap();
    let s = source();
    let index = split(&s, detection(&[(1.5, 0.2), (3.5, 0.8)])).unwrap();
    store.put("source", &s.id, &s).unwrap();
    store.put(INDEX, &s.id, &index).unwrap();
    let save = |indices: &[usize], revision: &str| {
        store.transaction(|db| {
            save_selection(
                db,
                &s.id,
                Selection {
                    revision: revision.to_string(),
                    indices: indices.iter().copied().collect(),
                },
            )
        })
    };
    assert!(save(&[0, 9], &index.revision).is_err());
    assert!(save(&[1], "other").is_err());
    assert!(store.list::<Shot>("shot").unwrap().is_empty());
    let result = save(&[0, 0, 2], &index.revision).unwrap();
    assert_eq!(result["created"], 2);
    assert!(result["index"]["segments"][1]["shotId"].is_null());
    let key = result["shotIds"][0].as_str().unwrap();
    let mut shot: Shot = store.get("shot", key).unwrap();
    assert_eq!((shot.start_ticks, shot.end_ticks), (0, TICKS * 3 / 2));
    assert!(!shot.is_featured && !shot.keep_original_audio);
    shot.name = "保留".into();
    shot.is_featured = true;
    shot.start_ticks = TICKS / 2;
    store.put("shot", key, &shot).unwrap();
    assert_eq!(save(&[0, 2], &index.revision).unwrap()["created"], 0);
    let after: Shot = store.get("shot", key).unwrap();
    assert!(after.is_featured && after.name == "保留" && after.start_ticks == TICKS / 2);
    assert!(store.list::<Job>("job").unwrap().is_empty());
    store
        .transaction(|db| delete_source_records(db, &s.id))
        .unwrap();
    assert!(save(&[1], &index.revision).is_err());
}

#[test]
fn existing_exact_interval_is_reused_and_other_sources_are_untouched() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("CREATE TABLE records (kind TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(kind,id));").unwrap();
    let mut s = source();
    let index = split(&s, detection(&[])).unwrap();
    let prior = manual_shot(&s);
    store::put(&db, "source", &s.id, &s).unwrap();
    store::put(&db, "shot", &prior.id, &prior).unwrap();
    store::put(&db, INDEX, &s.id, &index).unwrap();
    let res = save_selection(
        &db,
        &s.id,
        Selection {
            indices: BTreeSet::from([0]),
            revision: index.revision,
        },
    )
    .unwrap();
    assert_eq!(res["created"], 0);
    assert_eq!(res["shotIds"][0], prior.id);
    s.sha256 = "changed".into();
    assert!(saved(&db, &s).is_err());
}
