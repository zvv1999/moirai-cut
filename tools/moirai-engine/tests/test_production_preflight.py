import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from cut_io import key_of
from production_intake import prepare
from production_preflight import check_fixed, eligible_media, intact, resolve
from production_review import parse, read
from scan_audio import digest, dump


class IntakeTests(unittest.TestCase):
    def setUp(self):
        d=tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.w=Path(d.name).resolve()
        (self.w/'cards').mkdir()
        (self.w/'answers').mkdir()

    def row(self,n):
        uid=key_of(['test',n])
        path=self.w/'cards'/(uid+'.jpg')
        path.write_bytes(uid.encode())
        return dict(id=uid,cardSha256=digest(path),originalSha256=key_of(n),
                    file=str(n)+'.mp4',originalStartTicks=0,originalEndTicks=400,sampleTicks=[40,140,260,360],shotId=uid,sourceId='m',semantic=None)

    def test_sdr_and_transfer_functions(self):
        for mode in ('arib-std-b67','smpte2084'):
            self.assertFalse(eligible_media(dict(color_transfer=mode)))
        self.assertTrue(eligible_media(dict(color_transfer='bt709')))
        self.assertTrue(eligible_media({}))

    def test_draft_is_only_reusable_at_the_same_revision(self):
        receipt=dict(id='s',revision=2,status='draft')
        draft=dict(id='s',revision=2,status='draft',labelsConfirmed=False)
        self.assertTrue(intact(draft,receipt))
        self.assertFalse(intact(dict(draft,revision=3),receipt))
        self.assertFalse(intact(dict(draft,labelsConfirmed=True),receipt))

    def test_edited_or_failed_release_is_protected(self):
        receipt=dict(id='s',revision=2,status='rendering')
        current=dict(id='s',revision=4,status='published',labelsConfirmed=True,publishedRelease={'id':'a'})
        self.assertTrue(intact(current,receipt))
        for change in [dict(id='x'),dict(status='failed'),dict(status='publishing'),
                       dict(revision=5),dict(labelsConfirmed=False),dict(publishedRelease=None)]:
            self.assertFalse(intact(dict(current,**change),receipt))

    def test_frozen_pages_and_quality_are_not_rewritten(self):
        name='answers/01.json'
        dump(self.w/name,[['A',97]])
        dump(self.w/'quality.json',['净','原字'])
        args=dict(frozenAnswers={name:digest(self.w/name)},frozenQuality=['净'])
        check_fixed(self.w,args)
        dump(self.w/'quality.json',['片尾','原字'])
        with self.assertRaisesRegex(ValueError,'质量'):
            check_fixed(self.w,args)
        dump(self.w/'quality.json',['净','净'])
        dump(self.w/name,[['A',99]])
        with self.assertRaisesRegex(ValueError,'看图'):
            check_fixed(self.w,args)

    def test_all_blocked_stops_before_selection(self):
        a,b=self.row(1),self.row(2)
        dump(self.w/'queue.json',dict(pending=[a,b],files={x['file']:x['originalSha256'] for x in (a,b)}))
        dump(self.w/'media-exclusions.json',{b['file']:'HDR'})
        state=dict(libraryId='l',products=[],sources=[dict(id='m',sha256=a['originalSha256'])],
                   shots=[dict(id=a['shotId'],sourceId='m',revision=3,status='draft')])
        with patch('production_preflight.api',return_value=state) as api, self.assertRaisesRegex(ValueError,'没有可直接使用'):
            resolve(self.w,dict(libraryId='l'),{})
        api.assert_called_once_with('l','state')
        report=read(self.w/'preflight.json')
        self.assertEqual((report['protected'],report['newCards'],len(report['excluded'])),(1,0,2))
        self.assertFalse((self.w/'bindings').exists())

    def test_cached_and_fresh_page_boundaries_preserve_positions(self):
        rows=[self.row(i) for i in range(19)]
        dump(self.w/'queue.json',dict(pending=rows,workflow=1,files={i['file']:i['originalSha256'] for i in rows},libraryId='l'))
        with patch('production_intake.ff',side_effect=lambda *args:Path(args[-1]).write_bytes(b'page')):
            prepare(self.w,rows,split=2)
        for i,n in enumerate((2,16,1),1):
            dump(self.w/'answers'/f'{i:02}.json',[['A',98,dict(frame=4,action='倒茶',camera='近景',text='',evidence='茶杯')]]*n)
        parsed=parse(dict(libraryId='l',products={'A':{}}),self.w)
        self.assertEqual([r['row'] for r in parsed],rows)
        self.assertTrue(all(x['receiptId']==x['row']['id'] and x['atTicks']==360 for x in parsed))
        self.assertEqual([parsed[i]['loc'] for i in (1,2,17,18)],['01-02','02-01','02-16','03-01'])


    def test_saved_reading_forbids_overwriting_or_reassigning_the_sku(self):
        row=self.row(1)
        row.update(semantic=dict(reading=dict(frame=4,action='倒茶',camera='近景',text='',evidence='茶杯')),
                   productId='bound',releaseId='published')
        dump(self.w/'queue.json',dict(pending=[row],workflow=1,libraryId='l',files={row['file']:row['originalSha256']}))
        with patch('production_intake.ff',side_effect=lambda *args:Path(args[-1]).write_bytes(b'page')):
            prepare(self.w,[row])
        for code,change in [('A',{}),('-',None)]:
            dump(self.w/'answers/01.json',[[code,98,change]])
            with self.assertRaises(ValueError):parse(dict(libraryId='l',sku='A',products={'A':{}}),self.w)
        dump(self.w/'answers/01.json',[['A',98,None]])
        self.assertEqual(parse(dict(libraryId='l',sku='A',products={'A':{}}),self.w)[0]['action'],'倒茶')

    def test_missing_observation_cannot_borrow_previous_card(self):
        rows=[self.row(i) for i in range(2)]
        dump(self.w/'queue.json',dict(pending=rows,workflow=1,libraryId='l',
                                      files={r['file']:r['originalSha256'] for r in rows}))
        with patch('production_intake.ff',side_effect=lambda *args:Path(args[-1]).write_bytes(b'page')):
            prepare(self.w,rows)
        valid=['A',98,dict(frame=4,action='倒茶',camera='近景',text='',evidence='茶杯')]
        for invalid in (None,{}):
            dump(self.w/'answers/01.json',[valid,['A',98,invalid]])
            with self.assertRaisesRegex(ValueError,'01-02'):
                parse(dict(libraryId='l',sku='A',products={'A':{}}),self.w)

    def test_approved_cut_pages_keep_the_original_three_frame_layout(self):
        rows=[self.row(1)]
        with patch('production_intake.ff',side_effect=lambda *args:Path(args[-1]).write_bytes(b'page')) as ff:
            prepare(self.w,rows)
            self.assertIn('scale=880:380',str(ff.call_args))
            prepare(self.w,rows,cut_review=True)
            self.assertIn('scale=564:280,pad=570:288:3:4:black',str(ff.call_args))
