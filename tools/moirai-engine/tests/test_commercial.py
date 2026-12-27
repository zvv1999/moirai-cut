import unittest
from unittest.mock import patch

from cut_io import HZ
from production_screen import intervals, windows
from production_diversity import conflict, fingerprint, overlap
from production_phrases import check_brief, check_copy, plain, partition, split_line


class CommercialTests(unittest.TestCase):
    def test_screen_excludes_overlays_and_leaves_a_handle(self):
        runs = [[1, '避开', '右上角标'], [7, '场景', '几人相聚'], [8, '避开', '片尾']]
        row = dict(originalStartTicks=5*HZ, originalEndTicks=9*HZ)
        result = windows(row, 8, runs, '原字', [[4, 4]])
        self.assertEqual(len(result), 2)
        self.assertGreater(result[0]['start'], 5.5*HZ)
        self.assertLess(result[0]['end'], 6.5*HZ)
        self.assertGreater(result[1]['start'], 7*HZ)
        self.assertLess(result[1]['end'], 8.5*HZ)

    def test_screen_rejects_missing_and_contradictory_evidence(self):
        for runs in ([[8,'人物','右上角标']], [[8,'人物','人物互动']], [[6,'避开','水印']]):
            with self.subTest(runs=runs), self.assertRaises(ValueError):
                intervals(dict(location='01-01',count=8), runs, '原字')

    def test_shared_subsequence_survives_gain_and_time_shift(self):
        def image(k, bias=0):
            return fingerprint(bytes(bias+130*((i>>k)&1) for i in range(192)))
        a = [image(i) for i in range(5)]
        b = [image(6)] + [image(i, 9) for i in range(5)]
        self.assertTrue(conflict(overlap(a,b)))
        self.assertFalse(conflict(overlap(a,[image(6)]*6)))

    def test_copy_is_not_a_frame_description(self):
        for caption in ['画面里有酒杯', '全网最低', '下班见面聊聊天', '试试那杯金色的']:
            with self.subTest(caption=caption), self.assertRaises(ValueError):
                check_copy('script', [{'caption':caption}], [['下班见面聊聊天']])
        check_copy('script',[{'caption':'今晚留点时间给朋友'}],[['两人交谈']])
        with self.assertRaises(ValueError):
            check_brief({'brief': {'audience':'朋友'}})

    def test_visual_facts_come_from_this_review_and_must_match_one_frame(self):
        from production_phrases import visual_claims
        claims=visual_claims({'visualClaims':['拉链口袋','防滑纹','拉链口袋']})
        self.assertEqual(claims,('拉链口袋','防滑纹'))
        lines=[{'caption':'钥匙收进拉链口袋'}]
        check_copy('script',lines,[['衣服侧面','拉链口袋打开','取出钥匙']],claims)
        for wrong in [['只有普通纽扣'],['能看到拉链','口袋在背面'],['其他商品的防滑纹']]:
            with self.subTest(wrong=wrong),self.assertRaisesRegex(ValueError,'拉链口袋'):
                check_copy('script',lines,[wrong],claims)
        self.assertEqual(visual_claims({}),())
        with self.assertRaises(ValueError):
            visual_claims({'visualClaims':'拉链口袋'})

    def test_short_phrases_preserve_words_and_do_not_split_numbers(self):
        line = '今晚留到2027年，给好朋友一个拥抱，别再约下次了。'
        groups = split_line(line)
        self.assertTrue(any('2027' in part for part in groups))
        self.assertTrue(all(1<=len(part)<=12 for part in groups))
        self.assertEqual(plain(''.join(groups)), plain(line))
        with self.assertRaises(ValueError):
            split_line('a'*13)

    def test_phrase_time_fits_pause_and_is_contiguous(self):
        slot = dict(caption='下班早一点，多聊一会儿。', startTicks=HZ, durationTicks=4*HZ)
        levels = dict(stepMs=20,windows=[-12]*104+[-60]*4+[-13]*92)
        with patch('production_phrases.meters',return_value=levels):
            a,b=partition(slot,{'path':'local.wav'})
        self.assertEqual(a['startTicks'],HZ)
        self.assertEqual(a['startTicks']+a['durationTicks'],b['startTicks'])
        self.assertTrue(2.08*HZ<=a['durationTicks']<=2.16*HZ)
        self.assertEqual(b['startTicks']+b['durationTicks'],5*HZ)

    def test_editor_review_never_reintroduces_an_overlay_on_reuse(self):
        from production_screen import masked, excluded
        runs = [[1,'避开','平台标记'],[10,'人物','三人交谈']]
        checked = masked(runs,[[4,6],[8,9]])
        self.assertEqual(excluded(checked),{1,4,5,6,8,9})
        self.assertTrue(excluded(runs) <= excluded(checked))
        self.assertEqual(masked(checked,[]),checked)

    def test_retime_is_bounded_to_clean_short_inserts(self):
        from production_diversity import candidates
        from production_board import window
        row = dict(loc='x',row=dict(originalStartTicks=0,originalEndTicks=2*HZ),
                   confidence=96,action='展示',code='A',outputSize=(1080,1920))
        span = dict(start=0,end=2*HZ,mark='净',cells=[(0,2*HZ,'成品','清晰成品')])
        slot = dict(durationTicks=3*HZ,startTicks=0,cue={'any':[]})
        args = (slot,[row],{'x':[span]},{'x':[(HZ,0)]})
        self.assertFalse(candidates(*args))
        _,item,_ = candidates(*args,slow=True)[0]
        self.assertEqual(window(item,3*HZ),(0,2*HZ))
        with self.assertRaises(ValueError):
            window(item,2*HZ)
        slot['durationTicks'] = 4*HZ
        self.assertFalse(candidates(*args,slow=True))

    def test_no_unsupported_universal_claims(self):
        with self.assertRaises(ValueError):
            check_copy('script',[{'caption':'每一杯都现调'}],[['现场调制饮料']])

    def test_block_play_by_play_before_shot_selection(self):
        from production_phrases import check_story
        for phrase in ['两个人并肩坐着','也有结伴来的人','先看看这杯酒是怎么倒出来的','倒好了，就有人举杯','坐在吧台前看一杯酒',
                       '杯里已经倒好','也有人结伴而来','手一抬，酒就滤进杯里','摇匀，再滤入杯中']:
            with self.subTest(phrase=phrase),self.assertRaises(ValueError):
                check_story('reference',[phrase])
        check_story('script',['今天提早下班，先不急着回家','好好聊个够','这次换我请你'])

    def test_copy_budget_reserves_real_speech_for_short_shots(self):
        from production_board import min_chars
        self.assertEqual(min_chars(2.767),6)
        self.assertEqual(min_chars(3),6)
