use super::*;

fn setup(db: &Connection) -> Result<Input> {
    let src: Source = serde_json::from_value(
        json!({"id":"test","name":"example.mp4","product":"hint","batch":"qa",
 "sha256":"sha","path":"raw","durationTicks":8*TICKS,"width":360,"height":640,"fps":30.,"colorTransfer":"bt709","rotation":0,"status":"review","createdAt":1}),
    )?;
    store::put(db, "source", &src.id, &src)?;
    for i in 0..8 {
        let mut s = manual_shot(&src);
        s.start_ticks = i * TICKS;
        s.end_ticks = (i + 1) * TICKS;
        s.status = "published".into();
        s.name = format!("商品 {i}");
        s.revision = 4;
        let mut job = Job::new("publish", &s.id, 3);
        job.status = "succeeded".into();
        store::put(db, "shot", &s.id, &s)?;
        store::put(db, "job", &job.id, &job)?;
    }
    let slots = (0..5)
        .map(|i| json!({"key":format!("cut{i}"),"startTicks":i*TICKS,"durationTicks":TICKS}))
        .collect::<Vec<_>>();
    assets::update(
        db,
        serde_json::from_value(
            json!({"id":"rule","name":"A","kind":"rule","baseRevision":0,"content":{"slots":slots}}),
        )?,
    )?;
    Ok(serde_json::from_value(
        json!({"rule":{"id":"rule","revision":1},"name":"试剪","mode":"reference","requestId":"test"}),
    )?)
}
fn dbtest(f: impl FnOnce(&Connection, Input) -> Result<()>) -> Result<()> {
    let s = Store::open(Path::new(":memory:"))?;
    s.transaction(|db| f(db, setup(db)?))
}
#[test]
fn pinned_revisions_and_idempotent_requests_survive_template_edits() -> Result<()> {
    dbtest(|db, mut input| {
        let a = create(db, input.clone())?;
        assert_eq!(a.cuts.len(), 5);
        let edit = json!({"id":"rule","name":"B","kind":"rule","baseRevision":1,"content":{"slots":[{"key":"one","durationTicks":120000}]}});
        assets::update(db, serde_json::from_value(edit.clone())?)?;
        assert!(assets::update(db, serde_json::from_value(edit)?).is_err());
        assert_eq!(create(db, input.clone())?.id, a.id);
        input.rule.revision = 2;
        assert!(create(db, input.clone()).is_err());
        input.request_id = "new".into();
        assert_eq!(create(db, input)?.cuts.len(), 1);
        assert_eq!(get_version(db, &a.input.rule)?.name, "A");
        Ok(())
    })
}
#[test]
fn locking_freezes_element_ids_and_rejects_new_word_timing() -> Result<()> {
    dbtest(|db, mut input| {
        let a = create(db, input.clone())?;
        input.request_id = "branch".into();
        input.mode = "variation".into();
        input.base_task = a.id.clone();
        input.lock_numbers = vec![1, 3, 5];
        let b = create(db, input.clone())?;
        assert_eq!(b.cuts.len(), 5);
        for (n, (before, after)) in a.cuts.iter().zip(&b.cuts).enumerate() {
            assert_eq!(before.release_id == after.release_id, n % 2 == 0);
            assert_eq!(before.element_id == after.element_id, n % 2 == 0);
            assert_eq!(before.start_ticks, after.start_ticks);
        }
        input.request_id = "retime".into();
        input.mode = "script".into();
        input.words = (0..5)
            .map(|i| Alignment {
                key: format!("cut{i}"),
                text: "词".into(),
                start_ticks: i * TICKS / 2,
                end_ticks: (i + 1) * TICKS / 2,
            })
            .collect();
        assert!(create(db, input.clone()).is_err());
        input.lock_numbers.clear();
        let timed = create(db, input)?;
        assert_eq!(timed.cuts[4].start_ticks, 2 * TICKS);
        assert_eq!(timed.cuts[4].caption, "词");
        Ok(())
    })
}
#[test]
fn missing_sku_creates_explicit_gaps_and_does_not_checkout() -> Result<()> {
    dbtest(|db, mut input| {
        input.product_id = "hint".into();
        let a = create(db, input)?;
        assert_eq!(a.gaps.len(), 5);
        assert!(
            change_run(
                db,
                &a.id,
                Change {
                    base_revision: 1,
                    event: Event::Checkout
                }
            )
            .is_err()
        );
        Ok(())
    })
}
#[test]
fn external_attempt_must_be_reconciled_before_retry_and_checkout() -> Result<()> {
    dbtest(|db, input| {
        let a = create(db, input)?;
        let emit = |n, event| {
            change_run(
                db,
                &a.id,
                Change {
                    base_revision: n,
                    event,
                },
            )
        };
        let mut t = External {
            step: "overlay".into(),
            provider_ref: "platform".into(),
            job_ref: "a".into(),
            state: "unknown".into(),
            cost_state: "unknown".into(),
            output_ref: String::new(),
        };
        let send = |n, t| emit(n, Event::External { task: t });
        send(1, t.clone())?;
        assert!(emit(2, Event::Checkout).is_err());
        t.job_ref = "b".into();
        assert!(send(2, t.clone()).is_err());
        t.job_ref = "a".into();
        t.state = "done".into();
        t.output_ref = "result".into();
        send(2, t)?;
        emit(3, Event::Pause)?;
        assert!(emit(3, Event::Resume).is_err());
        emit(4, Event::Resume)?;
        emit(5, Event::Checkout)?;
        emit(
            6,
            Event::Failure {
                message: "中断".into(),
            },
        )?;
        assert_eq!(emit(7, Event::Resume)?.status, "ready");
        Ok(())
    })
}
#[test]
fn project_tracks_require_verified_primary_timing_and_never_use_a_preview() -> Result<()> {
    let t = json!({"type":"video","segments":[{"id":"c","target_timerange":{"start":0,"duration":1666667}}]});
    assert!(reference::parse(&json!({"preview":"film.mp4"}), None).is_err());
    let d = json!({"tracks":[t,t]});
    assert!(reference::parse(&d, None).is_err());
    let (s, info) = reference::parse(&d, Some(1))?;
    assert_eq!(s[0].duration_ticks, 200000);
    assert_eq!(info["track"], 1);
    Ok(())
}

