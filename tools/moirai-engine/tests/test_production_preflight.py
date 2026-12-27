import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from cut_io import key_of
from production_intake import prepare
from production_preflight import check_fixed, eligible_media, intact, identity, resolve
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
                    file=str(n)+'.mp4',originalStartTicks=0,originalEndTicks=400,sampleTicks=[100,200,300])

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
                   shots=[dict(analysisRunId=identity(a),sourceId='m',revision=3,status='draft')])
        with patch('production_preflight.api',return_value=state) as api, self.assertRaisesRegex(ValueError,'没有可直接使用'):
            resolve(self.w,dict(libraryId='l'),{})
        api.assert_called_once_with('l','state')
        report=read(self.w/'preflight.json')
        self.assertEqual((report['protected'],report['newCards'],len(report['excluded'])),(1,0,2))
        self.assertFalse((self.w/'bindings').exists())

    def test_cached_and_fresh_page_boundaries_preserve_positions(self):
        rows=[self.row(i) for i in range(19)]
        dump(self.w/'queue.json',dict(pending=rows,files={i['file']:i['originalSha256'] for i in rows},libraryId='l'))
        with patch('production_intake.ff',side_effect=lambda *args:Path(args[-1]).write_bytes(b'page')):
            prepare(self.w,rows,split=2)
        for i,n in enumerate((2,16,1),1):
            dump(self.w/'answers'/f'{i:02}.json',[['A',98,2,'倒茶','近景','','茶杯']]*n)
        parsed=parse(dict(libraryId='l',products={'A':{}}),self.w)
        self.assertEqual([r['row'] for r in parsed],rows)
        self.assertEqual([parsed[i]['loc'] for i in (1,2,17,18)],['01-02','02-01','02-16','03-01'])
