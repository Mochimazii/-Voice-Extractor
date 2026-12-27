/**
 * Voice Extractor Studio — Review Mastering Deck, Context Pad, Decision Grid & Speaker Strip Controller
 * Extracted from launcher/web/review.js:
 * - L133-L168:   allSpkBlurRaf / allSpkBlurTimer & all-speaker <select> blur helpers
 * - L4630-L4891: filter chips, all-speaker picker/confirm actions & decision grid rendering/sync
 * - L4901-L4999: speaker capsule strip & horizontal scroll fade sync
 * - L5572-L6083: pad/boundary formatters, duration helpers, context pad controls,
 *                deck loading, selection sync, selectSegment, renderDeck & renderAll
 *
 * Named exports:
 * - formatPadValue(val: number | string) -> string
 * - formatBoundaryStatus(leftDelta: number, rightDelta: number) -> string
 * - createDeckViewController(deps) -> DeckViewController (25 methods; preserves `selectSegment` name)
 *
 * Dependencies (`deps`) — exact manifest (58 keys: 57 required, 1 optional):
 *
 * 1. DOM, Shared State, Services & Constants
 *   container: HTMLElement
 *     Review view root element (queries #rev-filter-chips, #rev-decision-grid, #rev-allspk-pad,
 *     #rev-allspk-select, #rev-speaker-strip, #rev-speaker-capsules, #rev-speaker-actions,
 *     #spk-rename-btn, #spk-merge-btn, #spk-seeds-btn, #wave-boundary-label, #tp-reset-bounds,
 *     #deck-dur, #wave-context-bar, #wave-context-unavail, #wave-pad-input, #wave-pad-dec,
 *     #wave-pad-inc, #wave-context-presets, #rev-deck-empty, #rev-deck-main, #rev-deck-empty-title,
 *     #rev-deck-empty-sub, #rev-empty-import-btn, #deck-ord, #deck-filename, #deck-spk-pill,
 *     #deck-telemetry, #tp-keep-play, #tp-clear-partial, #wave-interval-tags,
 *     #rev-blind-chk, #rev-autonext-chk).
 *   state: Object
 *     Shared mutable review state object (must be passed by reference):
 *       - reads:  detail, currentBatch, currentSegIndex, filteredIndices, reviews, filterCounts,
 *                 seedMode, filter, speakerFilterMode, selectedSpeakerName, contextPad,
 *                 contextPadCustomized, activeContextPad, videoPreviewEnabled, inlineEditOrd,
 *                 saveTimer, selectedSegIndices
 *       - writes: reviews[ordStr], contextPad, contextPadCustomized, activeContextPad,
 *                 currentSegIndex, hoveredNeighborSegIdx, transcriptDirtyOrd, lastAnchorSegIdx
 *   store: Object
 *     Shared app store; reads `store.activeView`, `store.settings.blind_mode`,
 *     and `store.settings.auto_next_on_rate`.
 *   deck: WaveformDeck
 *     Reads `deck.path`, `deck.duration`, `deck.contextActive`;
 *     calls `deck.load(options)` and `deck.setNeighbors(neighbors)`.
 *   toast: { info(msg: string, durationMs?: number): void, warn(msg: string, durationMs?: number): void }
 *   escapeHtml(value: unknown) -> string
 *   basename(filePath: string) -> string
 *   formatDuration(seconds: number) -> string
 *   decisions: Array<{ key: string, label: string, text: string, short?: string }>
 *     Decision pad metadata list (`DECISIONS`).
 *   allSpeakersDefectDecisions?: Array<{ key: string, label: string, text: string, short?: string }> [optional]
 *     Defect decision pads shown in speaker-attribution view (`ALL_SPEAKERS_DEFECT_DECISIONS`).
 *     Defaults to `decisions.filter((d) => d.label !== "correct" && d.label !== "wrong")`.
 *   regroupPendingHint: string
 *     Warning message shown when multi-episode regrouping is pending (`REGROUP_PENDING_HINT`).
 *
 * 2. Segment, Speaker & Permission Accessors
 *   getSeg(idx?: number) -> Object | null                           (maps to `_seg`)
 *   getRev(seg: Object | null) -> Object | null                     (maps to `_rev`)
 *   getPendingReviewSaves() -> number                               (live `pendingReviewSaves` counter)
 *   isInteractionLocked() -> boolean                                (maps to `_isInteractionLocked`)
 *   isRegroupPending() -> boolean                                   (maps to `_isRegroupPending`)
 *   isBatchStructureEditable() -> boolean                           (maps to `_isBatchStructureEditable`)
 *   getStructEditLockHint() -> string                               (maps to `_structEditLockHint`)
 *   isSpeakerAttributionView() -> boolean                           (maps to `_isSpeakerAttributionView`)
 *   hasConcreteSpeakerAttribution(seg: Object | null, rev?: Object | null) -> boolean
 *                                                                   (maps to `_hasConcreteSpeakerAttribution`)
 *   attributedActiveSpeakerInAllView(seg: Object | null, rev?: Object | null) -> string
 *                                                                   (maps to `_attributedActiveSpeakerInAllView`)
 *   concreteSpeakers() -> Array<Object>                             (maps to `_concreteSpeakers`)
 *   remainingSegments(segs?: Array<Object>) -> Array<Object>        (maps to `_remainingSegments`)
 *   isEffectiveSeed(seg: Object) -> boolean                         (maps to `_isEffectiveSeed`)
 *
 * 3. Review, Waveform, Persistence & Auto-STT Callbacks
 *   getIntervals(rev: Object | null) -> Array<[number, number]>     (maps to `_getIntervals`)
 *   computeDeckNeighbors(seg: Object) -> Array<Object>              (maps to `_computeDeckNeighbors`)
 *   hasDraftPayload(entry: Object | null | undefined) -> boolean    (maps to `_hasDraftPayload`)
 *   isReviewDirty() -> boolean                                      (maps to `_isReviewDirty`)
 *   markReviewDirty(ords?: number | Array<number> | null) -> number (maps to `_markReviewDirty`)
 *   pushUndo(ordinals: Array<string | number>, opts?: Object) -> void
 *                                                                   (maps to `_pushUndo`)
 *   scheduleSaveReviews(delayMs?: number) -> void                   (maps to `scheduleSaveReviews`)
 *   saveReviewsNow(silent?: boolean, opts?: { commitInline?: boolean }) -> Promise<boolean>
 *                                                                   (maps to `saveReviewsNow`)
 *   commitInlineEdit(opts?: { scheduleSave?: boolean, rerender?: boolean }) -> void
 *                                                                   (maps to `_commitInlineEdit`)
 *   setSaveIndicator(mode: string, text: string) -> void            (maps to `_setSaveIndicator`)
 *   assignOrConfirmSpeakerInAllView(targetSpeaker: string) -> Promise<void> | void
 *                                                                   (maps to `assignOrConfirmSpeakerInAllView`)
 *   sttEditSignature(rev: Object | null) -> string                  (maps to `_sttEditSignature`)
 *   cancelAutoEditStt(segOrKey: Object | string) -> void            (maps to `_cancelAutoEditStt`)
 *   invalidateEditTextForSigChange(rev: Object, seg?: Object | null, opts?: Object) -> void
 *                                                                   (maps to `_invalidateEditTextForSigChange`)
 *   clearPendingEditSttState(seg: Object) -> void                   (maps to `_clearPendingEditSttState`)
 *   scheduleAutoEditStt(seg: Object, opts?: { delayMs?: number }) -> void
 *                                                                   (maps to `_scheduleAutoEditStt`)
 *   scheduleAutoRawSttIfEmpty(seg: Object, opts?: { delayMs?: number }) -> void
 *                                                                   (maps to `_scheduleAutoRawSttIfEmpty`)
 *   warnIfPartialTextCountMismatch(
 *     rev: Object, dur: number, intervals: Array<[number, number]>, effStart?: number, effEnd?: number
 *   ) -> void                                                       (maps to `_warnIfPartialTextCountMismatch`)
 *
 * 4. Sibling View / Controller Render & Sync Callbacks
 *   rebuildFiltered(keepScroll?: boolean) -> void                   (maps to `_rebuildFiltered`)
 *   renderVirtualRows() -> void                                     (maps to `_renderVirtualRows`)
 *   scrollSegIntoView(segIdx: number) -> void                       (maps to `_scrollSegIntoView`)
 *   renderSpanBar() -> void                                         (maps to `_renderSpanBar`)
 *   closeWaveCtxMenu() -> void                                      (maps to `_closeWaveCtxMenu`)
 *   syncVideoSource(seg: Object | null) -> void                     (maps to `_syncVideoSource`)
 *   syncSegmentOpButtons() -> void                                  (maps to `_syncSegmentOpButtons`)
 *   syncSpeakerActionButtons() -> void                              (maps to `_syncSpeakerActionButtons`)
 *   syncTrustMainButton() -> void                                   (maps to `_syncTrustMainButton`)
 *   syncSttButton() -> void                                         (maps to `_syncSttButton`)
 *   syncLlmCorrectButton() -> void                                  (maps to `() => llm.syncLlmCorrectButton()`)
 *   renderSegmentLangPill(seg: Object | null, rev?: Object | null) -> void
 *                                                                   (maps to `_renderSegmentLangPill`)
 *   syncExportEdgeControls() -> void                                (maps to `_syncExportEdgeControls`)
 *   syncExportVideoState() -> void                                  (maps to `_syncExportVideoState`)
 *   renderExportFooter() -> void                                    (maps to `_renderExportFooter`)
 *   renderMultiSelectBar() -> void                                  (maps to `_renderMultiSelectBar`)
 */

