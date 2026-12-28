import math
from pathlib import Path
import random
import sys
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from production_sync import probe_offsets, consensus, correlate, RATE, LIMIT


class DeliveryTiming(unittest.TestCase):
    def setUp(self):
        generator = random.Random(108)
        self.wave = [generator.randrange(-4000, 4001) for _ in range(RATE // 2)]
        self.start = 2 * LIMIT

    def test_sample_offset_is_measured_not_assumed(self):
        for lag in (0, -83, 431, 547):
            with self.subTest(lag=lag):
                signal = [0] * (self.start + lag) + self.wave + [0] * (2*LIMIT)
                self.assertEqual(correlate(signal, self.wave, self.start), lag)

    def test_loud_syllable_does_not_override_full_window(self):
        lag = 431
        generator = random.Random(341)
        anchor = [generator.randrange(-4000, 4001) for _ in range(5600)]
        anchor[2000:2400] = [int(1.18*x) for x in anchor[2000:2400]]
        signal = [0] * (self.start + lag) + anchor + [0] * (2*LIMIT)
        # The loudest 50 ms alone match at 477. The full 700 ms match at 431.
        k = self.start + lag + 2000
        signal[k:k+446] = anchor[1954:2400]
        self.assertEqual(signal[k+46:k+446],anchor[2000:2400])
        self.assertEqual(correlate(signal, anchor, self.start), lag)

    def test_reject_local_damage_below_full_window_confidence(self):
        anchor = self.wave.copy()
        anchor[1200:1600] = [3*x for x in anchor[1200:1600]]
        signal = [0]*(self.start+431) + anchor + [0]*(2*LIMIT)
        k = self.start + 431 + 1200
        signal[k:k+120] = anchor[1194:1314]
        self.assertIsNone(correlate(signal,anchor,self.start))

    def test_repeating_or_silent_signals_are_ambiguous(self):
        self.assertIsNone(correlate([0]*RATE, [0]*4000, self.start))
        tone = [int(15000*math.sin(i*math.pi/20)) for i in range(RATE)]
        self.assertIsNone(correlate(tone, tone[:4000], self.start))

    def test_nearby_or_missing_matches_cannot_trigger_a_shift(self):
        self.assertIsNone(consensus([(0,431), (RATE,431)], 20))
        self.assertIsNone(consensus([(0,431), (RATE,431), (RATE*2,431)], 20))

    def test_drift_is_never_corrected_as_constant_delay(self):
        with self.assertRaisesRegex(ValueError, '不一致'):
            consensus([(0, 2), (RATE*5, 201), (RATE*10, 429)], 11)

    def test_consistent_delay_across_the_timeline(self):
        self.assertEqual(consensus([(0,430),(RATE*5,431),(RATE*10,432)],11),431)

class ShortTimelineProbes(unittest.TestCase):
    def test_short_intro_preserves_an_independent_tail_probe(self):
        cues=[(0,0,1200000,'a'),(1200000,0,800000,'b'),(2000000,0,3500000,'c')]
        self.assertEqual(probe_offsets(cues),[(0,150000),(1,150000),(2,150000),(2,1400000),(2,2650000)])

    def test_two_long_cues_use_disjoint_windows_with_safe_margins(self):
        cues = [(0, 30000, 2400000, 'a'), (2400000, 0, 4333333, 'b')]
        offsets = probe_offsets(cues)
        self.assertEqual([i for i, _ in offsets], [0, 0, 0, 1, 1, 1])
        for i, (_, _, duration, _) in enumerate(cues):
            start, mid, end = [offset for j, offset in offsets if j == i]
            self.assertGreaterEqual(start, 150000)
            self.assertGreaterEqual(mid - start, 700000)
            self.assertGreaterEqual(end - mid, 700000)
            self.assertLessEqual(end + 700000, duration - 150000)

    def test_short_or_overlapping_cues_never_supply_duplicate_evidence(self):
        a = (0, 0, 3000000, 'a')
        self.assertEqual(probe_offsets([a]), [])
        self.assertEqual(probe_offsets([a, (3000000, 0, 2399999, 'b')]), [])
        self.assertEqual(probe_offsets([a, (2999999, 0, 3000000, 'b')]), [])

    def test_incomplete_second_cue_cannot_trigger_a_shift(self):
        first = [(at * RATE, 431) for at in [1, 4, 7]]
        self.assertIsNone(consensus(first, 11, minimum=4))
        self.assertEqual(consensus(first + [(10 * RATE, 432)], 11, minimum=4), 431)
        with self.assertRaises(ValueError):
            consensus(first + [(10 * RATE, 120)], 11, minimum=4)

    def test_long_timeline_keeps_previous_sample_cap(self):
        cues = [(i * 800000, 0, 800000, str(i)) for i in range(9)]
        self.assertEqual(probe_offsets(cues), [(i, 150000) for i in [0, 2, 4, 6, 8]])
