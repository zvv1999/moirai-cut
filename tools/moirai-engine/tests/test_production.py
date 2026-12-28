import unittest,sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from production_match import match
from production_review import binding

def candidate(code,identity,eligible=True):
    return dict(code=code,row=dict(shotId=identity,originalSha256=identity,cardSha256=identity,id=identity,
        originalStartTicks=10,originalEndTicks=200),frame=2,confidence=99,action="倒水",evidence="水流",text="",
        framing="近景",eligible=eligible,receiptId=identity,atTicks=120)

class PublishedCuts(unittest.TestCase):
    def test_half_frame_uses_rounded_endpoints_and_rejects_a_shifted_cut(self):
        from production_verify import check_boundaries
        doc=dict(fps=30)
        p=dict(settings=dict(fps=dict(numerator=30,denominator=1)))
        cuts=[dict(startTicks=0,durationTicks=1242000),dict(startTicks=1242000,durationTicks=608000)]
        track=[dict(target_timerange=dict(start=a,duration=b))for a,b in [(0,10366667),(10366667,5066666)]]
        self.assertEqual(check_boundaries(doc,p,cuts,track)['endsUs'],[10366667,15433333])
        for key in ['start','duration']:
            track[1]['target_timerange'][key]+=33333
            with self.assertRaisesRegex(ValueError,'切点不一致'):check_boundaries(doc,p,cuts,track)
            track[1]['target_timerange'][key]-=33333
        with self.assertRaisesRegex(ValueError,'帧率'):check_boundaries(dict(fps=24),p,cuts,track)

    def test_fractional_rate_frame_boundary_matches_native_export(self):
        from production_verify import check_boundaries
        p=dict(settings=dict(fps=dict(numerator=30000,denominator=1001)))
        cuts=[dict(startTicks=4004,durationTicks=8008)]
        track=[dict(target_timerange=dict(start=33367,duration=66733))]
        check_boundaries(dict(fps=30000/1001),p,cuts,track)
        with self.assertRaisesRegex(ValueError,'切点'):check_boundaries(dict(fps=30000/1001),p,cuts,[dict(target_timerange=dict(start=33367,duration=66734))])

    def setUp(self):
        self.input=dict(sku='A',locks=[1,3,5])
        self.rows=[candidate('A',str(i))for i in range(12)]
        self.slots=[dict(key=str(i),durationTicks=130,catalogScores={str(n):42 for n in range(12)},cue=dict(any=['倒水']))for i in range(5)]
    def test_locked_variation_never_recycles_old_sources(self):
        source=match(self.input,self.rows,self.slots,'reference')
        result=match(self.input,self.rows,self.slots,'variation',source)
        self.assertEqual([a in source for a in result],[True,False,True,False,True])
    def test_unmatched_text_cannot_bypass_library_ranking(self):
        slots=self.slots[:1]
        slots[0]['catalogScores']={'7':50}
        self.assertEqual(match(self.input,self.rows,slots,'reference'),[self.rows[7]])
        slots[0]['catalogScores']={}
        with self.assertRaises(ValueError):match(self.input,self.rows,slots,'reference')

    def test_neutral_only_on_explicit_context(self):
        rows=[candidate('-',str(i))for i in range(6)]
        with self.assertRaises(ValueError):match(self.input,rows,self.slots,'script')
        self.slots[0]['cue']['neutral']=True
        self.assertEqual(match(self.input,rows,self.slots[:1],'script')[0]['code'],'-')
    def test_unverified_other_sku_and_too_short(self):
        one=self.slots[:1]
        for row in [candidate('B','j'),candidate('A','i',False),candidate('-','l'),candidate('?','u')]:
            with self.assertRaises(ValueError):match(self.input,[row],one,'reference')
        one[0]['durationTicks']=191
        with self.assertRaises(ValueError):match(self.input,self.rows,one,'reference')
    def test_review_stays_inside_sample_window(self):
        s=dict(startTicks=6,endTicks=203,revision=1,tags=[],roles=[],unsupportedClaims=[],recipe={})
        edit=binding(candidate('-','v'),s,{})
        self.assertEqual((edit['startTicks'],edit['endTicks']),(10,200))
        self.assertTrue(edit['skuReview']['agent']['neutral'])
        self.assertFalse(edit['skuReview']['products'])
        self.assertNotIn('keepOriginalAudio',edit)
        self.assertNotIn('isFeatured',edit)