import { hasValidKeepSegment } from "../waveform.js";

export function formatPadValue(val) {
  const n = Math.max(0, Number(val) || 0);
  return String(Number(n.toFixed(2)));
}

export function formatBoundaryStatus(leftDelta, rightDelta) {
  const l = Number(leftDelta) || 0;
  const r = Number(rightDelta) || 0;
  const hasL = Math.abs(l) > 1e-4;
  const hasR = Math.abs(r) > 1e-4;
  if (!hasL && !hasR) return "边界: 原始 ±0.00s";
  const lStr = !hasL ? "原始" : l < 0 ? `左扩 ${Math.abs(l).toFixed(2)}s` : `左剪 ${l.toFixed(2)}s`;
  const rStr = !hasR ? "原始" : r > 0 ? `右扩 ${r.toFixed(2)}s` : `右剪 ${Math.abs(r).toFixed(2)}s`;
  return `边界: ${lStr} / ${rStr}`;
}

export function createDeckViewController(deps = {}) {
  const {
    container,
    state,
    store,
    deck,
    toast,
    escapeHtml,
    basename,
    formatDuration,
    decisions,
    allSpeakersDefectDecisions,
    regroupPendingHint,
    getSeg,
    getRev,
    getPendingReviewSaves,
    isInteractionLocked,
    isRegroupPending,
    isBatchStructureEditable,
    getStructEditLockHint,
    isSpeakerAttributionView,
    hasConcreteSpeakerAttribution,
    attributedActiveSpeakerInAllView,
    concreteSpeakers,
    remainingSegments,
    isEffectiveSeed,
    getIntervals,
    computeDeckNeighbors,
    hasDraftPayload,
    isReviewDirty,
    markReviewDirty,
    pushUndo,
    scheduleSaveReviews,
    saveReviewsNow,
    commitInlineEdit,
    setSaveIndicator,
    assignOrConfirmSpeakerInAllView,
    sttEditSignature,
    cancelAutoEditStt,
    invalidateEditTextForSigChange,
    clearPendingEditSttState,
    scheduleAutoEditStt,
    scheduleAutoRawSttIfEmpty,
    warnIfPartialTextCountMismatch,
    rebuildFiltered,
    renderVirtualRows,
    scrollSegIntoView,
    renderSpanBar,
    closeWaveCtxMenu,
    syncVideoSource,
    syncSegmentOpButtons,
    syncSpeakerActionButtons,
    syncTrustMainButton,
    syncSttButton,
    syncLlmCorrectButton,
    renderSegmentLangPill,
    syncExportEdgeControls,
    syncExportVideoState,
    renderExportFooter,
    renderMultiSelectBar,
  } = deps;

  const defectDecisions = Array.isArray(allSpeakersDefectDecisions)
    ? allSpeakersDefectDecisions
    : (decisions || []).filter((d) => d.label !== "correct" && d.label !== "wrong");

  let allSpkBlurRaf = 0;
  let allSpkBlurTimer = null;

  // ============================================================================
  // All-Speaker Select Focus & Blur Lifecycle
  // ============================================================================

  function clearAllSpkSelectBlur() {
    if (allSpkBlurRaf) {
      window.cancelAnimationFrame(allSpkBlurRaf);
      allSpkBlurRaf = 0;
    }
    if (allSpkBlurTimer !== null) {
      window.clearTimeout(allSpkBlurTimer);
      allSpkBlurTimer = null;
    }
  }

  function releaseAllSpkSelectFocus(sel) {
    clearAllSpkSelectBlur();
    if (sel && document.activeElement === sel) {
      sel.blur();
    }
  }

  function scheduleAllSpkSelectBlur(sel) {
    clearAllSpkSelectBlur();
    allSpkBlurTimer = window.setTimeout(() => {
      allSpkBlurTimer = null;
      if (document.activeElement === sel) {
        sel.blur();
      }
    }, 0);
    allSpkBlurRaf = window.requestAnimationFrame(() => {
      allSpkBlurRaf = 0;
      if (document.activeElement === sel) {
        sel.blur();
      }
    });
  }

  // ============================================================================
  // Filter Chips, All-Speaker Picker & Decision Grid
  // ============================================================================

  function renderFilterChips() {
    const chipsEl = container.querySelector("#rev-filter-chips");
    if (!chipsEl) return;
    const fc = state.filterCounts || {};
    if (state.seedMode) {
      chipsEl.innerHTML = `
        <button class="filter-chip ${state.filter === "all" ? "is-active" : ""}" data-filter="all" type="button">全部候选 <span class="filter-chip-count mono" data-fc="all">${fc.all ?? 0}</span></button>
        <button class="filter-chip ${state.filter === "seeds" ? "is-active" : ""}" data-filter="seeds" type="button">已选种子 <span class="filter-chip-count mono" data-fc="seeds">${fc.seeds ?? 0}</span></button>
      `;
    } else if (isSpeakerAttributionView()) {
      chipsEl.innerHTML = `
        <button class="filter-chip ${state.filter === "all" ? "is-active" : ""}" data-filter="all" type="button">全部 <span class="filter-chip-count mono" data-fc="all">${fc.all ?? 0}</span></button>
        <button class="filter-chip ${state.filter === "unreviewed" ? "is-active" : ""}" data-filter="unreviewed" type="button">未标记 <span class="filter-chip-count mono" data-fc="unreviewed">${fc.unreviewed ?? 0}</span></button>
        <button class="filter-chip ${state.filter === "correct" ? "is-active" : ""}" data-filter="correct" type="button">已确认人物 <span class="filter-chip-count mono" data-fc="correct">${fc.correct ?? 0}</span></button>
        <button class="filter-chip ${state.filter === "rejected" ? "is-active" : ""}" data-filter="rejected" type="button">重叠/剔除 <span class="filter-chip-count mono" data-fc="rejected">${fc.rejected ?? 0}</span></button>
        <button class="filter-chip ${state.filter === "partial" ? "is-active" : ""}" data-filter="partial" type="button">部分 <span class="filter-chip-count mono" data-fc="partial">${fc.partial ?? 0}</span></button>
        <button class="filter-chip ${state.filter === "borderline" ? "is-active" : ""}" data-filter="borderline" type="button">边界抽检 <span class="filter-chip-count mono" data-fc="borderline">${fc.borderline ?? 0}</span></button>
      `;
    } else {
      chipsEl.innerHTML = `
        <button class="filter-chip ${state.filter === "all" ? "is-active" : ""}" data-filter="all" type="button">全部 <span class="filter-chip-count mono" data-fc="all">${fc.all ?? 0}</span></button>
        <button class="filter-chip ${state.filter === "unreviewed" ? "is-active" : ""}" data-filter="unreviewed" type="button">未审 <span class="filter-chip-count mono" data-fc="unreviewed">${fc.unreviewed ?? 0}</span></button>
        <button class="filter-chip ${state.filter === "correct" ? "is-active" : ""}" data-filter="correct" type="button">目标 <span class="filter-chip-count mono" data-fc="correct">${fc.correct ?? 0}</span></button>
        <button class="filter-chip ${state.filter === "rejected" ? "is-active" : ""}" data-filter="rejected" type="button">非目标/剔除 <span class="filter-chip-count mono" data-fc="rejected">${fc.rejected ?? 0}</span></button>
        <button class="filter-chip ${state.filter === "partial" ? "is-active" : ""}" data-filter="partial" type="button">部分 <span class="filter-chip-count mono" data-fc="partial">${fc.partial ?? 0}</span></button>
        <button class="filter-chip ${state.filter === "borderline" ? "is-active" : ""}" data-filter="borderline" type="button">边界抽检 <span class="filter-chip-count mono" data-fc="borderline">${fc.borderline ?? 0}</span></button>
      `;
    }
  }

  function openAllSpkSelectPicker({ warnIfEmpty = true } = {}) {
    if (!getSeg()) return false;
    if (!isBatchStructureEditable()) {
      if (warnIfEmpty) {
        toast.warn(getStructEditLockHint());
      }
      return false;
    }
    const sel = container.querySelector("#rev-allspk-select");
    if (!sel) return false;
    if (sel.disabled || !concreteSpeakers().length) {
      if (warnIfEmpty) {
        toast.info("当前批次暂无可选具体人物", 1800);
      }
      return false;
    }
    clearAllSpkSelectBlur();
    sel.focus();
    try {
      sel.showPicker?.();
    } catch {
      // Some environments restrict programmatic showPicker; focus is already set
    }
    return true;
  }

  function handleAllSpkConfirmAction() {
    const seg = getSeg();
    if (!seg) return;
    if (isRegroupPending()) {
      toast.warn(regroupPendingHint);
      return;
    }
    const rev = getRev(seg);
    if (hasConcreteSpeakerAttribution(seg, rev)) {
      assignOrConfirmSpeakerInAllView(seg.speaker_label);
      return;
    }
    if (!isBatchStructureEditable()) {
      toast.warn(getStructEditLockHint());
      return;
    }
    openAllSpkSelectPicker({ warnIfEmpty: false });
    toast.info(
      concreteSpeakers().length ? "请先在下拉框中选择归属人物" : "当前批次暂无可选具体人物",
      1800
    );
  }

  function syncDecisionGridState(seg = getSeg(), { allowRender = true } = {}) {
    const rev = getRev(seg) || {};
    if (state.seedMode) {
      container.querySelectorAll("#rev-decision-grid [data-seed-action]").forEach((btn) => {
        const want = btn.dataset.seedAction === "keep";
        btn.classList.toggle("is-selected", Boolean(seg && isEffectiveSeed(seg)) === want);
      });
      return;
    }
    if (isSpeakerAttributionView()) {
      let pad = container.querySelector("#rev-allspk-pad");
      if (!pad && allowRender) {
        renderDecisionGrid();
        pad = container.querySelector("#rev-allspk-pad");
      }
      if (pad) {
        const hasAttr = hasConcreteSpeakerAttribution(seg, rev);
        const activeSpk = attributedActiveSpeakerInAllView(seg, rev);
        const curSpk = hasAttr ? String(seg.speaker_label).trim() : "";
        const isPartial = rev.label === "partial";
        pad.classList.toggle("is-active", Boolean(activeSpk));
        pad.classList.toggle("is-unattributed", !hasAttr);

        const confirmBtn = pad.querySelector("[data-allspk-confirm]");
        const statusEl = pad.querySelector(".allspk-status-text");
        if (statusEl) {
          statusEl.textContent = activeSpk ? "✓ 已归属" : hasAttr ? "确认归属" : "未归属";
        }
        if (confirmBtn) {
          confirmBtn.title = activeSpk
            ? isPartial
              ? `当前已归属「${activeSpk}」并含部分混入（如需去掉混入请点「清除混入」）`
              : `已确认为「${activeSpk}」（再次按 1 或点击可取消确认）`
            : hasAttr
            ? `确认归属为「${curSpk}」（快捷键 1）`
            : "当前未归属具体人物，请按 1/2 或在下方下拉框选择人物";
        }

        const sel = pad.querySelector("#rev-allspk-select");
        const pickBtn = pad.querySelector("[data-allspk-pick]");
        const structEditable = isBatchStructureEditable();
        const structHint = getStructEditLockHint();
        const locked = isInteractionLocked();
        if (pickBtn) {
          pickBtn.disabled = locked || !structEditable;
          pickBtn.title = !structEditable && state.detail ? structHint : "按 2 或点击展开人物下拉框";
        }
        if (sel) {
          const speakers = concreteSpeakers();
          const hasConcreteList = speakers.length > 0;
          Array.from(sel.options).forEach((opt) => {
            if (opt.dataset.fallbackSpk === "1" && (!hasAttr || opt.value !== curSpk)) {
              opt.remove();
            }
          });
          const placeholder = Array.from(sel.options).find((o) => o.value === "");
          if (!hasAttr) {
            const placeholderText = hasConcreteList ? "未归属 · 请选择人物" : "未归属 · 暂无可选人物";
            if (!placeholder) {
              const opt = document.createElement("option");
              opt.value = "";
              opt.disabled = true;
              opt.textContent = placeholderText;
              sel.insertBefore(opt, sel.firstChild);
            } else if (placeholder.textContent !== placeholderText) {
              placeholder.textContent = placeholderText;
            }
            sel.disabled = !hasConcreteList || locked || !structEditable;
            sel.value = "";
          } else {
            if (placeholder) placeholder.remove();
            if (!Array.from(sel.options).some((o) => o.value === curSpk)) {
              const opt = document.createElement("option");
              opt.value = curSpk;
              opt.dataset.fallbackSpk = "1";
              opt.textContent = curSpk;
              sel.appendChild(opt);
            }
            sel.disabled = locked || !structEditable;
            if (sel.value !== curSpk) {
              sel.value = curSpk;
            }
          }
          sel.title = !structEditable && state.detail ? structHint : "";
        }
      }
    }
    container.querySelectorAll("#rev-decision-grid [data-label]").forEach((btn) => {
      btn.classList.toggle("is-active", Boolean(rev.label) && btn.dataset.label === rev.label);
    });
  }

  function renderDecisionGrid() {
    const grid = container.querySelector("#rev-decision-grid");
    if (!grid) return;
    const allSpkMode = !state.seedMode && isSpeakerAttributionView();
    grid.classList.toggle("is-seed-grid", state.seedMode);
    grid.classList.toggle("is-all-speakers-grid", allSpkMode);
    if (state.seedMode) {
      const seg = getSeg();
      const segIsSeed = Boolean(seg && isEffectiveSeed(seg));
      grid.innerHTML = `
        <button class="decision-pad ${segIsSeed ? "is-selected" : ""}" data-seed-action="keep" type="button">
          <div class="decision-pad-top">
            <span class="kbd">1</span>
            <span class="decision-pad-dot" aria-hidden="true"></span>
          </div>
          <div class="decision-pad-label">设为种子</div>
        </button>
        <button class="decision-pad ${seg && !segIsSeed ? "is-selected" : ""}" data-seed-action="remove" type="button">
          <div class="decision-pad-top">
            <span class="kbd">2</span>
            <span class="decision-pad-dot" aria-hidden="true"></span>
          </div>
          <div class="decision-pad-label">移出种子</div>
        </button>
      `;
    } else if (allSpkMode) {
      const seg = getSeg();
      const rev = getRev(seg) || {};
      const hasAttr = hasConcreteSpeakerAttribution(seg, rev);
      const activeSpk = attributedActiveSpeakerInAllView(seg, rev);
      const curSpk = hasAttr ? String(seg.speaker_label).trim() : "";
      const speakers = concreteSpeakers();
      const placeholderOption = !hasAttr
        ? `<option value="" disabled selected>${speakers.length ? "未归属 · 请选择人物" : "未归属 · 暂无可选人物"}</option>`
        : "";
      const speakerOptions = speakers
        .map((s) => {
          const cnt = s.reviewable_count ?? s.accepted_count ?? 0;
          const isSel = hasAttr && s.speaker_label === curSpk;
          return `<option value="${escapeHtml(s.speaker_label)}"${isSel ? " selected" : ""}>${escapeHtml(s.speaker_label)} (${cnt}句)</option>`;
        })
        .join("");
      const fallbackOption =
        hasAttr && !speakers.some((s) => s.speaker_label === curSpk)
          ? `<option value="${escapeHtml(curSpk)}" data-fallback-spk="1" selected>${escapeHtml(curSpk)}</option>`
          : "";
      const statusText = activeSpk ? "✓ 已归属" : hasAttr ? "确认归属" : "未归属";
      const speakerPadHtml = `
        <div class="decision-pad allspk-speaker-pad${activeSpk ? " is-active" : ""}${!hasAttr ? " is-unattributed" : ""}" id="rev-allspk-pad">
          <div class="allspk-pad-top">
            <button class="allspk-confirm-trigger" data-allspk-confirm="1" type="button">
              <span class="kbd">1</span>
              <span class="allspk-status-text">${statusText}</span>
            </button>
            <button class="allspk-pick-trigger" data-allspk-pick="1" type="button" title="按 2 或点击展开人物下拉框">
              <span class="kbd">2</span>
              <span>选人物</span>
            </button>
          </div>
          <select class="select allspk-speaker-select" id="rev-allspk-select" aria-label="选择归属人物"${!speakers.length && !hasAttr ? " disabled" : ""}>
            ${placeholderOption}${speakerOptions}${fallbackOption}
          </select>
        </div>
      `;
      const defectHtml = defectDecisions
        .map(
          (d) => `
          <button class="decision-pad ${Boolean(rev.label) && rev.label === d.label ? "is-active" : ""}" data-label="${d.label}" type="button">
            <div class="decision-pad-top">
              <span class="kbd">${d.key}</span>
              <span class="decision-pad-dot" aria-hidden="true"></span>
            </div>
            <div class="decision-pad-label">${d.text}</div>
          </button>`
        )
        .join("");
      grid.innerHTML = speakerPadHtml + defectHtml;
      syncDecisionGridState(seg, { allowRender: false });
    } else {
      const seg = getSeg();
      const rev = getRev(seg) || {};
      grid.innerHTML = decisions
        .map(
          (d) => `
          <button class="decision-pad ${Boolean(rev.label) && rev.label === d.label ? "is-active" : ""}" data-label="${d.label}" type="button">
            <div class="decision-pad-top">
              <span class="kbd">${d.key}</span>
              <span class="decision-pad-dot" aria-hidden="true"></span>
            </div>
            <div class="decision-pad-label">${d.text}</div>
          </button>`
        )
        .join("");
    }
  }

  // ============================================================================
  // Speaker Capsule Strip & Scroll Fade
  // ============================================================================

  function renderSpeakerStrip() {
    syncTrustMainButton();
    const strip = container.querySelector("#rev-speaker-strip");
    const caps = container.querySelector("#rev-speaker-capsules");
    const acts = container.querySelector("#rev-speaker-actions");
    const renameBtn = container.querySelector("#spk-rename-btn");
    const mergeBtn = container.querySelector("#spk-merge-btn");
    const seedsBtn = container.querySelector("#spk-seeds-btn");
    const speakers = (state.detail?.speakers || []).filter((s) => s.speaker_label);
    const segs = state.detail?.segments || [];

    if (!speakers.length && !segs.length) {
      strip.classList.add("is-hidden");
      return;
    }

    strip.classList.remove("is-hidden");
    const totalClips = segs.length;

    if (!speakers.length) {
      const singleName = (state.detail?.default_speaker_name || "").trim() || "target";
      const totalDur = segs.reduce((sum, s) => sum + getEffectiveSegmentDuration(s), 0);
      caps.innerHTML = `
        <button class="speaker-capsule is-active" data-spk="" type="button" title="${escapeHtml(singleName)} · ${totalClips} 句 · ${formatDuration(totalDur)}">
          <span>${escapeHtml(singleName)}</span>
          <span class="speaker-capsule-meta mono">${totalClips}句 · ${formatDuration(totalDur)}</span>
        </button>
      `;
      acts.classList.remove("is-hidden");
      renameBtn.classList.add("is-hidden");
      mergeBtn.classList.add("is-hidden");
      seedsBtn.classList.remove("is-hidden");
      syncSpeakerActionButtons();
    } else {
      const allPill = `
        <button class="speaker-capsule ${state.speakerFilterMode === "all" ? "is-active" : ""}" data-spk="" data-spk-mode="all" type="button">
          <span>全部人物</span>
          <span class="speaker-capsule-meta mono">(${totalClips})</span>
        </button>
      `;

      const spkPills = speakers
        .map((s) => {
          const label = s.speaker_label;
          const active = state.speakerFilterMode === "speaker" && state.selectedSpeakerName === label;
          const isMinor = label === "_minor_speakers" || s.kind === "minor";
          const cnt = s.reviewable_count ?? s.accepted_count ?? 0;
          const dur = s.reviewable_duration ?? s.total_duration ?? 0;
          return `
            <button class="speaker-capsule ${active ? "is-active" : ""} ${isMinor ? "is-minor" : ""}" data-spk="${escapeHtml(label)}" data-spk-mode="speaker" type="button" title="${escapeHtml(label)} · ${cnt} 句 · ${formatDuration(dur)}">
              <span>${escapeHtml(label)}</span>
              <span class="speaker-capsule-meta mono">${cnt}句 · ${formatDuration(dur)}</span>
            </button>
          `;
        })
        .join("");

      const remSegs = remainingSegments(segs);
      const remainingPill = remSegs.length
        ? (() => {
            const remCnt = remSegs.length;
            const remDur = remSegs.reduce((sum, s) => sum + getEffectiveSegmentDuration(s), 0);
            const active = state.speakerFilterMode === "unassigned";
            return `
              <button class="speaker-capsule ${active ? "is-active" : ""} is-minor" data-spk="" data-spk-mode="unassigned" type="button" title="剩余未归属 · ${remCnt} 句 · ${formatDuration(remDur)}">
                <span>剩余未归属</span>
                <span class="speaker-capsule-meta mono">${remCnt}句 · ${formatDuration(remDur)}</span>
              </button>
            `;
          })()
        : "";

      caps.innerHTML = allPill + spkPills + remainingPill;
      const hasValidSpeaker = speakers.some((s) => s.speaker_label !== "_minor_speakers" && s.kind !== "minor");
      const hasActive = state.speakerFilterMode !== "all";

      acts.classList.toggle("is-hidden", !hasActive && !hasValidSpeaker);
      renameBtn.classList.toggle("is-hidden", !hasActive);
      mergeBtn.classList.toggle("is-hidden", !hasActive);
      seedsBtn.classList.remove("is-hidden");
      syncSpeakerActionButtons();
    }

    seedsBtn.textContent = state.seedMode ? "退出选种" : "导出参考种子";
    seedsBtn.classList.toggle("btn-accent-soft", state.seedMode);
    seedsBtn.classList.toggle("btn-ghost", !state.seedMode);

    syncSpeakerStripFade();
    window.requestAnimationFrame(syncSpeakerStripFade);
  }

  function syncSpeakerStripFade() {
    const caps = container.querySelector("#rev-speaker-capsules");
    if (!caps) return;
    const canScrollLeft = caps.scrollLeft > 2;
    const canScrollRight = caps.scrollLeft + caps.clientWidth < caps.scrollWidth - 2;
    caps.classList.toggle("has-fade-left", canScrollLeft);
    caps.classList.toggle("has-fade-right", canScrollRight);
  }

  // ============================================================================
  // Segment Selection & Mastering Deck Rendering
  // ============================================================================

  function getSegmentCoreDuration(seg) {
    if (!seg) return 0;
    if (
      seg.context?.available &&
      Number.isFinite(Number(seg.context.core_start)) &&
      Number.isFinite(Number(seg.context.core_end))
    ) {
      const d = Number(seg.context.core_end) - Number(seg.context.core_start);
      if (d > 0) return d;
    }
    return Number(seg.duration || 0);
  }

  function getEffectiveSegmentDuration(seg) {
    const coreDur = getSegmentCoreDuration(seg);
    if (coreDur <= 0) return 0;
    const adj = getRev(seg)?.boundary_adjust;
    if (!adj || typeof adj !== "object") return coreDur;
    const lDel = Number(adj.left_delta || 0);
    const rDel = Number(adj.right_delta || 0);
    if (Math.abs(lDel) <= 1e-4 && Math.abs(rDel) <= 1e-4) return coreDur;
    return Math.max(0.05, coreDur - lDel + rDel);
  }

  function resolvePadForSegment(seg, leftDelta, rightDelta) {
    const ctxInfo = seg?.context;
    if (!ctxInfo || !ctxInfo.available || !ctxInfo.stem_path) return 0;
    const maxPad = Number.isFinite(Number(ctxInfo.max_pad)) ? Math.max(0, Number(ctxInfo.max_pad)) : 30.0;
    const defaultPad = Number.isFinite(Number(ctxInfo.default_pad)) ? Math.max(0, Number(ctxInfo.default_pad)) : 0.8;
    const preferred = Math.min(maxPad, state.contextPadCustomized ? state.contextPad : defaultPad);

    const outwardNeed = Math.max(
      leftDelta < 0 ? Math.abs(leftDelta) : 0,
      rightDelta > 0 ? Math.abs(rightDelta) : 0
    );
    if (outwardNeed <= preferred + 1e-4) {
      return Number(preferred.toFixed(2));
    }

    let expanded;
    if (outwardNeed <= 0.8) expanded = 0.8;
    else if (outwardNeed <= 1.5) expanded = 1.5;
    else if (outwardNeed <= 3.0) expanded = 3.0;
    else expanded = Math.ceil(outwardNeed);
    return Number(Math.min(maxPad, Math.max(outwardNeed, expanded)).toFixed(2));
  }

  function updateBoundaryReadout(leftDelta, rightDelta, seg = getSeg()) {
    const lDel = Number(leftDelta) || 0;
    const rDel = Number(rightDelta) || 0;
    const hasBounds = Math.abs(lDel) > 1e-4 || Math.abs(rDel) > 1e-4;

    const labelEl = container.querySelector("#wave-boundary-label");
    if (labelEl) {
      labelEl.textContent = formatBoundaryStatus(lDel, rDel);
      labelEl.classList.toggle("is-modified", hasBounds);
    }

    const resetBtn = container.querySelector("#tp-reset-bounds");
    if (resetBtn) {
      resetBtn.disabled = !hasBounds || isInteractionLocked();
      resetBtn.classList.toggle("is-modified", hasBounds);
    }

    const segPath = seg ? seg.path || seg.file || seg.audio_file || "" : "";
    const deckMatchesSeg = Boolean(segPath && deck.path === segPath && deck.duration > 0);
    const coreDur = deckMatchesSeg ? deck.duration : getSegmentCoreDuration(seg);
    const activeDur = Math.max(0, coreDur - lDel + rDel);
    const durPill = container.querySelector("#deck-dur");
    if (durPill) {
      durPill.textContent =
        hasBounds && coreDur > 0
          ? `${activeDur.toFixed(2)}s (原 ${coreDur.toFixed(2)}s)`
          : `${coreDur.toFixed(2)}s`;
      durPill.classList.toggle("pill-amber", hasBounds);
    }
  }

  function renderContextControls(seg) {
    const barEl = container.querySelector("#wave-context-bar");
    const unavailEl = container.querySelector("#wave-context-unavail");
    const hasCtx = Boolean(seg?.context?.available && seg.context.stem_path);

    barEl.classList.toggle("is-hidden", !hasCtx);
    if (unavailEl) unavailEl.classList.add("is-hidden");
    if (!hasCtx) return;

    const maxPad = Number.isFinite(Number(seg.context.max_pad)) ? Math.max(0, Number(seg.context.max_pad)) : 30.0;
    const curPad = Math.max(0, Math.min(maxPad, Number(state.activeContextPad) || 0));

    const inputEl = container.querySelector("#wave-pad-input");
    if (inputEl) {
      inputEl.max = String(maxPad);
      if (document.activeElement !== inputEl) {
        inputEl.value = formatPadValue(curPad);
      }
    }

    const decBtn = container.querySelector("#wave-pad-dec");
    const incBtn = container.querySelector("#wave-pad-inc");
    if (decBtn) decBtn.disabled = curPad <= 1e-4;
    if (incBtn) incBtn.disabled = curPad >= maxPad - 1e-4;

    container.querySelectorAll("#wave-context-presets [data-pad]").forEach((btn) => {
      const pVal = Number(btn.dataset.pad);
      const disabled = pVal > maxPad + 1e-4;
      btn.disabled = disabled;
      btn.classList.toggle("is-active", !disabled && Math.abs(curPad - pVal) < 1e-4);
    });
  }

  function loadSegmentIntoDeck(seg, { autoPlay = false } = {}) {
    if (!seg) {
      deck.setNeighbors([]);
      deck.load({ path: "" });
      return;
    }
    const rev = getRev(seg) || {};
    const adj = rev.boundary_adjust && typeof rev.boundary_adjust === "object" ? rev.boundary_adjust : {};
    const lDel = Number(adj.left_delta || 0);
    const rDel = Number(adj.right_delta || 0);
    const intervals = getIntervals(rev);

    deck.load({
      path: seg.path || seg.file || seg.audio_file,
      durationHint: seg.duration || 0,
      context: seg.context || null,
      contextPad: state.activeContextPad,
      leftDelta: lDel,
      rightDelta: rDel,
      intervals,
      autoPlay: Boolean(autoPlay && store.activeView === "review"),
    });
    deck.setNeighbors(computeDeckNeighbors(seg));
  }

  function setContextPad(rawPad, { forceReload = false } = {}) {
    if (isInteractionLocked()) return;
    const seg = getSeg();
    if (!seg || !seg.context?.available || !seg.context.stem_path) return;
    const ctxInfo = seg.context;
    const maxPad = Number.isFinite(Number(ctxInfo.max_pad)) ? Math.max(0, Number(ctxInfo.max_pad)) : 30.0;
    const parsed = Number(rawPad);
    const inputEl = container.querySelector("#wave-pad-input");
    if (!Number.isFinite(parsed) || String(rawPad).trim() === "") {
      if (inputEl) inputEl.value = formatPadValue(state.activeContextPad);
      renderContextControls(seg);
      return;
    }

    const targetPad = Number(Math.max(0, Math.min(maxPad, parsed)).toFixed(2));
    const unchanged = !forceReload && Math.abs(targetPad - state.activeContextPad) < 1e-4;
    if (unchanged) {
      if (inputEl) inputEl.value = formatPadValue(targetPad);
      state.contextPad = targetPad;
      state.contextPadCustomized = true;
      state.activeContextPad = targetPad;
      renderContextControls(seg);
      return;
    }

    const ordStr = String(seg.ordinal);
    const rev = state.reviews[ordStr];
    const adj = rev?.boundary_adjust && typeof rev.boundary_adjust === "object" ? rev.boundary_adjust : null;
    let lDel = Number(adj?.left_delta || 0);
    let rDel = Number(adj?.right_delta || 0);

    const coreStart = Math.max(0, Number(ctxInfo.core_start) || 0);
    const coreEnd = Math.max(coreStart, Number(ctxInfo.core_end) || coreStart + Number(seg.duration || 0));
    const stemDur = Math.max(coreEnd, Number(ctxInfo.stem_duration) || coreEnd);
    const baseDur =
      coreEnd > coreStart ? coreEnd - coreStart : Number(deck.duration) || Number(seg.duration) || 0;
    const newEffPadLeft = Math.min(targetPad, coreStart);
    const newEffPadRight = Math.min(targetPad, Math.max(0, stemDur - coreEnd));

    const clampedL = lDel < -newEffPadLeft - 1e-4 ? -newEffPadLeft : lDel;
    const clampedR = rDel > newEffPadRight + 1e-4 ? newEffPadRight : rDel;
    const wasClamped = Math.abs(clampedL - lDel) > 1e-4 || Math.abs(clampedR - rDel) > 1e-4;
    const nextL = Math.abs(clampedL) <= 1e-4 ? 0 : Number(clampedL.toFixed(4));
    const nextR = Math.abs(clampedR) <= 1e-4 ? 0 : Number(clampedR.toFixed(4));

    if (wasClamped && rev && isRegroupPending()) {
      if (inputEl) inputEl.value = formatPadValue(state.activeContextPad);
      renderContextControls(seg);
      toast.warn(`${regroupPendingHint}，无法缩小窗口收敛已有扩展边界`);
      return;
    }

    const clampedEffEnd = baseDur + nextR;
    const clampedEffDur = clampedEffEnd - nextL;
    if (wasClamped && rev && !(nextL < clampedEffEnd && clampedEffDur >= 0.20 - 1e-6)) {
      if (inputEl) inputEl.value = formatPadValue(state.activeContextPad);
      renderContextControls(seg);
      toast.warn("缩小窗口后边界收敛将使有效时长不足 0.20 秒或发生倒置，请先调整边界或放宽窗口");
      return;
    }

    if (wasClamped && rev && rev.label === "partial") {
      if (!hasValidKeepSegment(baseDur, getIntervals(rev), nextL, clampedEffEnd)) {
        if (inputEl) inputEl.value = formatPadValue(state.activeContextPad);
        renderContextControls(seg);
        toast.warn("缩小窗口后边界收敛将使部分混入有效保留段不足 0.35 秒，请先清除混入或放宽窗口");
        return;
      }
    }

    if (inputEl) inputEl.value = formatPadValue(targetPad);
    state.contextPad = targetPad;
    state.contextPadCustomized = true;
    state.activeContextPad = targetPad;

    if (wasClamped && rev) {
      pushUndo([ordStr]);
      const prevSig = sttEditSignature(rev);
      lDel = nextL;
      rDel = nextR;
      if (lDel === 0 && rDel === 0) {
        cancelAutoEditStt(seg);
        delete rev.boundary_adjust;
      } else {
        rev.boundary_adjust = { left_delta: lDel, right_delta: rDel };
      }
      const nextSig = sttEditSignature(rev);
      if (prevSig !== nextSig) {
        invalidateEditTextForSigChange(rev, seg);
      }
      if (!hasDraftPayload(rev)) {
        delete state.reviews[ordStr];
      }
      if (lDel === 0 && rDel === 0 && state.reviews[ordStr]?.label !== "partial") {
        clearPendingEditSttState(seg);
      }
      markReviewDirty(seg.ordinal);
      rebuildFiltered(true);
      scheduleSaveReviews(150);
      if (lDel !== 0 || rDel !== 0 || state.reviews[ordStr]?.label === "partial") {
        scheduleAutoEditStt(seg);
      } else if (prevSig && !nextSig) {
        scheduleAutoRawSttIfEmpty(seg);
      }
      toast.info(
        `窗口已调至 ${targetPad > 0 ? `±${formatPadValue(targetPad)}s` : "仅片段"}，超出范围的边界已收敛（Ctrl+Z 可撤销）`
      );
      if (prevSig !== nextSig && state.reviews[ordStr]?.label === "partial") {
        warnIfPartialTextCountMismatch(
          state.reviews[ordStr],
          baseDur,
          getIntervals(state.reviews[ordStr]),
          lDel,
          baseDur + rDel
        );
      }
    }

    renderDeck();
    loadSegmentIntoDeck(seg, { autoPlay: false });
    if (wasClamped && !seg.video_is_clip && state.videoPreviewEnabled) {
      syncVideoSource(seg);
    }
  }

  function clearCurrentSelection() {
    if (state.inlineEditOrd !== null) {
      commitInlineEdit({ rerender: false });
    }
    closeWaveCtxMenu();
    if (state.saveTimer || isReviewDirty()) saveReviewsNow(true, { commitInline: true });
    state.currentSegIndex = -1;
    state.hoveredNeighborSegIdx = -1;
    state.transcriptDirtyOrd = null;
    deck.setNeighbors([]);
    deck.load({ path: "" });
    syncVideoSource(null);
    renderDeck();
    renderSpanBar();
    if (!state.saveTimer && getPendingReviewSaves() === 0) {
      if (isReviewDirty()) {
        setSaveIndicator("error", "存在未保存标注");
      } else {
        setSaveIndicator("", "就绪");
      }
    }
  }

  function syncSelectionToFiltered({ autoPlay = false } = {}) {
    if (!state.filteredIndices.length) {
      if (state.currentSegIndex !== -1 || deck.path || deck.contextActive) {
        clearCurrentSelection();
      } else {
        renderDeck();
        renderSpanBar();
      }
      return;
    }
    if (!state.filteredIndices.includes(state.currentSegIndex)) {
      selectSegment(state.filteredIndices[0], autoPlay);
    } else {
      renderDeck();
      renderSpanBar();
    }
  }

  function syncActiveSegmentView(
    segIdx,
    { autoPlay = false, overridePad = null, keepFocusedTranscript = false, resetTranscriptDirty = true } = {}
  ) {
    const segs = state.detail?.segments || [];
    if (segIdx < 0 || segIdx >= segs.length) {
      state.currentSegIndex = -1;
      state.hoveredNeighborSegIdx = -1;
      if (resetTranscriptDirty) state.transcriptDirtyOrd = null;
      deck.setNeighbors([]);
      deck.load({ path: "" });
      syncVideoSource(null);
      renderVirtualRows();
      renderDeck();
      renderSpanBar();
      return;
    }

    state.currentSegIndex = segIdx;
    state.hoveredNeighborSegIdx = -1;
    if (resetTranscriptDirty) state.transcriptDirtyOrd = null;
    if (state.selectedSegIndices.size === 0) {
      state.lastAnchorSegIdx = segIdx;
    }
    const seg = segs[segIdx];
    const rev = getRev(seg) || {};
    const adj = rev.boundary_adjust && typeof rev.boundary_adjust === "object" ? rev.boundary_adjust : {};
    const lDel = Number(adj.left_delta || 0);
    const rDel = Number(adj.right_delta || 0);

    if (overridePad !== null && Number.isFinite(Number(overridePad))) {
      const ctxInfo = seg?.context;
      if (ctxInfo && ctxInfo.available && ctxInfo.stem_path) {
        const maxPad = Number.isFinite(Number(ctxInfo.max_pad)) ? Math.max(0, Number(ctxInfo.max_pad)) : 30.0;
        state.activeContextPad = Number(Math.max(0, Math.min(maxPad, Number(overridePad))).toFixed(2));
      } else {
        state.activeContextPad = 0;
      }
    } else {
      state.activeContextPad = resolvePadForSegment(seg, lDel, rDel);
    }

    scrollSegIntoView(segIdx);
    renderVirtualRows();
    if (!keepFocusedTranscript) {
      renderDeck();
    } else {
      syncSegmentOpButtons();
    }
    loadSegmentIntoDeck(seg, { autoPlay });
    syncVideoSource(seg);
    renderSpanBar();
    if (seg.stt_pending) {
      setSaveIndicator("stt", "STT 识别中…");
    } else if (!state.saveTimer && getPendingReviewSaves() === 0) {
      if (isReviewDirty()) {
        setSaveIndicator("error", "存在未保存标注");
      } else {
        setSaveIndicator("", "就绪");
      }
    }
  }

  function selectSegment(segIdx, autoPlay = true, { overridePad = null, force = false } = {}) {
    if (!force && isInteractionLocked()) return;
    const segs = state.detail?.segments || [];
    if (segIdx < 0 || segIdx >= segs.length) return;
    if (state.inlineEditOrd !== null && Number(segs[segIdx]?.ordinal) !== state.inlineEditOrd) {
      commitInlineEdit({ rerender: false });
    }
    closeWaveCtxMenu();
    // Flush any pending transcript/review save before switching
    if (state.saveTimer || isReviewDirty()) saveReviewsNow(true);
    syncActiveSegmentView(segIdx, { autoPlay, overridePad });
  }

  function renderDeck() {
    const seg = getSeg();
    const emptyEl = container.querySelector("#rev-deck-empty");
    const mainEl = container.querySelector("#rev-deck-main");
    if (!seg) {
      emptyEl.classList.remove("is-hidden");
      mainEl.classList.add("is-hidden");
      const emptyTitle = container.querySelector("#rev-deck-empty-title");
      const emptySub = container.querySelector("#rev-deck-empty-sub");
      const emptyBtn = container.querySelector("#rev-empty-import-btn");
      if (state.currentBatch) {
        if (emptyTitle) emptyTitle.textContent = "当前筛选条件下无可试听片段";
        if (emptySub) emptySub.textContent = "可切换上方人物胶囊或筛选标签查看其他片段。";
        if (emptyBtn) emptyBtn.classList.add("is-hidden");
      } else {
        if (emptyTitle) emptyTitle.textContent = "暂无可试听片段";
        if (emptySub) emptySub.textContent = "请先在左上角选择批次，或直接拖入本地音频文件夹导入。";
        if (emptyBtn) emptyBtn.classList.remove("is-hidden");
      }
      renderSegmentLangPill(null, null);
      syncVideoSource(null);
      syncSegmentOpButtons();
      syncSttButton();
      return;
    }
    emptyEl.classList.add("is-hidden");
    mainEl.classList.remove("is-hidden");

    const rev = getRev(seg) || {};
    const blind = Boolean(store.settings.blind_mode);

    container.querySelector("#deck-ord").textContent = `#${String(seg.ordinal).padStart(3, "0")}`;
    container.querySelector("#deck-filename").textContent = seg.filename || basename(seg.path);

    const spkPill = container.querySelector("#deck-spk-pill");
    if (seg.speaker_label && !(isSpeakerAttributionView() && rev.label === "wrong")) {
      spkPill.textContent = seg.speaker_label;
      spkPill.classList.remove("is-hidden");
    } else {
      spkPill.classList.add("is-hidden");
    }

    // Inline acoustic telemetry (hidden in blind mode)
    const tele = container.querySelector("#deck-telemetry");
    if (blind) {
      tele.classList.add("is-hidden");
    } else {
      const diag = seg.row?.diagnostics || {};
      const qc = diag.acoustic_qc || {};
      const grade = qc.quality_grade || "—";
      const snr = qc.snr_db != null ? `${Number(qc.snr_db).toFixed(1)} dB` : "—";
      const score = seg.score != null ? Number(seg.score).toFixed(3) : "—";
      const viewTag =
        seg.view === "A"
          ? "主输出"
          : seg.view === "B"
          ? "边界抽检"
          : seg.view === "remaining"
          ? "其余单句"
          : "过滤项";
      tele.innerHTML = `
        <span class="pill ${grade === "Gold" ? "pill-amber" : grade === "Silver" ? "pill-info" : ""}">${escapeHtml(grade)}</span>
        <span>SNR ${escapeHtml(snr)}</span>
        <span class="telemetry-sep">·</span>
        <span>声纹分 ${escapeHtml(score)}</span>
        <span class="telemetry-sep">·</span>
        <span>${escapeHtml(viewTag)}</span>
      `;
      tele.classList.remove("is-hidden");
    }

    // Context controls & boundary readout
    renderContextControls(seg);
    const adj = rev.boundary_adjust && typeof rev.boundary_adjust === "object" ? rev.boundary_adjust : {};
    const lDel = Number(adj.left_delta || 0);
    const rDel = Number(adj.right_delta || 0);
    updateBoundaryReadout(lDel, rDel, seg);

    const intervals = getIntervals(rev);
    const hasPartial = rev.label === "partial" && intervals.length > 0;
    container.querySelector("#tp-keep-play").disabled = !hasPartial;
    container.querySelector("#tp-clear-partial").disabled = !hasPartial;

    const tagsEl = container.querySelector("#wave-interval-tags");
    if (hasPartial) {
      tagsEl.innerHTML =
        `<span class="muted">混入区间:</span>` +
        intervals
          .map(
            ([a, b], idx) =>
              `<span class="interval-tag mono">${Number(a).toFixed(2)}–${Number(b).toFixed(2)}s <button type="button" data-del-interval="${idx}" title="删除此区间">×</button></span>`
          )
          .join("");
    } else {
      tagsEl.innerHTML = `<span class="muted">未标记污染区间</span>`;
    }

    // Segment language pill (supports all 100 Whisper languages)
    renderSegmentLangPill(seg, rev);

    // Decision / Seed pad highlights
    syncDecisionGridState(seg);
    const segPath = seg.path || seg.file || seg.audio_file || "";
    if (segPath && deck.path === segPath) {
      deck.setNeighbors(computeDeckNeighbors(seg));
    }
    syncSegmentOpButtons();
    syncSttButton();
  }

  function renderAll() {
    container.querySelector("#rev-blind-chk").checked = Boolean(store.settings.blind_mode);
    container.querySelector("#rev-autonext-chk").checked = Boolean(store.settings.auto_next_on_rate);
    syncExportEdgeControls();
    syncExportVideoState();
    renderSpeakerStrip();
    syncTrustMainButton();
    syncLlmCorrectButton();
    renderFilterChips();
    renderDecisionGrid();
    renderExportFooter();
    renderMultiSelectBar();
    renderVirtualRows();
    renderDeck();
  }

  return {
    formatPadValue,
    formatBoundaryStatus,
    clearAllSpkSelectBlur,
    releaseAllSpkSelectFocus,
    scheduleAllSpkSelectBlur,
    renderFilterChips,
    openAllSpkSelectPicker,
    handleAllSpkConfirmAction,
    syncDecisionGridState,
    renderDecisionGrid,
    renderSpeakerStrip,
    syncSpeakerStripFade,
    getSegmentCoreDuration,
    getEffectiveSegmentDuration,
    resolvePadForSegment,
    updateBoundaryReadout,
    renderContextControls,
    loadSegmentIntoDeck,
    setContextPad,
    clearCurrentSelection,
    syncSelectionToFiltered,
    syncActiveSegmentView,
    selectSegment,
    renderDeck,
    renderAll,
  };
}
