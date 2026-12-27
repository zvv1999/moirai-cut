"""All files here are generated in isolated, empty directories."""
import json,sys,tempfile,unittest,copy,hashlib,base64
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from reference_io import inventory,read_project
from work_dispatch import dispatch,submit
from scan_audio import digest
from job_driver import materialize,approvals,Pending,refill
from cut_io import key_of

class NativeWork(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name).resolve()
        self.work=self.root/'work'
        self.work.mkdir()
        self.library=self.root/'exports'
        self.library.mkdir()
        self.src=self.root/'source.jypack'
        self.src.write_bytes(b'opaque')
        self.config=dict(libraryId='local',sku='A',references=[str(self.src)],officialDraftRoot=str(self.library))
    def test_redispatch_checks_cards_without_rescanning_offline_originals(self):
        from auto import next_intake_batch
        cards=self.work/'cards'
        cards.mkdir()
        sha='a'*64
        files={'file.mov':sha}
        items=[]
        for i in range(3):
            ticks=[7*i+k for k in [1,3,5]]
            uid=key_of(["take-v1",sha,ticks,"file.mov"])
            path=cards/(uid+'.jpg')
            path.write_bytes(('card'+str(i)).encode())
            items.append(dict(file="file.mov",originalSha256=sha,id=uid,sampleTicks=ticks,
                originalStartTicks=i*7,originalEndTicks=i*7+7,cardSha256=digest(path)))
        config=dict(self.config,workBatchSize=1,workParallelism=1)
        task=dict(id="work-1",stage="work-intake",status="waiting")
        queue=dict(libraryId="local",files=files,pending=items)
        manifest=self.work/'queue.json'
        manifest.write_text(json.dumps(queue))
        prior=self.work/'status.json'
        prior.write_text(json.dumps(dict(workTask=task["id"],stage=task["stage"])))
        for i,row in enumerate(items):
            result=next_intake_batch(config,self.work,task)
            self.assertEqual(result["pending"],3-i)
            self.assertEqual(result["batches"][0]["ids"],[row["id"]])
            prior.write_text(json.dumps(dict(result,workTask=task["id"])))
            manifest.write_text(json.dumps(dict(queue,pending=items[1:])))
            with self.assertRaisesRegex(ValueError,"清单发生变化"):
                next_intake_batch(config,self.work,task)
            manifest.write_text(json.dumps(queue))
            ticket=result["batches"][0]["ticket"]
            answer=dict(id=row["id"],cardSha256=row["cardSha256"],label="test",framing="close",
                reading=dict(action="text",intent="text",text="",frame=2,role="展示",terms=["test"]))
            for change in ({"frame":4},{"role":"bad"},{"terms":[]},{"extra":1}):
                wrong=dict(answer,reading=dict(answer["reading"],**change))
                with self.assertRaisesRegex(ValueError,"画面"):
                    submit(self.work,ticket,[wrong],config)
            self.assertFalse((cards/(row["id"]+'.json')).exists())
            submit(self.work,ticket,[answer],config)
        self.assertIsNone(next_intake_batch(config,self.work,task))

    def test_review_queue_resumes_only_unchanged_cards_and_prepared(self):
        from auto import next_review_batch
        base=self.work/'review-cards'
        base.mkdir()
        first=self.work/'01'
        first.mkdir()
        plan=first/'prepared.json'
        plan.write_text('[]')
        items=[]
        for i in range(2):
            image=base/f"{i}.jpg"
            image.write_bytes(str(i).encode())
            items.append(dict(id=key_of(i),cardSha256=digest(image),picture=str(image),
                    previousPicture=str(base/'0.jpg') if i else None,durationTicks=4000))
        task=dict(id="review-1",status="waiting",stage="work-review")
        reviews=[dict(prepared=digest(plan),items=items)]
        (self.work/'review-queue.json').write_text(json.dumps(reviews))
        state=self.work/'status.json'
        state.write_text(json.dumps(dict(stage=task["stage"],workTask=task["id"],queueHash=key_of(reviews),round=1)))
        config=dict(self.config,workBatchSize=1,workParallelism=1)
        plan.write_text('changed')
        with self.assertRaisesRegex(ValueError,"选镜改变"):
            next_review_batch(config,self.work,task)
        plan.write_text('[]')
        for i,item in enumerate(items):
            result=next_review_batch(config,self.work,task)
            self.assertEqual(result["pending"],2-i)
            batch=result["batches"][0]
            self.assertEqual(batch["ids"],[item["id"]])
            answer=dict(id=item["id"],cardSha256=item["cardSha256"],skuCorrect=True,
                        clear=False,unobstructed=True,different=True,evidence="test negative",atTicks=10)
            submit(self.work,batch["ticket"],[answer],config)
            state.write_text(json.dumps(dict(result,workTask=task["id"])))
        self.assertIsNone(next_review_batch(config,self.work,task))
        (base/'0.jpg').write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError,"复核依据"):
            next_review_batch(config,self.work,task)

    def draft(self):
        target=self.library/'source'
        target.mkdir()
        doc=target/'draft_content.json'
        videos=[dict(id='one',path='one.mp4')]
        (target/'one.mp4').write_bytes(b'media identity only')
        def track(duration):
            return dict(type='video',segments=[dict(id='v',material_id='one',target_timerange=dict(start=0,duration=duration))])
        doc.write_text(json.dumps(dict(duration=2000000,tracks=[track(800000),track(2000000)],materials=dict(videos=videos))))
        return doc
    def check(self):
        return inventory(copy.deepcopy(self.config),self.work)[0]
    def test_new_export_only_and_changes_are_rejected(self):
        self.assertIn('blocked',self.check())
        p=self.draft()
        value=self.check()
        self.assertEqual(value['origin']['mainTrack'],1)
        self.assertEqual(value['origin']['secondaryVideoTracks'],[0])
        self.assertEqual(value['origin']['officialSource']['sha256'],digest(self.src))
        self.assertEqual(value,self.check())
        (p.parent/'one.mp4').write_bytes(b'changed')
        self.assertIn('blocked',self.check())
    def test_tied_tracks_require_selection(self):
        p=self.draft()
        obj=json.loads(p.read_text())
        obj['tracks'][0]=obj['tracks'][1]
        p.write_text(json.dumps(obj))
        with self.assertRaisesRegex(ValueError,'多条视频轨'):read_project(p)
        self.assertEqual(read_project(p,0)['origin']['mainTrack'],0)
    def test_old_draft_and_changed_source_are_rejected(self):
        self.draft()
        self.assertIn("blocked",self.check())
        self.assertIn("blocked",self.check())
        self.src.write_bytes(b'new data')
        self.assertIn("已变化",self.check()['blocked'])
    def test_leases_skip_busy_receipts_and_refuse_false_or_partial_approval(self):
        base=self.work/'review-cards'
        base.mkdir()
        def item(i):
            uid=key_of(i)
            pic=base/(uid+'.jpg')
            pic.write_bytes(bytes([i]))
            return dict(id=uid,picture=str(pic),cardSha256=digest(pic),durationTicks=4000)
        rows=[item(i) for i in range(9)]
        def run():return dispatch(self.work,dict(self.config,workParallelism=2,workBatchSize=3),'work-review',rows)
        first=run()
        self.assertEqual(len(first['batches']),2)
        self.assertEqual(run()['batches'],[])
        batch=first['batches'][0]
        answers=[dict(id=r['id'],cardSha256=r['cardSha256'],clear=False,skuCorrect=False,different=True,
                unobstructed=True,atTicks=123,evidence='test negative')for r in rows[:3]]
        for invalid in (answers[:1],[dict(v,fixture=True)for v in answers],[dict(v,cardSha256='old')for v in answers]):
            with self.assertRaises(ValueError):submit(self.work,batch['ticket'],invalid,self.config)
        with self.assertRaisesRegex(ValueError,'工单与识别批次'):
            submit(self.work,batch['ticket'],answers,dict(self.config,sku="B"))
        self.assertFalse(list(base.glob('*.json')))
        self.assertEqual(submit(self.work,batch['ticket'],answers,self.config)['count'],3)
        with self.assertRaises(ValueError):submit(self.work,batch['ticket'],answers,self.config)
        self.assertEqual(run()['batches'][0]['ids'],[r['id']for r in rows[-3:]])
    def test_reject_non_matching_approval_and_overwrite(self):
        p=self.root/'approval.json'
        p.write_text(json.dumps(dict(libraryId='local',sku='other')))
        with self.assertRaises(ValueError):approvals(dict(self.config,approvalFile=str(p)))
        raw=b'candidate'
        sha=hashlib.sha256(raw).hexdigest()
        path=self.work/'voice.wav'
        materialize(self.work,path.name,base64.b64encode(raw),sha)
        path.write_bytes(b'tampered')
        with self.assertRaises(ValueError):materialize(self.work,path.name,base64.b64encode(raw),sha)
    def test_no_generation_for_evidence_locked_or_unapproved_slots(self):
        item=dict(index=0,shot=1,ticks=120000)
        for spec,locks in [({},[]),(dict(illustrationOnly=True,claim='特色'),[]),
                           (dict(illustrationOnly=True,prompt='实拍'),[]),(dict(illustrationOnly=True),[1])]:
            state=dict(jobs=[dict(supplement=dict(slots={'1':spec}),lockNumbers=locks)])
            with self.assertRaisesRegex(Pending,'needs-capture'):refill(self.config,self.work,state,item)

    def test_review_bindings_require_an_explicit_frame_and_decision_per_shot(self):
        from review_pages import parse, layout, groups_for_review
        rows={f'01-{n:02}':dict(job=1,shot=n,id=key_of(n),cardSha256=key_of([n]),
              durationTicks=100,sampleTicks=[15,50,85]) for n in range(1,6)}
        self.assertEqual(layout(rows),{n+'.jpg':n for n in rows})
        self.assertEqual(groups_for_review(rows,{key_of(i) for i in (1,2,5)}),
            [dict(before=None,shots=['01-01','01-02']),dict(before='01-04',shots=['01-05'])])
        all_groups=groups_for_review(rows,{r['id'] for r in rows.values()})
        self.assertEqual([len(g['shots']) for g in all_groups],[4,1])
        self.assertEqual(all_groups[1]['before'],'01-04')
        row='01-04|同款|清晰|遮挡|不同|3|第三格长袖盖住罐身'
        result=parse([row],rows)[key_of(4)]
        self.assertEqual(result['cardSha256'],rows['01-04']['cardSha256'])
        self.assertFalse(result['unobstructed'])
        self.assertEqual(result['atTicks'],85)
        for lines in ([row,row],[row.replace('不同','首镜')],[row.replace('01-04','02-04')],
                      ['01-04|1111|1|'],[row.replace('|3|','|0|')],['批量通过']):
            with self.assertRaises(ValueError):parse(lines,rows)

    def test_changed_review_grid_or_wrong_queue_cannot_be_used(self):
        from review_pages import check_pages,layout
        state=dict(queueHash=key_of(self.config))
        rows={'01-01':dict(id=key_of('clip'),job=1,shot=1,cardSha256=hashlib.sha256(b'A').hexdigest())}
        page=self.work/'01-01.jpg'
        page.write_bytes(b'A')
        meta=dict(**state,pages=layout(rows),ids={'01-01':rows['01-01']['id']},
                  sha256={page.name:digest(page)})
        (self.work/'pages.json').write_text(json.dumps(meta))
        self.assertEqual(check_pages(self.work,state,rows),meta)
        with self.assertRaises(ValueError):check_pages(self.work,dict(queueHash=key_of(8)),rows)
        page.write_bytes(b'B')
        with self.assertRaises(ValueError):check_pages(self.work,state,rows)

    def test_replanned_variations_cannot_reuse_base_rejections(self):
        from auto import align_variations
        base = dict(exclusions=['tea-A'])
        variant = dict(base=0,lockNumbers=[1,3,5],exclusions=['tea-B'])
        jobs = [base,variant,dict(base=1),dict(kind='script')]
        align_variations(jobs)
        self.assertEqual(jobs[1]['exclusions'],['tea-A','tea-B'])
        self.assertEqual(jobs[2]['exclusions'],['tea-A','tea-B'])
        self.assertEqual(jobs[1]['lockNumbers'],[1,3,5])
        self.assertNotIn('exclusions',jobs[3])
        self.assertEqual(variant['exclusions'],['tea-B'])
        before=copy.deepcopy(jobs)
        align_variations(jobs)
        self.assertEqual(jobs,before)

    def test_action_mismatch_rejects_a_clear_unobstructed_clip(self):
        from review_pages import parse
        from auto import check_receipt
        row=dict(id=key_of(1),shot=2,cardSha256=key_of(4),durationTicks=100,sampleTicks=[15,50,85])
        answers=parse(['01-02|错镜|清晰|无遮挡|不同|2|三帧均为空杯，未见要求的倒茶动作'],{'01-02':row})
        receipt=self.work/'observed.json'
        receipt.write_text(json.dumps(answers[row['id']]))
        self.assertEqual(check_receipt(receipt,row),['wrong-action'])
        self.assertEqual(answers[row['id']]['atTicks'],50)
        self.assertTrue(answers[row['id']]['clear'])

    def test_locked_disputes_preserve_evidence_and_do_not_become_approval(self):
        from review_pages import primary,locked_issues,parse
        rows={f'01-{i:02}':dict(id=key_of(i),cardSha256=key_of([i]),shot=i,
            locked=(i==1),durationTicks=100,sampleTicks=[15,50,85]) for i in (1,2)}
        answers=parse(['01-01|错镜|清晰|无遮挡|首镜|1|冲突','01-02|不明|清晰|无遮挡|不同|3|未看清'],rows)
        self.assertEqual(locked_issues(rows,answers),['01-01'])
        state=dict(queueHash=key_of(rows),round=0)
        p=self.work/'review-pages'/('s0-'+state['queueHash'][:8])/'primary.json'
        p.parent.mkdir(parents=True)
        p.write_text(json.dumps(dict(queueHash=state['queueHash'],answers=answers)))
        state['second']=digest(p)
        saved,needed=primary(self.work,state,rows)
        self.assertEqual(needed,{key_of(1)})
        self.assertEqual(saved,answers)
        p.write_text('{}')
        with self.assertRaises(ValueError):primary(self.work,state,rows)
