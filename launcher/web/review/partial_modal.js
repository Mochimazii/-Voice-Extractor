/**
 * Voice Extractor Studio — Partial Contamination Excision Modal & Bounds Controller
 * Extracted from launcher/web/review.js (L6089-L6141, L6694-L6923).
 *
 * Named exports:
 * - segEffectiveBounds(seg, rev, deck?) -> { dur: number, effStart: number, effEnd: number }
 * - countValidKeepSegments(dur, intervals, effStart?, effEnd?, minKeepSegmentSec?) -> number
 * - countManualPartialTextParts(text) -> number
 * - createPartialModalController(deps) -> {
 *     segEffectiveBounds,
 *     countValidKeepSegments,
 *     countManualPartialTextParts,
 *     warnIfPartialTextCountMismatch,
 *     openPartialModal,
 *   }
 *
 * Exact `deps` contract for `createPartialModalController(deps)` (all required):
 * - state {Object}
 *     Shared mutable review view state object (must be passed by reference):
 *       - reads:  currentBatch, detailReqSeq, reviews, transcriptDraftSeq, manualEditSeqBySeg (Map)
 *       - writes: reviews[ordStr], transcriptDraftSeq, transcriptDraftOrd, manualEditSeqBySeg.set(...)
 * - deck {Object}
 *     WaveformDeck instance providing:
 *       - path: string
 *       - duration: number
 *       - effectiveStart(): number
 *       - effectiveEnd(): number
 *       - setIntervals(intervals: Array<[number, number]>): void
 * - toast {Object}
 *     Toast notification service:
 *       - info(message: string): void
 *       - warn(message: string, durationMs?: number): void
 *       - error(message: string): void
 * - modal {Object}
 *     Modal dialog service:
 *       - open(options: Object): { close(): void } | null
 *       - isLocked?(): boolean
 *       - close?(): void
 * - escapeHtml {(value: unknown) => string}
 * - getIntervals {(review: Object | null | undefined) => Array<[number, number]>}
 *     Maps to `_getIntervals` in review.js.
 * - trackReviewModal {(closeFn: () => void) => (() => void)}
 *     Maps to `_trackReviewModal` in review.js.
 * - isReviewModalStale {(modalBatch: string, modalDetailGen: number, closeFn?: () => void) => boolean}
 *     Maps to `_isReviewModalStale` in review.js.
 * - isInteractionLocked {() => boolean}
 *     Maps to `_isInteractionLocked` in review.js.
 * - isSpeakerAttributionView {() => boolean}
 *     Maps to `_isSpeakerAttributionView` in review.js.
 * - isSeedBlockedLabel {(label: string | null | undefined) => boolean}
 *     Maps to `_isSeedBlockedLabel` in review.js.
 * - setToolMode {(mode: "mark" | "span" | null) => void}
 *     Maps to `_setToolMode` in review.js.
 * - pushUndo {(ordinals: Array<string | number>, options?: { includeSeedState?: boolean }) => void}
 *     Maps to `_pushUndo` in review.js.
 * - sttEditSignature {(rev: Object | null | undefined) => string}
 *     Maps to `_sttEditSignature` in review.js.
 * - sttEditSigMatches {(localSig: string, eventSig: unknown) => boolean}
 *     Maps to `_sttEditSigMatches` in review.js.
 * - restoreAutoSeedIfNeeded {(seg: Object, ordStr: string) => void}
 *     Maps to `_restoreAutoSeedIfNeeded` in review.js.
 * - markReviewDirty {(ords?: string | number | Array<string | number> | Set<number> | null) => number}
 *     Maps to `_markReviewDirty` in review.js.
 * - segSttKey {(seg: Object | null | undefined, batchId?: string) => string}
 *     Maps to `_segSttKey` in review.js.
 * - clearManualTranscriptTracking {(ordNum: number, options?: { fields?: string[] | null }) => void}
 *     Maps to `_clearManualTranscriptTracking` in review.js.
 * - scheduleAutoEditStt {(seg: Object, options?: { delayMs?: number }) => void}
 *     Maps to `_scheduleAutoEditStt` in review.js.
 * - cancelAutoEditStt {(segOrKey: Object | string) => void}
 *     Maps to `_cancelAutoEditStt` in review.js.
 * - clearPendingEditSttState {(seg: Object | null | undefined) => void}
 *     Maps to `_clearPendingEditSttState` in review.js.
 * - markManualTextDirty {(ord: number | string, dirtySeq?: number) => void}
 *     Maps to `_markManualTextDirty` in review.js.
 * - rebuildFiltered {(keepScroll?: boolean) => void}
 *     Maps to `_rebuildFiltered` in review.js.
 * - renderDeck {() => void}
 *     Maps to `_renderDeck` in review.js.
 * - updateSeedStats {() => void}
 *     Maps to `_updateSeedStats` in review.js.
 * - scheduleSaveReviews {(delayMs?: number) => void}
 *     Maps to `scheduleSaveReviews` in review.js.
 */

