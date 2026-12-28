"""Deterministic unit-vector geometries for episode and pooled speaker clustering."""
import json
import math
import sys
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import numpy as np

from extractor.nextgen import identity_cluster as identity
from extractor.stages import discovery_clustering as discovery
from extractor.types import TimeSpan  # Keep the defining module alive across patch.dict(sys.modules, ...).


def _multi_speaker():
    # Use the real stage and its turn types without importing audio/model backends.
    with patch.dict(sys.modules, {"torch": SimpleNamespace(Tensor=np.ndarray), "torchaudio": SimpleNamespace(),
                                  "soundfile": SimpleNamespace(), "extractor.filters": Mock(),
                                  "extractor.speaker": Mock()}):
        from extractor.stages import multi_speaker
        return multi_speaker


def _mode(n, h, cosines, *, width, start=0, sign=1):
    """Place a regular simplex in a private residual subspace of each view.

    Its mean has length r and every off-diagonal dot is h. Multiplying a unit
    simplex by sqrt(1-r²) gives exactly sqrt(1-h) * (I - 1/n).
    """
    r = math.sqrt(h + (1 - h) / n)
    axes = [None if c is None else r * np.array([c, sign * math.sqrt(1 - c * c)])
            for c in cosines]
    residuals = np.zeros((n, width))
    residuals[:, start:start + n] = math.sqrt(1 - h) * (np.eye(n) - 1 / n)
    return [tuple(None if axis is None else np.concatenate((axis, e)) for axis in axes)
            for e in residuals]


def _pair(n, m, h, cosines, right_h=None):
    left = _mode(n, h, [1. if c is not None else None for c in cosines], width=n + m)
    right = _mode(m, h if right_h is None else right_h, cosines, width=n + m, start=n)
    return left, right


def _groups(*parts, cls=discovery._DiscoveryGroup):
    groups, rows = [], []
    for part in parts:
        start = len(rows)
        rows.extend(part)
        groups.append(cls.from_members(start, range(start, len(rows)), rows))
    return groups, rows


def _scalar_loo_rate(left, right, rows, valid, weight_fn=discovery.affinity):
    votes = []
    for i in left.member_ids:
        row = discovery._usable_views(rows[i])
        own = discovery.similarities(row, left.leave_one_out(row))
        rival = discovery.similarities(row, right.centers)
        shared = [ok and v is not None and w is not None for ok, v, w in zip(valid, own, rival)]
        if shared[0] and shared[1]:
            a, b = (tuple(v if ok else None for v, ok in zip(channels, shared))
                    for channels in (own, rival))
            votes.append(weight_fn(a) > weight_fn(b))
    return sum(votes) / len(votes)


def _turns(rows, short_from=None):
    turns = []
    for i, (p, s, ac, va) in enumerate(rows):
        duration = 1. if short_from is not None and i >= short_from else 2.
        turns.append(identity.TurnEvidence(i, 2. * i, 2. * i + duration, duration, p, s,
                                          anime_char=ac, anime_va=va, anchor_role="target" if i == 0 else None))
    return turns


def _local(ep, cid, rows):
    n = len(rows)
    centers = discovery._DiscoveryGroup.from_members(cid, range(n), rows).centers
    return discovery.LocalEpisodeCluster(ep, cid, [(ep, cid, i) for i in range(n)],
                                         rows, [2.] * n, centers, 2. * n, n)


def _bridge():
    a, b = _pair(21, 21, .425, (.80,) * 4)
    # The pair is ambiguous as loose turns, but leans towards a. The singleton
    # attaches directly to b. Both additions weaken the original separation.
    return a, b, _mode(2, 1., (.96,) * 4, width=42), _mode(1, 1., (.80,) * 4, width=42)


def _mixed_view_rivals():
    a = _mode(7, 1., (.80, .80, None, None), width=7, sign=-1)
    b = _mode(7, 1., (.92, .92, .45, .45), width=7)
    for _, _, ac, va in b:
        ac[1] *= -1
        va[1] *= -1
    middle = _mode(7, 1., (.65, .65, .70, .70), width=7)
    probe, = _mode(1, 1., (1.,) * 4, width=7)
    return a, b, middle, probe


