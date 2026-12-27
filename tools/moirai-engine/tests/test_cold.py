import sys
import unittest
from pathlib import Path

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from production_allocate import assign,choose,reflow,slot
from production_cold import cadence_track,build


def track(kind,starts):
    return dict(type=kind,segments=[dict(target_timerange=dict(start=t*1000000)) for t in starts])


def row(i, code='A'):
    return dict(row=dict(originalSha256=str(i%3),originalStartTicks=(i//3)*100,originalEndTicks=(i//3+1)*100),
                action='动作'+str(i), evidence='实拍', framing='中景',text='',confidence=98,frame=2,code=code,loc=i)


class TestCold(unittest.TestCase):
    def test_preset_references_plain_and_formatted_text_with_offsets(self):
        import json
        from reference_io import expand_text_templates
        plain=dict(id='label',content='原视频')
        rich=dict(id='sub',content='{"text":"下一行"}')
        refs=[dict(text_material_id='label'),dict(text_material_id='sub',attach_info=dict(start_time=500,duration=200))]
        mat=dict(texts=[plain,rich],text_templates=[dict(id='t',text_info_resources=refs)])
        seg=dict(material_id='t',target_timerange=dict(start=200,duration=1000))
        doc=dict(materials=mat,tracks=[dict(type='text',segments=[seg])])
        expand_text_templates(doc)
        self.assertEqual(json.loads(plain['content'])['text'],'原视频')
        self.assertEqual(rich['content'],'{"text":"下一行"}')
        self.assertEqual([(s['material_id'],s['target_timerange']['start']) for s in doc['tracks'][0]['segments']],[('label',200),('sub',700)])
        self.assertEqual(seg['material_id'],'t')
        refs[0]['text_material_id']='missing'
        doc['tracks'][0]['segments']=[seg]
        with self.assertRaises(ValueError):expand_text_templates(doc)

    def test_proxy_allows_subframe_container_rounding_but_rejects_retimed_shots(self):
        from production_review import comparable_windows
        def take(a,b):
            return dict(row=dict(originalStartTicks=a,originalEndTicks=b))
        base=[take(0,650650),take(650650,1301300)]
        self.assertTrue(comparable_windows(base,[take(0,650600),take(650600,1301200)]))
        self.assertFalse(comparable_windows(base,[take(0,600000),take(600000,1301300)]))
        self.assertFalse(comparable_windows(base,base[:1]))

    def test_proxy_requires_all_frames_same_and_nonempty(self):
        from production_review import near_copy
        sample=[bytes([12,75,204])]*3
        self.assertTrue(near_copy(sample,[bytes([12,76,203])]*3))
        self.assertFalse(near_copy(sample,sample[:2]+[bytes([100,75,12])]))
        self.assertFalse(near_copy([bytes(8)],[bytes(8)]))
        self.assertFalse(near_copy([],[]))

    def test_narration_length_follows_long_beats(self):
        from production_board import min_chars
        self.assertEqual(min_chars(1.1),1)
        self.assertEqual(min_chars(5),12)
        self.assertEqual(min_chars(11.7),27)
    def test_long_reference_can_use_continuous_takes(self):
        from production_intake import take_count, HZ
        self.assertEqual(take_count(41*HZ, 8*HZ),5)
        self.assertEqual(take_count(41*HZ, 12*HZ),3)
        self.assertEqual(take_count(8*HZ, 12*HZ),1)

    def test_subject_confidence_cannot_override_a_platform_end_card(self):
        from production_review import unsuitable
        for mark in ['录屏','片尾','存疑']:
            self.assertTrue(unsuitable(mark,'人物转身','主体清晰'))
        self.assertTrue(unsuitable('净','人物转身','右侧一帧为平台搜索界面'))
        self.assertIsNone(unsuitable('原字','人物转身','画面有字幕'))

    def test_quality_receipts_require_one_allowed_label_per_take(self):
        from production_review import quality_marks
        from scan_audio import dump
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as d:
            w=Path(d)
            for bad in (None, ['净'],['净','未知'],{'净':2}):
                if bad is not None:dump(w/'quality.json',bad)
                with self.assertRaises(ValueError):quality_marks(w,2)
            dump(w/'quality.json',['原字','净'])
            self.assertEqual(quality_marks(w,2),['原字','净'])

    def test_unique_boundaries_only(self):
        d=dict(tracks=[track('video',[0,3,5]),track('video',[0,2,4]),track('text',[0,2,4])])
        self.assertEqual(cadence_track(d,[0,1]),1)
        d['tracks'][0]=track('video',[0,2,4])
        self.assertIsNone(cadence_track(d,[0,1]))
        d['tracks'].pop()
        self.assertIsNone(cadence_track(d,[0,1]))

    def test_long_clip_kept_for_long_slot(self):
        self.assertEqual(assign([[1,2,4],[1,None,None]]),[1,0])
        with self.assertRaises(ValueError):
            assign([[1,None],[3,None]])

    def test_short_lock_cannot_consume_only_spare_long_take(self):
        slots=[slot(0,30,1,'短句','动作0'),slot(30,90,2,'长句','动作1'),
               slot(120,30,3,'结尾','动作2')]
        rows=[row(i) for i in range(4)]
        for r in rows[2:]:
            r['row']['originalEndTicks']=r['row']['originalStartTicks']+40
        ref,alt=choose(slots,rows,locks=[1])
        self.assertEqual(ref[0],alt[0])
        self.assertIn(ref[0]['loc'],[2,3])
        self.assertEqual({ref[1]['loc'],alt[1]['loc']},{0,1})
        self.assertNotEqual(ref[2],alt[2])
        self.assertEqual(len({r['loc'] for r in ref+alt}),4)

    def test_only_locked_ranges_reused(self):
        slots=[slot(i*85,85,i+1,'短句','动作'+str(i)) for i in range(5)]
        pairs=choose(slots,[row(i,'-' if i%2 else 'A') for i in range(7)],locks=[1,3,5])
        r,v=[[a['loc'] for a in rows] for rows in pairs]
        self.assertEqual(set(r)&set(v),set(r[::2]))
        self.assertEqual(r[::2],v[::2])
        self.assertEqual(len(set(r+v)),7)
        ref,alt=choose(slots,[row(i)for i in range(6)],locks=[1,3,5])
        self.assertEqual([i+1 for i,(a,b) in enumerate(zip(ref,alt)) if a==b],[1,3,5])
        self.assertEqual(len({a['loc']for a in alt}),5)
        self.assertEqual(len({a['loc']for a in ref+alt}),6)
        with self.assertRaises(ValueError):
            choose(slots,[row(i)for i in range(5)],locks=[1,3,5])
        with self.assertRaises(ValueError):
            choose(slots,[row(i,'-') for i in range(7)],locks=[1,3,5])
        with self.assertRaises(ValueError):
            choose(slots,[row(i) for i in range(7)],distinct=True)

    def test_no_missing_text(self):
        for k in (1,2,3,4):
            a=reflow(['早上好','出发'],[dict(durationTicks=10) for _ in range(k)])
            self.assertEqual(''.join(a),'早上好出发')
            self.assertTrue(all(a))

    def test_disallow_invalid_or_recycled_copy(self):
        evidence=dict(observed=[dict(durationMs=1900)]*2,libraryId='lib',folder='/a',reference='/b',track=0,vertical=False)
        data=dict(subject='场地',appearance='球场',style='短句',phases=[[2,'介绍','呈现','出场','中景','验证']],
                  lines=[['原台词','实拍','新台词','实拍']]*2)
        order=build(evidence,data,Path('example'))
        self.assertEqual(order['narration'],'local-stock')
        self.assertEqual(order['locks'],[1])
        data['lines'][0][2]='原台词'
        with self.assertRaises(ValueError):
            build(evidence,data,Path('example'))
        data['lines'][0][2]='[[payload]]'
        with self.assertRaises(ValueError):
            build(evidence,data,Path('example'))


class TestStoryboard(unittest.TestCase):
    def test_cut_window_tracks_source_time_and_allows_frame_snap(self):
        from production_board import window,verify_cut
        pick=dict(row=dict(originalStartTicks=590000,originalEndTicks=1180000),atTicks=1091500)
        self.assertEqual(window(pick,152000),(1015500,1167500))
        self.assertEqual(window(pick,500000),(680000,1180000))
        self.assertEqual(window(dict(pick,atTicks=600000),152000),(590000,742000))
        with self.assertRaises(ValueError):window(pick,600000)
        cut=dict(trimStart=423500,durationTicks=152000)
        verify_cut(pick,dict(startTicks=592000),cut)
        with self.assertRaises(ValueError):verify_cut(pick,dict(startTicks=605000),cut)

    def test_short_caption_has_to_be_visible_in_trimmed_window(self):
        from production_board import conform
        from copy import deepcopy
        line=dict(number=1,location='x',cut=1,locked=False,maxChars=4,action='红果停在杯底',
                  evidence='水面漂着柠檬片',caption='红果沉底',durationTicks=152000)
        board=dict(modes=dict(reference=[line],variation=[dict(line,locked=True)]),
                   cutPages=[dict(cuts=[1])],revision='r')
        slots=deepcopy(board['modes'])
        review=dict(reference=[['x','红果','红果沉底']],variation=[],revision='r')
        with self.assertRaisesRegex(ValueError,'cutChecks'):conform(board,slots,review)
        review['cutChecks']=[['红果在杯底','杯中红果','红果靠近杯中间']]
        with self.assertRaisesRegex(ValueError,'静态短语'):conform(board,slots,review)
        review['reference']=[['x','柠檬片','柠檬片']]
        with self.assertRaisesRegex(ValueError,'依据词'):conform(board,slots,review)
        review['reference']=[['x','红果','杯中红果']]
        conform(board,slots,review)
        self.assertEqual(slots['variation'][0]['caption'],'杯中红果')

    def test_changed_scene_must_be_grounded_and_locked_scene_inherits(self):
        from production_board import conform
        from copy import deepcopy
        rows=[dict(location='p',number=1,action='推开木窗',evidence='木头',maxChars=6,caption='推开木窗',locked=False),
              dict(location='q',number=2,action='打开书本',evidence='书页',maxChars=6,caption='翻动书页',locked=False)]
        timeline={m:deepcopy(rows) for m in ('reference','variation','script')}
        timeline['variation'][0]['locked']=True
        timeline['variation'][1].update(location='r',action='雨落泥土',evidence='雨滴')
        board=dict(modes=timeline,revision='v')
        slots=deepcopy(timeline)
        lines=[['p','木窗','推开木窗'],['q','书页','翻动书页']]
        review=dict(revision='v',reference=deepcopy(lines),variation=[['r','雨滴','翻动书页']],script=lines)
        with self.assertRaises(ValueError):
            conform(board,slots,review)
        review['variation'][0][-1]='听见雨滴'
        review['reference'][0][-1]='木窗开了'
        conform(board,slots,review)
        self.assertEqual([s['caption'] for s in slots['variation']],['木窗开了','听见雨滴'])
        review['revision']='stale'
        with self.assertRaises(ValueError):
            conform(board,slots,review)

    def test_approved_source_capacity_uses_duration_and_confidence(self):
        from production_allocate import supports_distinct
        rows=[dict(row(i),eligible=i!=1)for i in range(4)]
        demand=[dict(durationTicks=90)]*3
        self.assertFalse(supports_distinct(rows,demand))
        rows[1].update(eligible=True)
        self.assertTrue(supports_distinct(rows,demand))
        rows[1]['row']['originalEndTicks']=80
        self.assertFalse(supports_distinct(rows,demand))

    def test_rejected_score_cannot_be_raised_during_allocation(self):
        import tempfile
        from scan_audio import dump,digest
        from production import Order
        with tempfile.TemporaryDirectory() as home:
            w=Path(home)/'batch'
            (Path(home)/'raw').mkdir()
            order=Order(dict(directory=str(w),folder=str(Path(home)/'raw'),reviewCuts=True,libraryId='a',products={}))
            page=w/'answers/01.json'
            dump(w/'pages.json',[dict(page=1)])
            dump(page,[['-',89]])
            dump(w/'visual-ledger.json',dict(pages=[dict(page=1,answerSha256=digest(page))]))
            dump(page,[['-',95]])
            with self.assertRaisesRegex(ValueError,'首次看图记录已固定'):
                order.record_visuals()

    def test_project_style_uses_release_size_and_caption_width(self):
        from production_allocate import render_size,caption_style
        for w,h,out in [(2160,4096,(1012,1920)),(240,426,(240,426)),(1920,1080,(1080,606))]:
            size=render_size(dict(width=w,height=h),False)
            self.assertEqual(size,out)
            style=caption_style(dict(size=160,y=1044),size,[dict(caption='长'*16)])
            self.assertLess(style['size']*16,size[0]*.85)
            self.assertLess(style['y']+style['size'],size[1]//2)
        self.assertEqual(render_size(dict(width=1280,height=960),True),(540,960))
        self.assertEqual(render_size(dict(width=1920,height=1080,side_data_list=[dict(rotation=90)]),False),(1080,1920))

    def test_low_resolution_file_does_not_define_canvas_when_hd_is_available(self):
        from production_allocate import choose,slot
        a,b=row(0),row(1)
        a['outputSize']=[240,426]
        b['outputSize']=[1080,1920]
        pair=choose([slot(0,90,1,'标题','动作0'),slot(90,90,2,'小节','动作1')],[a,b])
        self.assertEqual(pair[0],[b,a])

class ReferenceWindows(unittest.TestCase):
    def test_duration_uses_cuts_not_rounded_inspection_milliseconds(self):
        from production_cold import reference_lengths
        spans = [(0, 7833333), (7833333, 5833334)]
        segments = [dict(target_timerange=dict(start=a, duration=b)) for a,b in spans]
        self.assertEqual(reference_lengths(dict(tracks=[dict(segments=segments)]), 0), (700000, 940000))

    def test_thirteen_seconds_can_supply_the_full_locked_opener(self):
        from production_intake import take_ranges
        self.assertEqual(take_ranges(1561000, 940000, 700000), [(0, 1561000)])
        self.assertEqual(take_ranges(1868000, 940000, 700000), [(0, 940000), (940000, 1868000)])

    def test_keep_regular_windows_and_usable_short_remainders(self):
        from production_intake import take_ranges, HZ
        self.assertEqual(take_ranges(24*HZ, 7*HZ, 4*HZ), [(0,8*HZ),(8*HZ,16*HZ),(16*HZ,24*HZ)])
        self.assertEqual(take_ranges(11*HZ, 8*HZ, 3*HZ), [(0,8*HZ),(8*HZ,11*HZ)])
        self.assertEqual(take_ranges(11*HZ, 12*HZ, 5*HZ), [(0,11*HZ)])

    def test_no_overlap_or_missing_frames_across_window_thresholds(self):
        from production_intake import take_ranges, HZ
        for duration in range(1,60):
            size=duration*HZ+1
            for target in (3,6,8,9,12,18):
                spans=take_ranges(size,target*HZ,2*HZ)
                self.assertEqual(spans[0][0],0)
                self.assertEqual(spans[-1][1],size)
                self.assertTrue(all(a<b for a,b in spans))
                self.assertTrue(all(b==c for (_,b),(c,_) in zip(spans,spans[1:])))
                self.assertGreaterEqual(max(b-a for a,b in spans),min(size,target*HZ))