#[test]
fn preview_requires_named_group_and_fresh_semantics_and_cannot_seed_regular_runs() -> Result<()> {
    dbtest(|db, mut input| {
        input.mode = "preview".into();
        assert!(create(db, input.clone()).is_err());
        input.review_source_product = "hint".into();
        let out = create(db, input.clone())?;
        assert_eq!(out.gaps.len(), 5);
        input.request_id = "other".into();
        input.mode = "reference".into();
        assert!(create(db, input).is_err());
        Ok(())
    })
}

#[test]
fn exact_source_offsets_bind_to_releases_and_cannot_change_a_lock() -> Result<()> {
    dbtest(|db, mut input| {
        let base = create(db, input.clone())?;
        input.request_id = "precise".into();
        input.source_offsets.insert("cut0".into(), 0);
        assert!(create(db, input.clone()).is_err());
        input
            .choices
            .insert("cut0".into(), base.cuts[0].release_id.clone());
        for bad in [-1, 1, i64::MAX] {
            input.source_offsets.insert("cut0".into(), bad);
            assert!(create(db, input.clone()).is_err());
        }
        input.source_offsets.insert("cut0".into(), 0);
        let shot = create(db, input.clone())?;
        assert_eq!(shot.cuts[0].trim_start, 0);
        input.mode = "variation".into();
        input.request_id = "moved-lock".into();
        input.base_task = shot.id;
        input.lock_numbers = vec![1];
        input.source_offsets.insert("cut0".into(), 1);
        assert!(create(db, input).is_err());
        Ok(())
    })
}

#[test]
fn bounded_visual_rate_must_preserve_locks_and_source_edges() -> Result<()> {
    dbtest(|db, mut input| {
        let first = create(db, input.clone())?;
        input.request_id = "slow-cut".into();
        input
            .choices
            .insert("cut0".into(), first.cuts[0].release_id.clone());
        input.source_durations.insert("cut0".into(), 90000);
        assert!(create(db, input.clone()).is_err());
        input.source_offsets.insert("cut0".into(), 30001);
        assert!(create(db, input.clone()).is_err());
        input.source_offsets.insert("cut0".into(), 30000);
        for invalid in [0, 77999, 120001, i64::MAX] {
            input.source_durations.insert("cut0".into(), invalid);
            assert!(create(db, input.clone()).is_err());
        }
        input.source_durations.insert("cut0".into(), 90000);
        let run = create(db, input.clone())?;
        assert_eq!(run.cuts[0].source_duration, Some(90000));
        input.mode = "variation".into();
        input.base_task = run.id;
        input.lock_numbers = vec![1];
        input.request_id = "rate-lock".into();
        input.source_durations.insert("cut0".into(), 86000);
        assert!(create(db, input).is_err());
        Ok(())
    })
}