class DiscoveryClustering(unittest.TestCase):
    def test_e07_unit_centers_hide_weak_average_linkage(self):
        for n in (23, 24):
            with self.subTest(n=n):
                groups, rows = _groups(*_pair(n, 21, .47, (.75, .68, .70, .44)))
                left, right = groups
                linkage = discovery.similarities(left.means, right.means)
                self.assertGreater(left.merge_score(right), .61)
                self.assertLess(discovery.affinity(linkage), .33)
                self.assertLess(linkage[3] / left.cohesion[3], .50)
                gap, delta, noise, valid = discovery.separation_stats(left, right)
                self.assertEqual(valid, (True,) * 4)
                self.assertGreater(gap, .14)
                self.assertGreater(delta / noise, 3.)
                self.assertEqual(len(discovery.agglomerate(groups, vectors=rows)), 2)
                self.assertEqual(len(discovery.agglomerate(groups)), 2)

    def test_bridge_preserves_the_original_cores_through_joins_and_loose_rebuilds(self):
        groups, rows = _groups(*_bridge(), cls=identity._IdentityGroup)
        groups[0].anchor_role = "target"
        groups[0].core_ids = frozenset({7, 9})
        stamped, conflicts = discovery.build_core_conflicts(groups, rows)
        self.assertEqual(conflicts, {(7, 21), (9, 21)})
        self.assertFalse(groups[1].core_ids)
        self.assertEqual(len(discovery.agglomerate(stamped, vectors=rows)), 1)
        guarded = discovery.agglomerate(stamped, vectors=rows, conflicts=conflicts)
        expected = [list(range(21)) + [42, 43], list(range(21, 42)) + [44]]
        self.assertEqual([g.member_ids for g in guarded], expected)
        self.assertEqual(guarded[0].anchor_role, "target")
        self.assertFalse(discovery.are_distinct_identities(*guarded, rows))
        self.assertTrue(discovery.has_core_conflict(guarded[1].core_ids, guarded[0].core_ids, conflicts))

        primary, secondary, ac, va = zip(*rows)
        actual = identity._four_view_groups(_turns(rows, short_from=42), primary, secondary,
                                            list(zip(ac, va)), (True, True))
        self.assertEqual(actual, expected)

    def test_remaining_turns_form_two_new_cores_before_a_bridge_can_join_them(self):
        left, right = _pair(21, 21, .425, (.80,) * 4)
        bridge = _mode(2, 1., (.52, .96, .96, .96), width=42)
        for p, _, _, _ in bridge:
            p[1] *= -1
        unrelated = _mode(4, 1., (-1.,) * 4, width=42)
        # The primary projection on the bridge is below .36 for each loose
        # turn. Only the second pass sees the two coherent 21-turn modes.
        rows = bridge + unrelated + left + right
        primary, secondary, ac, va = zip(*rows)
        groups = identity._four_view_groups(_turns(rows, short_from=6), primary, secondary,
                                            list(zip(ac, va)), (True, True))
        self.assertEqual(sorted(groups, key=len, reverse=True),
                         [[0, 1, *range(6, 27)], list(range(27, 48)), list(range(2, 6))])

    def test_nextgen_uses_identity_weights_when_a_second_core_forms(self):
        left, right = _pair(12, 12, .70, (.69, .99, .99, .86))
        # This anchor contests the loose-turn margin but fails the primary
        # centroid floor against either mode. Both specialist views stay active.
        rival = _mode(4, 1., (-.35, .99, .99, .86), width=24)
        groups, rows = _groups(left, right)
        self.assertFalse(discovery.are_distinct_identities(*groups, rows))
        self.assertTrue(discovery.are_distinct_identities(*groups, rows, weight_fn=identity._four_view_affinity))
        clusters = identity.cluster_turns(_turns(left + rival + right, short_from=16))
        self.assertEqual([c.members for c in clusters],
                         [tuple(range(12)), tuple(range(16, 28)), tuple(range(12, 16))])

    def test_nextgen_ordinary_merge_uses_identity_weights(self):
        a, b = _pair(7, 7, .42, (.49, .95, .58, .50))
        groups, rows = _groups(a, b)
        # The discovery score clears .61, while the identity score is only .5826.
        self.assertIsNotNone(groups[0].merge_score(groups[1]))
        self.assertFalse(discovery.are_distinct_identities(*groups, rows, weight_fn=identity._four_view_affinity))
        clusters = identity.cluster_turns(_turns(rows))
        self.assertEqual([c.members for c in clusters], [tuple(range(7)), tuple(range(7, 14))])

    def test_backbone_and_each_specialist_alone_protect_mature_groups(self):
        for channels in ((.832, .802), (.832, .802, .67), (.832, .802, None, .66)):
            with self.subTest(channels=channels):
                groups, rows = _groups(*_pair(64, 64, .39, channels))
                left, right = groups
                self.assertIsNotNone(left.merge_score(right))
                self.assertLess(discovery.affinity(discovery.similarities(left.means, right.means)), .33)
                self.assertEqual(len(discovery.agglomerate(groups, vectors=rows)), 2)

    def test_small_cast_member_survives_both_fragment_paths_below_the_noise_floor(self):
        groups, rows = _groups(*_pair(21, 5, .43, (.70, .60, .55, .59)))
        gap, delta, noise, _ = discovery.separation_stats(*groups)
        self.assertGreater(gap, .10)
        self.assertLess(delta, noise)
        self.assertFalse(discovery.are_distinct_identities(*groups, rows))
        self.assertEqual(len(discovery.consolidate_fragments(groups)), 2)
        guarded = _multi_speaker().MultiSpeakerMethods._consolidate_discovered_clusters(groups, rows)
        self.assertEqual([len(g.member_ids) for g in guarded], [21, 5])
        clusters = identity.cluster_turns(_turns(rows))
        self.assertEqual([c.members for c in clusters], [tuple(range(21)), tuple(range(21, 26))])
        for c in clusters:
            self.assertIsNotNone(c.anime_char_centroid)
            self.assertIsNotNone(c.anime_va_centroid)

    def test_identity_fragment_vote_uses_its_own_channel_weights(self):
        groups, rows = _groups(*_pair(21, 5, .43, (.92, .53, .55, .68)), cls=identity._IdentityGroup)
        self.assertGreater(discovery.separation_stats(*groups)[0], .10)
        self.assertLess(discovery.separation_stats(*groups, weight_fn=identity._four_view_affinity)[0], .10)
        self.assertEqual(len(identity._consolidate_fragments(groups, vectors=rows)), 1)

    def test_conflicting_runner_up_still_contests_the_fragment_margin(self):
        parts = [_mode(21, .405, (.74,) * 4, width=47),
                 _mode(21, .405, (.72,) * 4, width=47, start=21, sign=-1),
                 _mode(5, .405, (1.,) * 4, width=47, start=42)]
        groups, rows = _groups(*parts, cls=identity._IdentityGroup)
        for g in groups:
            g.core_ids = frozenset({g.cluster_id})
        groups[2].anchor_role = "target"
        for recover in (discovery.consolidate_fragments, identity._consolidate_fragments):
            self.assertEqual(len(recover(groups, vectors=rows, conflicts={(21, 42)})), 3)
            pair = [groups[0], groups[2]]
            self.assertEqual(len(recover(pair, vectors=rows, conflicts={(0, 42)})), 2)
        # A known, incompatible role is ineligible even for the identity ranking.
        groups[1].anchor_role = "excluded"
        merged = identity._consolidate_fragments(groups, vectors=rows, conflicts={(21, 42)})
        self.assertEqual(merged[-1].core_ids, frozenset({0, 42}))
        self.assertEqual(merged[-1].anchor_role, "target")

    def test_low_cohesion_registers_of_one_speaker_reunite(self):
        groups, rows = _groups(*_pair(21, 21, .405, (.86,) * 4))
        self.assertEqual(len(discovery.agglomerate(groups, vectors=rows)), 1)
        groups, rows = _groups(*_pair(30, 5, .405, (.82, .78, .55, .80)))
        gap, delta, noise, _ = discovery.separation_stats(*groups)
        self.assertLess(gap, .07)
        self.assertLess(delta / noise, .9)
        self.assertEqual(len(discovery.consolidate_fragments(groups, vectors=rows)), 1)

    def test_anchor_linkage_can_reunite_tight_registers_before_freezing(self):
        groups, rows = _groups(*_pair(12, 12, .56, (.78,) * 4))
        stamped, conflicts = discovery.build_core_conflicts(groups, rows)
        self.assertTrue(conflicts)
        self.assertIsNotNone(stamped[0].merge_score(stamped[1], anchor=True))
        merged = discovery.agglomerate(stamped, anchor=True, vectors=rows, conflicts=conflicts)
        self.assertEqual([g.member_ids for g in merged], [list(range(24))])

    def test_high_gap_below_noise_vetoes_only_fragment_recovery(self):
        a, b = _pair(21, 5, .50, (.76, .74, .74, .62))
        groups, rows = _groups(a, b)
        gap, delta, noise, _ = discovery.separation_stats(*groups)
        self.assertGreater(gap, .10)
        self.assertLess(delta, noise)
        self.assertTrue(discovery.distinct_fragment_voices(*groups, rows))
        self.assertEqual(len(discovery.agglomerate(groups, vectors=rows)), 1)
        speakers, demoted = discovery.consolidate_global_clusters([_local(0, 0, a), _local(0, 1, b)],
                                                                 target_count=2)
        self.assertEqual([s.turn_count for s in speakers], [26])
        self.assertFalse(demoted)

    def test_outlier_comparison_uses_common_views_and_retains_core_ids(self):
        own = _mode(6, 1., (.90, .90, .57, .56), width=6)
        probe = _mode(1, 1., (1.,) * 4, width=6)
        rival = _mode(3, 1., (.82, .82, None, None), width=6, sign=-1)
        groups, rows = _groups(own + probe, rival)
        groups[0].core_ids, groups[1].core_ids = frozenset({3, 7}), frozenset({9})
        # On the shared encoders the probe scores .90 vs .82. Comparing the
        # four-view own score to the two-view rival would reverse the winner.
        result = discovery.reassign_outliers(groups, rows, groups, loose=[])
        expected = [list(range(7)), list(range(7, 10))]
        self.assertEqual([g.member_ids for g in result], expected)
        self.assertEqual([g.core_ids for g in result], [g.core_ids for g in groups])
        primary, secondary, ac, va = zip(*rows)
        self.assertEqual(identity._four_view_groups(_turns(rows), primary, secondary,
                                                    list(zip(ac, va)), (True, True)), expected)

    def test_outlier_must_beat_each_rival_on_their_shared_views(self):
        a, b, own, probe = _mixed_view_rivals()
        # A beats the probe's own acoustic scores, but loses to B on both.
        # B's specialist views prevent it from beating the probe's own group.
        groups, rows = _groups(own + [probe], a, b)
        expected = [g.member_ids for g in groups]
        result = discovery.reassign_outliers(groups, rows, groups, loose=[])
        self.assertEqual([g.member_ids for g in result], expected)
        primary, secondary, ac, va = zip(*rows)
        self.assertEqual(identity._four_view_groups(_turns(rows), primary, secondary,
                                                    list(zip(ac, va)), (True, True)), expected)

    def test_loose_turn_must_beat_even_the_third_rival_on_shared_views(self):
        a, b, middle, probe = _mixed_view_rivals()
        groups, rows = _groups(a, b, middle, cls=identity._IdentityGroup)
        # A beats the runner-up by .15 on shared views, but trails third-place B by .12.
        self.assertIsNone(discovery.attach_loose(probe, groups))
        self.assertIsNone(identity._attach_loose(identity._rank_groups(probe, groups, None)))
        speakers, _ = discovery.consolidate_global_clusters(
            [_local(0, i, part) for i, part in enumerate((a, b, middle))], target_count=1)
        self.assertEqual(discovery.recover_minor_turns_globally([("probe", probe, 1., 0)], speakers),
                         ({}, ["probe"]))

        stage = _multi_speaker()
        spans = [TimeSpan(2. * i, 2. * i + 2.) for i in range(len(rows))]
        spans.append(TimeSpan(spans[-1].end, spans[-1].end + 1.))
        cache = {"turn_vectors": {(sp.start, sp.end): row for sp, row in zip(spans, [*rows, probe])}}
        with patch.object(stage.common, "stem_has_valid_speech", return_value=(True, -20., 1.)):
            clusters = stage.MultiSpeakerMethods()._discover_remaining_speakers(
                spans, None, None, cache, [], [], min_output_seconds=.35)
        self.assertEqual([c.spans for c in clusters if c.is_minor], [spans[-1:]])

    def test_invalid_backbones_are_rejected_and_opposing_minor_turns_are_safe(self):
        stage = _multi_speaker()
        x, zero, nan = np.array([1., 0.]), np.zeros(2), np.array([np.nan, 0.])
        rows = [(zero, x, None, None), (x, nan, None, None), (x, x, nan, None), (-x, -x, None, None)]
        spans = [stage.common.TimeSpan(2. * i, 2. * i + 1.) for i in range(len(rows))]
        cache = {"turn_vectors": {(sp.start, sp.end): row for sp, row in zip(spans, rows)}}
        rejected = []
        with patch.object(stage.common, "stem_has_valid_speech", return_value=(True, -20., 1.)):
            clusters = stage.MultiSpeakerMethods()._discover_remaining_speakers(
                spans, None, None, cache, [], rejected, min_output_seconds=.35)
        self.assertEqual([(c.start, c.reject_reason) for c in rejected], [(0., "声纹特征无效"), (2., "声纹特征无效")])
        minor, = clusters
        self.assertEqual((minor.speaker_label, minor.spans), ("_minor_speakers", spans[2:]))
        self.assertEqual((minor.member_scores, minor.seed_indexes), ([0., 0.], ()))
        for center in minor.centers[:2]:
            np.testing.assert_array_equal(center, zero)
        formal = stage._export_cluster(1, spans, rows)
        self.assertTrue(np.isfinite(formal.member_scores).all())
        self.assertIsNone(formal.member_vectors[2][2])
        invalid = stage._export_cluster(2, spans[:1], rows[:1], minor=True)
        np.testing.assert_array_equal(invalid.primary_centroid, zero)

        turns = _turns(rows)
        self.assertEqual([c.members for c in identity.cluster_turns(turns)], [(2,), (3,)])
        self.assertFalse(identity.cluster_turns(turns, link_primary=-1., veto_floor=-1.))
        opposing = _turns([(x, x, None, None), (x, -x, None, None)])
        self.assertFalse(identity.cluster_turns(opposing, veto_floor=-1.))

    def test_three_view_vectors_can_supply_anchors_and_loose_turns(self):
        x, y = np.eye(2)
        legacy = [(x, x, x), (x, x, y), (x, x, -y)]
        views = discovery.informative_views(legacy, range(3))
        group = discovery._DiscoveryGroup.from_members(7, range(3), views)
        self.assertIsNotNone(group.centers[2])
        self.assertIsNone(group.centers[3])
        self.assertEqual(discovery.attach_loose(legacy[0], [group]), 7)

    def test_loo_vote_can_overrule_separation_and_requires_both_directions(self):
        a, b = np.array([1., 0.]), np.array([.65, math.sqrt(1 - .65 ** 2)])
        # The nine-member group loses one vote, both as the smaller and the larger side.
        for n in (10, 8):
            with self.subTest(rival_size=n):
                groups, rows = _groups([(a,) * 4] * 8 + [(b,) * 4], [(b,) * 4] * n)
                self.assertTrue(discovery.are_distinct_identities(*groups))
                self.assertFalse(discovery.are_distinct_identities(*reversed(groups), rows))
                self.assertTrue(discovery.are_distinct_identities(*groups, rows, loo_floor=8 / 9))

    def test_loo_masks_a_cancelled_specialist_on_both_sides(self):
        x, y = np.eye(2)
        a = .8 * x + .6 * y
        b = .78 * x + math.sqrt(1 - .78 ** 2) * y
        groups, rows = _groups([(x, x, y), (a, a, x), (a, a, -x), (None, None, None)],
                               [(b, b, y)] * 3)
        left, right = groups
        valid = discovery.separation_stats(left, right)[3]
        self.assertEqual(valid, (True, True, True, False))
        self.assertEqual(left.leave_one_out(rows[0])[2:], (None, None))
        # Probe zero wins .80 vs .78. Including the rival's unopposed AC would flip it.
        self.assertAlmostEqual(discovery._member_loo_win_rate(left, right, rows, valid), 1 / 3)

    def test_batched_loo_matches_scalar_votes_with_missing_and_cancelled_views(self):
        x, y = np.eye(2)
        nan = np.array([np.nan, 0.])
        a, b = .8 * x + .6 * y, .6 * x + .8 * y
        groups, rows = _groups(
            [(x, x, y), (a, a, x, y), (a, a, -x, x), (b, b, nan, a),
             (y, y, None, None), (x, y, None, -x), (None, None, x, None), (x, x, -x)],
            [(b, b, y, x)] * 4,
        )
        left, right = groups
        valid = discovery.separation_stats(left, right)[3]
        # An invalid fourth-tuple entry must be treated as absent, not subtracted.
        self.assertIs(left.leave_one_out(rows[3])[2], left.centers[2])
        self.assertIsNone(left.leave_one_out(rows[0])[2])

        def scalar_only(channels):
            return math.sin(channels[0]) + min(v for v in channels if v is not None)

        for weight in (discovery.affinity, identity._four_view_affinity, scalar_only):
            self.assertEqual(discovery._member_loo_win_rate(left, right, rows, valid, weight_fn=weight),
                             _scalar_loo_rate(left, right, rows, valid, weight))
        # The same group may be rescored against a different probe batch.
        changed = [(None, None)] * len(rows)
        self.assertEqual(discovery._member_loo_win_rate(left, right, changed, valid), 0.)

    def test_loo_near_cancellation_and_symmetric_ties_match_original_dtype(self):
        valid = (True,) * 4
        for dtype in (np.float32, np.float64):
            x = np.array([1., 0.], dtype=dtype)
            for n, c in ((4, .898), (5, .910), (4, .922), (5, .939)):
                with self.subTest(dtype=dtype, n=n, cosine=c):
                    probe = np.array([c, math.sqrt(1 - c * c)], dtype=dtype)
                    groups, rows = _groups([(x,) * 4] * (n - 1) + [(probe,) * 4], [(x,) * 4] * n)
                    self.assertEqual(discovery._member_loo_win_rate(*groups, rows, valid),
                                     _scalar_loo_rate(*groups, rows, valid))

        x = np.array([1., 0.])
        eps = 1.1e-7
        y = math.sqrt(1 - (eps / 2) ** 2)
        pair = [np.array([eps / 2, sign * y]) for sign in (1, -1)]
        groups, rows = _groups([(v,) * 4 for v in [x, *pair]], [(x,) * 4] * 3)
        self.assertEqual(discovery._member_loo_win_rate(*groups, rows, valid),
                         _scalar_loo_rate(*groups, rows, valid))

    def test_rounded_loo_weight_preserves_the_float32_tie(self):
        x = np.array([1., 0.], dtype=np.float32)
        y = np.array([.625, math.sqrt(1 - .625 ** 2)], dtype=np.float32)
        groups, rows = _groups([(x, x), (y, y), (y, y)], [(y, y)] * 4)
        valid = discovery.separation_stats(*groups)[3]

        def rounded(channels):
            return round(discovery.affinity(channels), 2)

        # For x, renormalizing y in float64 nudges only the own score above .625.
        self.assertEqual(discovery._member_loo_win_rate(*groups, rows, valid, weight_fn=rounded),
                         _scalar_loo_rate(*groups, rows, valid, rounded))

    def test_too_few_shared_backbone_probes_cannot_freeze_a_conflict(self):
        x = np.array([1., 0.])
        for complete, partial in ((1, 1), (2, 1), (3, 2)):
            left = [(x, x)] * complete + [(None, x), (x, None)] * partial
            groups, rows = _groups(left, [(-x, -x)] * 3)
            valid = discovery.separation_stats(*groups)[3]
            self.assertTrue(discovery.are_distinct_identities(*groups))
            self.assertEqual(discovery._member_loo_win_rate(*groups, rows, valid), 0.)
            self.assertFalse(discovery.build_core_conflicts(groups, rows)[1])

    def test_sparse_views_and_unscorable_members_cannot_supply_evidence(self):
        x, zero = np.array([1., 0.]), np.zeros(2)
        groups, _ = _groups([(x, x, x, x if i < 2 else None) for i in range(20)],
                            [(x, x, -x if i < 2 else None, -x) for i in range(20)])
        self.assertEqual(discovery.separation_stats(*groups), (0., 0., 0., (True, True, False, False)))
        groups, rows = _groups([(x, None), (x, zero), (None, x), (zero, x)], [(-x, -x)] * 3)
        self.assertTrue(discovery.are_distinct_identities(*groups))
        self.assertFalse(discovery.are_distinct_identities(*groups, rows))
        for n in (1, 2):
            small, rows = _groups([(x, x)] * n, [(-x, -x)] * 3)
            self.assertFalse(discovery.are_distinct_identities(*small, rows))
        missing, rows = _groups([(zero, x, zero)] * 3, [(x, x, x)] * 3)
        self.assertIsNone(discovery.separation_stats(*missing))
        self.assertEqual(len(discovery.agglomerate(missing, vectors=rows)), 2)


