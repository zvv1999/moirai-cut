import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from auto import check_receipt,repair
from dialogue import display_words
from reference_io import reference
from scan_audio import digest

class WorkDriver(unittest.TestCase):
    def test_identity_and_localized_repair(self):
        with tempfile.TemporaryDirectory() as root:
            p=Path(root)/'proof.json'
            item=dict(id="slot",cardSha256="card",durationTicks=4000)
            r=dict(id="slot",cardSha256="card",evidence="遮挡",clear=True,skuCorrect=True,
                   unobstructed=False,different=True,atTicks=3999)
            p.write_text(json.dumps(r))
            self.assertEqual(check_receipt(p,item),["occluded"])
            for v in [dict(id="old"),dict(cardSha256="wrong"),dict(atTicks=4000),dict(clear=1),dict(evidence=" ")]:
                p.write_text(json.dumps({**r,**v}))
                with self.assertRaises(ValueError):check_receipt(p,item)

    def test_adjacent_duplicate_excludes_prior_source_without_touching_other_slots(self):
        h=dict(task="prior",issues=[dict(locked=False,shot=2,reasons=["duplicate"])],
               items=[dict(label="hand",source="1"),dict(label="hand",source="2"),dict(label="cup",source="3")])
        job=dict(exclusions=["4"],lockNumbers=[1])
        result=repair(job,h)
        self.assertEqual(result["replace"],[2])
        self.assertEqual(result["avoidLabels"],{"2":["cup","hand"]})
        self.assertEqual(result["exclusions"],["2","4"])
        self.assertNotIn("repairTask",job)
        h['issues'][0]['locked']=True
        with self.assertRaises(ValueError):repair(job,h)

    def test_pronunciation_uses_exact_observed_time_span(self):
        line=dict(spoken="崇庆茶。",display="重庆茶。")
        words=[dict(text=w,startTicks=a,endTicks=b)for w,a,b in [('崇',0,300),('庆',310,650),('茶',720,900)]]
        result=display_words(line,words,{'重':'中','重庆':'崇庆'})
        self.assertEqual(result[0],dict(text='重庆',startTicks=0,endTicks=650))
        with self.assertRaises(ValueError):display_words(line,words[:-1],{'重庆':'崇庆'})

    def test_alternate_never_uses_a_preview_or_an_unrelated_source_hash(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder);src=root/'example.jypack';src.write_bytes(b'opaque')
            (root/'preview.mp4').write_bytes(b'not a timeline')
            cfg=dict(references=[str(src)])
            with self.assertRaisesRegex(ValueError,'官方剪映'):reference(cfg,0)
            cfg['readableDrafts']={'0':dict(sourceSha256=digest(src),path=str(root),evidence='export-test')}
            with self.assertRaisesRegex(ValueError,'官方剪映'):reference(cfg,0)
            (root/'draft_content.json').write_text(json.dumps(dict(duration=1000000,tracks=[dict(type="video",segments=[
                dict(id="one",target_timerange=dict(start=0,duration=1000000))])],materials={})))
            self.assertEqual(reference(cfg,0)['origin']['officialSource']['sha256'],digest(src))
            src.write_bytes(b'changed')
            with self.assertRaisesRegex(ValueError,'未绑定'):reference(cfg,0)

if __name__=='__main__':unittest.main()