import { computeKeepSegments, hasValidKeepSegment, mergeIntervals } from "../waveform.js";

const DEFAULT_MIN_KEEP_SEGMENT_SEC = 0.35;

function _round4(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  const rounded = Number(n.toFixed(4));
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function segEffectiveBounds(seg, rev, deck = null) {
  const segPath = seg ? seg.path || seg.file || seg.audio_file || "" : "";
  if (segPath && deck && deck.path === segPath && deck.duration > 0) {
    return { dur: deck.duration, effStart: deck.effectiveStart(), effEnd: deck.effectiveEnd() };
  }
  const dur = Math.max(0, Number(seg?.duration || 0));
  const adj = rev?.boundary_adjust && typeof rev.boundary_adjust === "object" ? rev.boundary_adjust : null;
  const ctx = seg?.context && seg.context.available && seg.context.stem_path ? seg.context : null;
  const lRaw = Number(adj?.left_delta || 0);
  const rRaw = Number(adj?.right_delta || 0);
  const minLeft = ctx ? -Math.max(0, Number(ctx.core_start) || 0) : 0;
  const maxRight = ctx ? Math.max(0, (Number(ctx.stem_duration) || 0) - (Number(ctx.core_end) || 0)) : 0;
  const effStart = Math.max(minLeft, Math.min(dur + maxRight - 0.05, ctx ? lRaw : Math.max(0, lRaw)));
  const effEnd = Math.max(
    effStart + 0.05,
    Math.min(dur + maxRight, dur + (ctx ? rRaw : Math.min(0, rRaw)))
  );
  return { dur, effStart, effEnd };
}

export function countValidKeepSegments(
  dur,
  intervals,
  effStart = 0,
  effEnd = dur,
  minKeepSegmentSec = DEFAULT_MIN_KEEP_SEGMENT_SEC
) {
  return computeKeepSegments(dur, intervals, effStart, effEnd).filter(
    ([a, b]) => b - a >= minKeepSegmentSec - 1e-6
  ).length;
}

export function countManualPartialTextParts(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return 0;
  const norm = trimmed.replace(/；；/g, ";;");
  if (norm.includes(";;")) {
    return norm.split(";;").length;
  }
  return trimmed
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter(Boolean).length;
}

export function createPartialModalController(deps) {
  const {
    state,
    deck,
    toast,
    modal,
    escapeHtml,
    getIntervals,
    trackReviewModal,
    isReviewModalStale,
    isInteractionLocked,
    isSpeakerAttributionView,
    isSeedBlockedLabel,
    setToolMode,
    pushUndo,
    sttEditSignature,
    sttEditSigMatches,
    restoreAutoSeedIfNeeded,
    markReviewDirty,
    segSttKey,
    clearManualTranscriptTracking,
    scheduleAutoEditStt,
    cancelAutoEditStt,
    clearPendingEditSttState,
    markManualTextDirty,
    rebuildFiltered,
    renderDeck,
    updateSeedStats,
    scheduleSaveReviews,
  } = deps;

  function boundSegEffectiveBounds(seg, rev, deckOverride = deck) {
    return segEffectiveBounds(seg, rev, deckOverride);
  }

  function warnIfPartialTextCountMismatch(rev, dur, intervals, effStart = 0, effEnd = dur) {
    if (!rev || rev.label !== "partial" || rev.partial_stt_auto) return false;
    const textCount = countManualPartialTextParts(rev.partial_text);
    if (textCount <= 0) return false;
    const keepCount = countValidKeepSegments(dur, intervals, effStart, effEnd);
    if (keepCount <= 0) return false;
    if ((textCount > 1 || keepCount > 1) && textCount !== keepCount) {
      toast.warn(
        `当前保留段为 ${keepCount} 段，手工台词为 ${textCount} 段，已保留原草稿，请核对并用 ;; 或换行重新对齐`,
        5500
      );
      return true;
    }
    return false;
  }

  async function openPartialModal(seg, prev) {
    const modalBatch = state.currentBatch;
    const modalDetailGen = state.detailReqSeq;
    const existing = getIntervals(prev);
    const initialIntervalEntries = existing
      .filter((pair) => Array.isArray(pair) && pair.length >= 2)
      .map(([a, b]) => {
        const na = Number(a);
        const nb = Number(b);
        return {
          pair: [na, nb],
          startText: na.toFixed(2),
          endText: nb.toFixed(2),
        };
      })
      .filter((item) => Number.isFinite(item.pair[0]) && Number.isFinite(item.pair[1]) && item.pair[1] > item.pair[0]);
    const defaultVal = initialIntervalEntries.map((item) => `${item.startText}-${item.endText}`).join("; ");
    const { dur } = boundSegEffectiveBounds(seg, prev);
    const normPartialText = (val) => String(val ?? "").replace(/\r\n?/g, "\n");
    let initialText = normPartialText(prev?.partial_text);
    const hadAutoPartial = Boolean(prev?.partial_stt_auto);
    let modalHandle = null;
    const untrackModal = trackReviewModal(() => {
      if (modalHandle?.close) modalHandle.close();
      else if (!modal.isLocked?.()) modal.close?.();
    });

    modalHandle = modal.open({
      title: `标记部分混入 #${String(seg.ordinal).padStart(3, "0")}`,
      bodyHtml: `
        <label style="font-size:12px;font-weight:550;">污染区间</label>
        <input class="input mono" id="pm-intervals" type="text" value="${escapeHtml(defaultVal)}" placeholder="0.50-1.20; 2.80-3.40" />
        <label style="font-size:12px;font-weight:550;">保留段文本</label>
        <textarea class="textarea" id="pm-text" rows="2" placeholder="每行对应一段保留语音（或以 ;; 分隔），留空自动截取">${escapeHtml(prev?.partial_text || "")}</textarea>
      `,
      footerButtons: [
        {
          label: "改用波形拖拽标记",
          className: "btn-ghost",
          onClick: ({ close }) => {
            if (isReviewModalStale(modalBatch, modalDetailGen, close)) return;
            close();
            setToolMode(null);
            toast.info("直接在波形上按住鼠标左键拖拽即可标记红色混入区间");
          },
        },
        { label: "取消", className: "btn-ghost" },
        {
          label: "应用标记",
          className: "btn-primary",
          onClick: ({ body, close }) => {
            if (isInteractionLocked()) return;
            if (isReviewModalStale(modalBatch, modalDetailGen, close)) return;
            const raw = body.querySelector("#pm-intervals").value.trim();
            const pText = normPartialText(body.querySelector("#pm-text").value);
            if (!raw) {
              toast.warn("请输入至少一个污染区间，或改用波形拖拽标记");
              return;
            }
            const ordStr = String(seg.ordinal);
            const prevLive = state.reviews[ordStr] || prev || {};
            const { dur: liveDur, effStart, effEnd } = boundSegEffectiveBounds(seg, prevLive);
            const checkDur = liveDur || dur;
            const parsedTokens = [];
            for (const part of raw.split(/[;；]/)) {
              const m = part.trim().match(/^(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)$/);
              if (!m) {
                toast.error(`区间格式无效：${part}`);
                return;
              }
              parsedTokens.push({
                startText: m[1],
                endText: m[2],
                a: Number(m[1]),
                b: Number(m[2]),
              });
            }
            const intervalsInputUnchanged =
              initialIntervalEntries.length > 0 &&
              parsedTokens.length === initialIntervalEntries.length &&
              parsedTokens.every(
                (tok, idx) =>
                  tok.startText === initialIntervalEntries[idx].startText &&
                  tok.endText === initialIntervalEntries[idx].endText
              );
            let merged;
            if (intervalsInputUnchanged) {
              merged = initialIntervalEntries.map((item) => [item.pair[0], item.pair[1]]);
              for (const [a, b] of merged) {
                if (!(0 <= a && a < b && b <= checkDur + 0.02)) {
                  toast.error(`区间 ${a.toFixed(2)}-${b.toFixed(2)} 超出片段范围 (0–${checkDur.toFixed(2)}s)`);
                  return;
                }
              }
            } else {
              const parsed = [];
              for (const { a, b } of parsedTokens) {
                if (!(0 <= a && a < b && b <= checkDur + 0.02)) {
                  toast.error(`区间 ${a}-${b} 超出片段范围 (0–${checkDur.toFixed(2)}s)`);
                  return;
                }
                parsed.push([a, Math.min(b, checkDur)]);
              }
              merged = mergeIntervals(parsed, checkDur);
            }
            if (!merged.length) {
              toast.error("有效污染区间为空或过短（单段需至少 0.01 秒）");
              return;
            }
            if (!hasValidKeepSegment(checkDur, merged, effStart, effEnd)) {
              toast.error(
                isSpeakerAttributionView()
                  ? "保留段不足 0.35 秒或覆盖了整句，请改标重叠或跳过"
                  : "保留段不足 0.35 秒或覆盖了整句，请改选 [2] 非目标"
              );
              return;
            }
            const prevIntervalsNorm =
              prevLive.label === "partial"
                ? getIntervals(prevLive)
                    .filter((pair) => Array.isArray(pair) && pair.length >= 2)
                    .map(([a, b]) => [_round4(a), _round4(b)])
                    .filter(([a, b]) => b > a)
                    .sort((x, y) => x[0] - y[0] || x[1] - y[1])
                : [];
            const nextIntervalsNorm = merged
              .map(([a, b]) => [_round4(a), _round4(b)])
              .filter(([a, b]) => b > a)
              .sort((x, y) => x[0] - y[0] || x[1] - y[1]);
            const intervalsChanged =
              prevLive.label !== "partial" ||
              JSON.stringify(prevIntervalsNorm) !== JSON.stringify(nextIntervalsNorm);
            const textEdited = pText !== initialText;
            if (!intervalsChanged && !textEdited && prevLive.label === "partial") {
              close();
              return;
            }
            const trimmedPText = pText.trim();
            const dropStalePartialText = intervalsChanged && !textEdited;
            const unchangedAutoPartial =
              !intervalsChanged &&
              !textEdited &&
              hadAutoPartial &&
              Boolean(prevLive.partial_stt_auto);
            const effectivePartialText = dropStalePartialText || trimmedPText === "" ? "" : pText;
            const effectiveTrimmedText = effectivePartialText.trim();

            const wasSeedBlocked = isSeedBlockedLabel(prevLive.label);
            pushUndo([ordStr], { includeSeedState: wasSeedBlocked });
            const keepManualRevisedText = prevLive.revised_text !== undefined && !prevLive.boundary_stt_auto;
            const nextReview = {
              ...(keepManualRevisedText ? { revised_text: prevLive.revised_text } : {}),
              ...(prevLive.boundary_adjust ? { boundary_adjust: prevLive.boundary_adjust } : {}),
              ...(prevLive.notes !== undefined && prevLive.notes !== null ? { notes: prevLive.notes } : {}),
              partial_text: effectivePartialText,
              ordinal: seg.ordinal,
              filename: seg.filename,
              label: "partial",
              partial_intervals: merged,
              partial_start: merged[0][0],
              partial_end: merged[0][1],
            };
            if (unchangedAutoPartial) {
              nextReview.partial_stt_auto = true;
            }
            if (!intervalsChanged && !textEdited && !dropStalePartialText && Array.isArray(prevLive.partial_texts)) {
              nextReview.partial_texts = JSON.parse(JSON.stringify(prevLive.partial_texts));
            }
            const nextReviewSig = sttEditSignature(nextReview);
            if (!intervalsChanged && nextReviewSig) {
              if (unchangedAutoPartial && prevLive.stt_edit_sig && sttEditSigMatches(nextReviewSig, prevLive.stt_edit_sig)) {
                nextReview.stt_edit_sig = prevLive.stt_edit_sig;
              }
              if (prevLive.language && prevLive.language_sig && sttEditSigMatches(nextReviewSig, prevLive.language_sig)) {
                nextReview.language = prevLive.language;
                nextReview.language_sig = prevLive.language_sig;
              }
            }
            state.reviews[ordStr] = nextReview;
            if (wasSeedBlocked) {
              restoreAutoSeedIfNeeded(seg, ordStr);
            }
            const partialDirtySeq = markReviewDirty(seg.ordinal);

            const ordNum = Number(seg.ordinal);
            const segKey = segSttKey(seg);
            if (dropStalePartialText || (intervalsChanged && effectiveTrimmedText === "")) {
              clearManualTranscriptTracking(ordNum, { fields: ["partial_text"] });
              scheduleAutoEditStt(seg);
            } else if (effectiveTrimmedText !== "" && !unchangedAutoPartial) {
              cancelAutoEditStt(segKey || seg);
              clearPendingEditSttState(seg);
              state.transcriptDraftSeq += 1;
              state.transcriptDraftOrd = seg.ordinal;
              if (segKey) state.manualEditSeqBySeg.set(segKey, state.transcriptDraftSeq);
              markManualTextDirty(ordNum, partialDirtySeq);
            } else if (!intervalsChanged && effectiveTrimmedText === "") {
              cancelAutoEditStt(segKey || seg);
              clearPendingEditSttState(seg);
              if (textEdited && String(prevLive.partial_text ?? "").trim() !== "") {
                state.transcriptDraftSeq += 1;
                state.transcriptDraftOrd = seg.ordinal;
                if (segKey) state.manualEditSeqBySeg.set(segKey, state.transcriptDraftSeq);
                markManualTextDirty(ordNum, partialDirtySeq);
              }
            }

            deck.setIntervals(merged);
            rebuildFiltered(true);
            renderDeck();
            if (wasSeedBlocked) updateSeedStats();
            scheduleSaveReviews(150);
            close();
            warnIfPartialTextCountMismatch(nextReview, checkDur, merged, effStart, effEnd);
          },
        },
      ],
      onMount: ({ body }) => {
        const pmText = body.querySelector("#pm-text");
        if (pmText) {
          pmText.value = normPartialText(prev?.partial_text);
          initialText = normPartialText(pmText.value);
        }
        body.querySelector("#pm-intervals")?.focus();
      },
      onClose: () => untrackModal(),
    });
    if (modalHandle === null) untrackModal();
  }

  return {
    segEffectiveBounds: boundSegEffectiveBounds,
    countValidKeepSegments,
    countManualPartialTextParts,
    warnIfPartialTextCountMismatch,
    openPartialModal,
  };
}