def _matched_episode(stage, *sizes):
    """Give every local part the same historical match so only peer checks can split them."""
    row = (np.array([1., 0.]),) * 4
    parts, gallery = [], []
    start = 0
    for cid, size in enumerate(sizes):
        spans = [TimeSpan(2. * i, 2. * i + 2.) for i in range(start, start + size)]
        parts.append(stage._export_cluster(cid, spans, [row] * size))
        start += size
    next_id = stage.MultiSpeakerMethods._link_discovered_speakers_across_episodes([replace(parts[0])], gallery, 1)
    return stage._review_discovery(parts, 1, None, None, .5, []), gallery, next_id


class GlobalClustering(unittest.TestCase):
    def test_frozen_episode_conflict_survives_loose_turns_gallery_and_checkpoint(self):
        stage = _multi_speaker()
        pipeline = stage.MultiSpeakerMethods()
        a, b = _pair(21, 21, .425, (.80,) * 4)
        # Reverse anchors keep both specialists informative. The three short
        # turns attach unambiguously but erase the gap between the original cores.
        rows = (a + b + _mode(4, 1., (-1.,) * 4, width=42)
                + _mode(2, 1., (.98,) * 4, width=42) + _mode(1, 1., (.80,) * 4, width=42))
        spans = [stage.common.TimeSpan(2. * i, 2. * i + (2. if i < 46 else 1.)) for i in range(len(rows))]
        cache = {"turn_vectors": {(sp.start, sp.end): row for sp, row in zip(spans, rows)}}
        rejected = []
        with patch.object(stage.common, "stem_has_valid_speech", return_value=(True, -20., 1.)):
            clusters = pipeline._discover_remaining_speakers(spans, None, None, cache, [], rejected,
                                                             min_output_seconds=.35)
        self.assertFalse(rejected)
        left, right, reverse = clusters
        self.assertEqual([len(c.spans) for c in clusters], [23, 22, 4])
        self.assertIn(right.cluster_id, left.conflict_cluster_ids)
        self.assertIn(left.cluster_id, right.conflict_cluster_ids)
        groups, diluted = _groups(left.member_vectors, right.member_vectors)
        self.assertFalse(discovery.are_distinct_identities(*groups, diluted))

        # Exercise the CED rebuild without changing either of the two diluted modes.
        view = SimpleNamespace(singing=0., speech=1., music=0., expression=0.)
        detector = Mock()
        detector.score_dual_view.return_value = [
            SimpleNamespace(ctx=view, stem=view, clip=view, rejected=sp is spans[42], reason="singing")
            for c in clusters for sp in c.spans
        ]
        reviewed = stage._review_discovery(clusters, 1, None, detector, .5, rejected)
        self.assertEqual(len(reviewed[2].spans), 3)
        self.assertEqual(reviewed[2].conflict_cluster_ids, frozenset({left.cluster_id, right.cluster_id}))

        link = pipeline._link_discovered_speakers_across_episodes
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            stage._save_discovery_state(root, 2, [])
            for label, history in (("empty", None), ("matched", left), ("unrelated", reverse)):
                with self.subTest(history=label):
                    episode, gallery = [replace(c) for c in reviewed], []
                    next_id = link([replace(history)], gallery, 1) if history is not None else 1
                    link(episode, gallery, next_id)
                    self.assertEqual([len(c.spans) for c in episode], [23, 22, 3])
                    self.assertNotEqual(episode[0].speaker_label, episode[1].speaker_label)
                    stage._save_discovery_state(root, 1, episode)
                    locals_, minor = stage._load_discovery_state(root, 2)
                    self.assertFalse(minor)
                    self.assertEqual([c.conflict_cluster_ids for c in locals_],
                                     [c.conflict_cluster_ids for c in reviewed])
                    speakers, demoted = discovery.consolidate_global_clusters(locals_, target_count=2)
                    self.assertEqual([s.turn_count for s in speakers], [23, 22])
                    self.assertEqual(len(demoted), 3)

            # A legacy checkpoint still loads. Without the frozen edge, the
            # diluted modes really would merge under the ordinary global rules.
            path = root / "ep_001.json"
            old = json.loads(path.read_text(encoding="utf-8"))
            for cluster in old["clusters"]:
                del cluster["conflict_cluster_ids"]
            path.write_text(json.dumps(old), encoding="utf-8")
            legacy, _ = stage._load_discovery_state(root, 2)
            speakers, _ = discovery.consolidate_global_clusters(legacy, target_count=2)
            self.assertEqual([s.turn_count for s in speakers], [45])

    def test_cancelled_backbone_and_three_view_exports_reach_global_assignments(self):
        stage = _multi_speaker()
        x = np.array([1., 0.])
        cancelled = [(x, x, None, None), (-x, x, None, None)] * 3
        legacy = [(x, x, x)] * 6
        spans = [stage.common.TimeSpan(2. * i, 2. * i + 2.) for i in range(6)]
        silent = stage._export_cluster(0, spans, cancelled)
        self.assertFalse(silent.seed_indexes)
        np.testing.assert_array_equal(silent.primary_centroid, np.zeros_like(x))
        np.testing.assert_array_equal(silent.secondary_centroid, x)
        exported = stage._export_cluster(1, spans, legacy)
        self.assertEqual(len(exported.seed_indexes), 3)
        stage._review_discovery([exported], 1, None, None, .5, [])
        # A seed selected by an older caller can lose one encoder at export.
        exported.member_vectors[0] = (x, None, x)
        exported.member_scores[0] = .37
        self.assertEqual(stage._seed_affinities(exported)[id(exported.candidates[0])], .37)

        first, second = _local(0, 0, cancelled), _local(0, 1, legacy)
        second.centers = second.centers[:3]
        assignments, gallery, next_id = stage._global_assignments([first, second], [], 2, set())
        self.assertEqual([(assignments[k].score, assignments[k].affinity, assignments[k].is_seed)
                          for k in first.member_keys], [(0., 0., False)] * 6)
        self.assertTrue(all(assignments[k].is_seed and assignments[k].affinity == 1.
                            for k in second.member_keys))
        with tempfile.TemporaryDirectory() as tmp:
            paths = Path(tmp) / "gallery.npz", Path(tmp) / "gallery.json"
            stage._save_gallery(*paths, gallery, next_id)
            restored, _ = stage._load_gallery(*paths)
            np.testing.assert_array_equal(restored[0]["p_centroid"], np.zeros_like(x))
            np.testing.assert_array_equal(restored[1]["ac_centroid"], x)

    def test_demoted_conflict_cannot_return_to_the_winner_or_promote_a_runner_up(self):
        stage = _multi_speaker()
        parent, fragment = _pair(21, 5, .75, (.80,) * 4)
        target, small = _local(0, 0, parent), _local(0, 1, fragment)
        # This diffuse cross-episode rival passes individual attachment (.46)
        # and has no identity veto. The blocked parent still beats it (.72).
        rival = _local(1, 0, _mode(12, .35, (-.10,) * 4, width=26))
        clean = ("clean", target.centers, 2., 0)
        assignments, gallery, _ = stage._global_assignments([target, small, rival], [clean], 2, set())
        self.assertEqual([assignments[key].label for key in small.member_keys], ["_minor_speakers"] * 5)
        self.assertEqual(assignments["clean"].label, "speaker_01")
        self.assertEqual([entry["total_seconds"] for entry in gallery], [44., 24.])

        # This pair only fails the same-episode primary floor (.54 < .55).
        parent, fragment = _pair(21, 5, .48, (.54, .90, .90, .90))
        groups, rows = _groups(parent, fragment)
        self.assertFalse(discovery.distinct_fragment_voices(*groups, rows))
        target, small = _local(0, 0, parent), _local(0, 1, fragment)
        assignments, gallery, _ = stage._global_assignments([target, small], [], 2, set())
        self.assertEqual([assignments[key].label for key in small.member_keys], ["_minor_speakers"] * 5)
        self.assertEqual([entry["total_seconds"] for entry in gallery], [42.])

    def test_excluded_runner_up_still_contests_the_minor_turn_margin(self):
        a, b = _pair(12, 12, .75, (0.,) * 4)
        speakers, _ = discovery.consolidate_global_clusters([_local(0, 0, a), _local(0, 1, b)], target_count=2)
        speakers[1].excluded_turn_keys = frozenset({"ambiguous"})
        probe = _mode(1, 1., (.72,) * 4, width=24)[0]
        self.assertEqual(discovery.recover_minor_turns_globally([("ambiguous", probe, 2., 0)], speakers),
                         ({}, ["ambiguous"]))

    def test_gallery_keeps_the_first_partition_and_checks_all_later_peers(self):
        stage = _multi_speaker()
        link = stage.MultiSpeakerMethods._link_discovered_speakers_across_episodes
        a, b = _pair(12, 12, .56, (.78,) * 4)

        def episode(*parts):
            clusters = []
            for cid, rows in enumerate(parts):
                spans = [stage.common.TimeSpan(30. * cid + 2. * i, 30. * cid + 2. * i + 2.)
                         for i in range(len(rows))]
                clusters.append(stage._export_cluster(cid, spans, rows))
            return clusters

        first, gallery = episode(a, b), []
        self.assertEqual(link(first, gallery, 1), 3)
        self.assertEqual([c.speaker_label for c in first], ["speaker_01", "speaker_02"])
        self.assertEqual([len(c.spans) for c in first], [12, 12])
        # Keep just the first historical speaker so all three local clusters
        # compete for the same label. Two compatible copies may share it.
        later, history = episode(a, b, a), gallery[:1]
        self.assertEqual(link(later, history, 2), 3)
        self.assertEqual([(c.speaker_label, len(c.spans)) for c in later],
                         [("speaker_01", 24), ("speaker_02", 12)])

        # An unrelated history cannot serve as evidence for sharing a new label.
        first_dual, second_dual = _pair(12, 12, .56, (.91, .91, None, None))
        unrelated = _mode(12, 1., (-1., -1., None, None), width=24)
        dual, history = episode(first_dual, second_dual), []
        link(episode(unrelated), history, 1)
        self.assertEqual(link(dual, history, 2), 4)
        self.assertEqual([(c.speaker_label, len(c.spans)) for c in dual],
                         [("speaker_02", 12), ("speaker_03", 12)])

        legacy = episode(a, a)
        legacy[1].member_vectors = []
        self.assertEqual(link(legacy, gallery[:1], 2), 3)
        self.assertEqual([len(c.spans) for c in legacy], [12, 12])

        # Both A and B match the first peer. Only the second peer vetoes B.
        middle = _mode(12, .56, (.96,) * 4, width=24)
        peers, history = episode(middle, a, b), []
        link(episode(middle), history, 1)
        link(peers, history, 2)
        self.assertEqual([(c.cluster_id, len(c.spans)) for c in peers], [(0, 24), (2, 12)])

        # The veto can also be one-sided and live only on an absorbed peer.
        peers = episode(a, a, a)
        peers[1].conflict_cluster_ids = frozenset({2})
        link(peers, gallery[:1], 2)
        self.assertEqual([(c.cluster_id, len(c.spans)) for c in peers], [(0, 24), (2, 12)])
        self.assertEqual(peers[0].conflict_cluster_ids, frozenset({2}))

    def test_gallery_remaps_a_one_sided_conflict_before_checkpointing(self):
        stage = _multi_speaker()
        episode, gallery, next_id = _matched_episode(stage, 6, 6, 6)
        episode[1].conflict_cluster_ids = frozenset({1})  # A stale self-edge must disappear.
        episode[2].conflict_cluster_ids = frozenset({1})
        stage.MultiSpeakerMethods._link_discovered_speakers_across_episodes(episode, gallery, next_id)
        self.assertEqual([(c.cluster_id, c.conflict_cluster_ids) for c in episode],
                         [(0, frozenset()), (2, frozenset({0}))])
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            stage._save_discovery_state(root, 1, episode)
            stage._save_discovery_state(root, 2, [])
            locals_, _ = stage._load_discovery_state(root, 2)
        speakers, demoted = discovery.consolidate_global_clusters(locals_, target_count=2)
        self.assertFalse(demoted)
        self.assertEqual([(s.local_cluster_refs, s.turn_count) for s in speakers],
                         [([(1, 0)], 12), ([(1, 2)], 6)])

    def test_gallery_requires_mature_evidence_and_keeps_every_small_fragment_turn(self):
        stage = _multi_speaker()
        link = stage.MultiSpeakerMethods._link_discovered_speakers_across_episodes
        (left, right), gallery, next_id = _matched_episode(stage, 6, 6)
        rows = right.member_vectors
        for case, evidence, expected in (
            ("truncated", rows[:1], 2), ("missing", [None] * 6, 2), ("empty views", [(None,) * 4] * 6, 2),
            ("too few", rows[:2] + [None] * 4, 2), ("half valid", rows[:3] + [None] * 3, 1),
        ):
            with self.subTest(case=case):
                peers = [replace(left), replace(right, member_vectors=evidence)]
                link(peers, [gallery[0].copy()], next_id)
                self.assertEqual(len(peers), expected)

        def assert_aligned(cluster, count):
            self.assertEqual(len(cluster.spans), count)
            self.assertEqual(len(cluster.member_vectors), count)
            self.assertEqual(len(cluster.member_scores), count)
            pairs = list(stage._strict_zip(cluster.candidates, cluster.member_scores))
            self.assertEqual(len(pairs), count)
            self.assertEqual(set(stage._seed_affinities(cluster)),
                             {id(cluster.candidates[i]) for i in cluster.seed_indexes})

        episode, gallery, next_id = _matched_episode(stage, 6, 2)
        parent, small = episode
        small.member_vectors = [None]
        link(episode, gallery, next_id)
        merged, = episode
        assert_aligned(merged, 8)
        self.assertEqual(merged.spans, parent.spans + small.spans)
        np.testing.assert_array_equal(merged.member_vectors[-2:], [small.centers] * 2)
        self.assertEqual(merged.candidates, parent.candidates + small.candidates)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            stage._save_discovery_state(root, 1, episode)
            (restored,), _ = stage._load_discovery_state(root, 1)
        self.assertEqual(restored.member_keys, [c.diagnostics["discovery_turn_key"] for c in merged.candidates])
        self.assertEqual(restored.member_durations, [sp.duration for sp in merged.spans])
        np.testing.assert_array_equal(restored.member_vectors, merged.member_vectors)

        for parent_size, kept in ((6, 1), (6, 0), (2, 1), (2, 0)):
            with self.subTest(parent_size=parent_size, small_candidates=kept):
                episode, gallery, next_id = _matched_episode(stage, parent_size, 2)
                parent, small = episode
                if parent_size == 6:
                    small.member_vectors = [None]
                small.candidates = small.candidates[:kept]
                link(episode, gallery, next_id)
                self.assertEqual(len(episode), 2)
                self.assertNotEqual(episode[0].speaker_label, episode[1].speaker_label)
                assert_aligned(episode[0], parent_size)
                self.assertEqual(stage._seed_affinities(episode[1]), {})

        episode, gallery, next_id = _matched_episode(stage, 6, 2)
        parent, small = episode
        parent.candidates = []
        small.candidates = []
        small.spans[0] = parent.spans[-1]
        link(episode, gallery, next_id)
        merged, = episode
        self.assertEqual(merged.spans, parent.spans + small.spans)
        self.assertEqual(len(merged.spans), 8)
        self.assertEqual(merged.candidates, [])
        self.assertEqual(stage._seed_affinities(merged), {})

    def test_disjoint_episodes_pool_within_each_role_despite_drift(self):
        locals_ = []
        for ep in range(12):
            angle = (math.acos(.61) if ep >= 6 else 0.) + .003 * (ep % 6)
            rows = _mode(21, .34, (math.cos(angle),) * 4, width=252, start=21 * ep)
            locals_.append(_local(ep, 0, rows))

        # One local pair does not have enough support for the cross-episode veto.
        pair, rows = _groups(locals_[0].member_vectors, locals_[6].member_vectors)
        self.assertFalse(discovery.are_distinct_identities(*pair, rows, g_floor=.095, dt_floor=2.5, loo_floor=.94))
        speakers, demoted = discovery.consolidate_global_clusters(locals_, target_count=2)
        self.assertFalse(demoted)
        self.assertEqual([s.turn_count for s in speakers], [126, 126])
        self.assertCountEqual([s.episode_indexes for s in speakers], [set(range(6)), set(range(6, 12))])
        groups, _ = _groups(*(s.member_vectors for s in speakers))
        gap, delta, noise, _ = discovery.separation_stats(*groups)
        self.assertGreater(gap, .095)
        self.assertGreater(delta / noise, 10.)
        self.assertAlmostEqual(discovery.affinity(discovery.similarities(*[g.centers for g in groups])), .61)

    def test_same_episode_edges_require_stronger_evidence_than_cross_episode(self):
        a, b = _pair(12, 12, .56, (.78,) * 4)
        groups, rows = _groups(a, b)
        self.assertIsNotNone(groups[0].merge_score(groups[1], anchor=False))
        self.assertEqual(len(discovery.agglomerate(groups, anchor=False, vectors=rows)), 2)
        for ep, expected in ((0, 2), (1, 1)):
            with self.subTest(ep=ep):
                speakers, demoted = discovery.consolidate_global_clusters(
                    [_local(0, 0, a), _local(ep, 1, b)], target_count=2)
                self.assertFalse(demoted)
                self.assertEqual(len(speakers), expected)

    def test_same_episode_core_conflict_survives_two_local_additions(self):
        speakers, demoted = discovery.consolidate_global_clusters(
            [_local(0, i, rows) for i, rows in enumerate(_bridge())], target_count=2)
        self.assertFalse(demoted)
        self.assertEqual([s.local_cluster_refs for s in speakers], [[(0, 0), (0, 2)], [(0, 1), (0, 3)]])

    def test_per_episode_member_vote_survives_dilution_in_the_pool(self):
        a, b = _pair(12, 12, .56, (.78,) * 4)
        middle = _mode(12, .56, (math.sqrt(.89),) * 4, width=24)
        voices, rows = _groups(a, b, middle, middle)

        def node(i, ep):
            v = voices[i]
            return discovery._GlobalCluster(v, {ep: 12}, {ep: 24.}, [(ep, i)], [v.centers],
                                            {ep: v.sums}, {ep: v.counts}, views=rows)

        # No conflict table here. Only the competing episode has enough separation.
        left = node(0, 0).join(node(2, 1))
        right = node(1, 0).join(node(3, 2))
        self.assertFalse(discovery.are_distinct_identities(left.voice, right.voice, rows))
        self.assertGreater(left.merge_score(node(1, 3).join(node(3, 2))), .9)
        self.assertIsNone(left.merge_score(right))

    def test_same_episode_expressive_recovery_checks_gap_support_and_character_floor(self):
        expressive = (.90, .80, .64, .74)
        for label, h, fragment_h, channels, recover in (
            ("independent", .56, .56, expressive, False),
            ("weak support", .35, .35, expressive, False),
            ("same speaker", .56, .35, expressive, True),
            ("character veto", .86, .35, (.94, .94, .34, .94), False),
        ):
            with self.subTest(label=label):
                a, b = _pair(21, 5, h, channels, fragment_h)
                groups, rows = _groups(a, b)
                self.assertFalse(discovery.are_distinct_identities(*groups, rows))
                # All parent turns project equally on the fragment, so this is the exact top-three mean.
                topk = discovery.affinity(discovery.similarities(a[0], groups[1].centers))
                if channels == expressive:
                    self.assertGreater(discovery._expr_score(channels), .57)
                    self.assertLess(topk, .64)
                    self.assertEqual(topk >= .56, label != "weak support")
                if label == "independent":
                    gap, delta, noise, _ = discovery.separation_stats(*groups)
                    self.assertGreater(gap, .10)
                    self.assertLess(delta, noise)
                speakers, demoted = discovery.consolidate_global_clusters(
                    [_local(0, 0, a), _local(0, 1, b)], target_count=2)
                self.assertEqual([s.turn_count for s in speakers], [26 if recover else 21])
                self.assertEqual([t[0] for t in demoted], [] if recover else [(0, 1, i) for i in range(5)])

    def test_cross_episode_expressive_recovery_still_needs_identity_agreement(self):
        channels = (.90, .81, .50, .47)
        a, b = _pair(21, 5, .78, channels)
        self.assertGreater(discovery._expr_score(channels), .57)
        speakers, demoted = discovery.consolidate_global_clusters(
            [_local(0, 0, a), _local(1, 0, b)], target_count=2)
        self.assertEqual([s.turn_count for s in speakers], [21])
        self.assertEqual(len(demoted), 5)

    def test_expressive_winner_needs_support_and_cannot_replace_a_blocked_leader(self):
        # A has strong specialist and member support, B wins the expressive
        # reranking on its two acoustic views. Their blended scores differ by >.10.
        a = (.56, .50, .90, .90)
        b = (.95, .89, .52, .44)
        groups, rows = _groups(_mode(2, 1., (1.,) * 4, width=26),
                               _mode(12, 1., a, width=26), _mode(12, 1., b, width=26))

        def node(i):
            g = groups[i]
            n = len(g.member_ids)
            return discovery._GlobalCluster(g, {i: n}, {i: 2. * n}, [(i, 0)], [g.centers],
                                            {i: g.sums}, {i: g.counts}, core_ids=frozenset({i}), views=rows)

        def match(dest, channels, support):
            return .55 * discovery.affinity(channels) + .45 * support, dest, channels, support

        fragment, targets = node(0), [node(1), node(2)]
        weak = {1: match(1, b, .47)}
        self.assertIsNone(discovery._fragment_destination(fragment, weak, targets, rows))
        matches = {0: match(0, a, .90), 1: match(1, b, .48)}
        self.assertGreater(matches[0][0] - matches[1][0], .10)
        self.assertEqual(discovery._fragment_destination(fragment, matches, targets, rows)[1], 1)
        self.assertIsNone(discovery._fragment_destination(fragment, matches, targets, rows, {(0, 1)}))

        # Real top-three support puts A at .641 and B at .550. B wins the
        # expressive reranking, but cannot replace a blocked leader this far ahead.
        groups, rows = _groups(_mode(2, 1., (1.,) * 4, width=26),
                               _mode(12, .43, (.50, .44, .90, .90), width=26, start=2),
                               _mode(12, .72, (.96, .90, .48, .30), width=26, start=14))
        nodes = [node(i) for i in range(3)]
        turns = [(i, rows[i], 2., ep) for ep, group in enumerate(groups) for i in group.member_ids]
        recovered = discovery._recover_global_fragments(nodes, rows, turns)
        self.assertEqual([g.refs for g in recovered if g.turn_count == 14], [[(2, 0), (0, 0)]])
        blocked = discovery._recover_global_fragments(nodes, rows, turns, {(0, 1)})
        self.assertEqual([g.turn_count for g in blocked], [2, 12, 12])

    def test_a_frozen_conflict_survives_pooling_before_either_recovery_path(self):
        diffuse = _mode(21, .35, (1.,) * 4, width=33)
        core = _mode(5, .75, (1.,) * 4, width=33, start=21)
        # Opposing residuals dilute the competing episode without moving its center.
        loose = _mode(2, -.60, (1.,) * 4, width=33, start=31)
        for channels in ((.90, .80, .64, .74), (.84, .75, .60, .66)):
            with self.subTest(channels=channels):
                fragment = _mode(5, .75, channels, width=33, start=26)
                (other_ep, local, rival, extra), rows = _groups(diffuse, core, fragment, loose)
                self.assertTrue(discovery.are_distinct_identities(local, rival, rows))
                diluted = local.join(extra)
                self.assertFalse(discovery.distinct_fragment_voices(rival, diluted, rows))
                self.assertFalse(discovery.distinct_fragment_voices(rival, other_ep.join(diluted), rows))
                # The pooled target has a different ID. Top-three support is
                # .665 (regular) or .614 (expressive), entirely from the old core.
                locals_ = [_local(0, 0, diffuse), _local(1, 0, core), _local(1, 1, fragment), _local(1, 2, loose)]
                speakers, demoted = discovery.consolidate_global_clusters(locals_, target_count=2)
                self.assertEqual([s.local_cluster_refs for s in speakers], [[(0, 0), (1, 0), (1, 2)]])
                self.assertEqual([t[0] for t in demoted], locals_[2].member_keys)
                with patch.object(discovery, "build_core_conflicts", side_effect=lambda groups, views: (groups, set())):
                    unguarded, _ = discovery.consolidate_global_clusters(locals_, target_count=2)
                self.assertEqual([s.turn_count for s in unguarded], [len(rows)])

    def test_new_same_episode_core_blocks_recovery_after_two_two_one_pooling(self):
        diffuse = _mode(21, .35, (1.,) * 4, width=31)
        core = _mode(5, .75, (1.,) * 4, width=31, start=21)
        fragment = _mode(5, .75, (.90, .80, .64, .74), width=31, start=26)
        parts = [diffuse, core[:2], core[2:4], core[4:], fragment]
        # None of the individual pieces is mature enough to freeze an edge.
        # A per-episode vote after pooling is the only remaining veto.
        locals_ = [_local(int(i > 0), i, part) for i, part in enumerate(parts)]
        speakers, demoted = discovery.consolidate_global_clusters(locals_, target_count=2)
        self.assertEqual([s.local_cluster_refs for s in speakers], [[(0, 0), (1, 1), (1, 2), (1, 3)]])
        self.assertEqual([t[0] for t in demoted], locals_[-1].member_keys)
        self.assertEqual(speakers[0].excluded_turn_keys, frozenset(locals_[-1].member_keys))

    def test_incompatible_runner_up_still_contests_regular_and_expressive_recovery(self):
        # Rival fails VA locally. It trails by less than .075 in the blend and
        # by just .01 on both acoustic channels, so neither path has a clear win.
        target = _local(0, 0, _mode(21, .86, (.92, .87, .65, .50), width=47))
        rival = _local(0, 1, _mode(21, 1., (.91, .86, .69, .20), width=47, start=21, sign=-1))
        fragment = _local(0, 2, _mode(5, .35, (1.,) * 4, width=47, start=42))
        alone, demoted = discovery.consolidate_global_clusters([target, fragment], target_count=2)
        self.assertEqual([s.turn_count for s in alone], [26])
        self.assertFalse(demoted)
        contested, demoted = discovery.consolidate_global_clusters([target, rival, fragment], target_count=2)
        self.assertEqual([s.turn_count for s in contested], [21, 21])
        self.assertEqual([t[0] for t in demoted], fragment.member_keys)


if __name__ == "__main__":
    unittest.main()
