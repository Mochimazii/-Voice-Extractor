/**
 * Voice Extractor Studio — Review Virtualized Segment List & Inline Transcript Edit Controller
 * Extracted from launcher/web/review.js (L93, L5005-L5567; inline-edit viewport events L9378-L9419).
 *
 * 每个审核视图创建一个控制器，内部自管 `inlineEditClosing` 重入保护状态。
 * `deps` 沿用 `initReviewView` 的同名绑定，方便接线零转换：
 *
 * 视图、状态与工具
 *   container: HTMLElement
 *     审听视图根容器，查询 #rev-progress-pill、[data-fc="<key>"]、
 *     #rev-vlist-viewport、#rev-vlist-spacer、#rev-vlist-spacer input.seg-inline-edit
 *   state: Object（共享的可写审核状态，始终传入原对象）
 *     - reads:  detail (segments), search, reviews, filter, sort, seedMode,
 *               filteredIndices, currentSegIndex, selectedSegIndices,
 *               hoveredNeighborSegIdx, inlineEditOrd, inlineEditInitialVal,
 *               inlineEditDraftVal, inlineEditIsPartial, transcriptDraftSeq,
 *               manualEditSeqBySeg
 *     - writes: filteredIndices, filterCounts, inlineEditOrd, inlineEditRawVal,
 *               inlineEditInitialVal, inlineEditDraftVal, inlineEditIsPartial,
 *               inlineEditHadOverride, transcriptDraftSeq, transcriptDraftOrd,
 *               manualEditSeqBySeg (.set), reviews (创建/更新条目)
 *   store: { settings: { blind_mode: boolean } }
 *   deck: { path: string, setNeighbors(neighbors: Array<Object>): void }
 *   toast: { warn(message: string): void }
 *   escapeHtml(value: unknown) -> string
 *
 * 常量（带默认值者可省略，推荐由 review.js 透传保持单一事实来源）
 *   ROW_HEIGHT?: number = 56
 *   OVERSCAN?: number = 6
 *   PARTIAL_TRANSCRIPT_PLACEHOLDER?: string = "多段以 ;; 分隔，留空自动截取"
 *   DEFAULT_TRANSCRIPT_PLACEHOLDER?: string = "输入或校对台词"
 *   DECISION_MAP: Record<string, { key: string, label: string, text: string, short: string }>
 *   REJECT_LABELS: Set<string>
 *   ALL_SPEAKERS_DEFECT_LABELS: Set<string>
 *   REGROUP_PENDING_HINT: string
 *
 * 片段、说话人与时长辅助
 *   _seg(idx?: number) -> Object | null
 *   _rev(seg: Object | null) -> Object | null
 *   _isEffectiveSeed(seg: Object | null) -> boolean
 *   _isSpeakerAttributionView() -> boolean
 *   _confirmedSpeakerInAllView(seg: Object | null, rev?: Object | null) -> string
 *   _attributedActiveSpeakerInAllView(seg: Object | null, rev?: Object | null) -> string
 *   _isMinorSpeakerLabel(label: unknown, kind?: string) -> boolean
 *   _segMatchesActiveSpeaker(seg: Object) -> boolean
 *   _displayText(seg: Object) -> string
 *   _getSegmentCoreDuration(seg: Object | null) -> number
 *   _getEffectiveSegmentDuration(seg: Object | null) -> number
 *
 * 交互锁、联动与持久化
 *   _isInteractionLocked() -> boolean
 *   _isRegroupPending() -> boolean
 *   selectSegment(segIdx: number, autoPlay?: boolean) -> void
 *   _segSttKey(seg: Object | null, batchId?: string) -> string
 *   _pushUndo(ordinals: Array<string | number>, opts?: Object) -> void
 *   _cancelAutoEditStt(segOrKey: Object | string) -> void
 *   _clearPendingEditSttState(seg: Object | null) -> void
 *   _markReviewDirty(ords?: number | string | Array<number | string> | Set<number | string> | null) -> number
 *   _markManualTextDirty(ord: number | string, dirtySeq?: number) -> void
 *   _updateSeedStats() -> void
 *   _syncSttButton() -> void
 *   _syncTrustMainButton() -> void
 *   _syncDecisionGridState(seg?: Object | null, opts?: Object) -> void
 *   _computeDeckNeighbors(seg: Object | null) -> Array<Object>
 *   scheduleSaveReviews(delayMs?: number) -> void
 */

const DEFAULT_ROW_HEIGHT = 56;
const DEFAULT_OVERSCAN = 6;
const DEFAULT_PARTIAL_TRANSCRIPT_PLACEHOLDER = "多段以 ;; 分隔，留空自动截取";
const DEFAULT_TRANSCRIPT_PLACEHOLDER_TEXT = "输入或校对台词";

export function createSegmentListController(deps) {
  const {
    container,
    state,
    store,
    deck,
    toast,
    escapeHtml,
    ROW_HEIGHT = DEFAULT_ROW_HEIGHT,
    OVERSCAN = DEFAULT_OVERSCAN,
    PARTIAL_TRANSCRIPT_PLACEHOLDER = DEFAULT_PARTIAL_TRANSCRIPT_PLACEHOLDER,
    DEFAULT_TRANSCRIPT_PLACEHOLDER = DEFAULT_TRANSCRIPT_PLACEHOLDER_TEXT,
    DECISION_MAP,
    REJECT_LABELS,
    ALL_SPEAKERS_DEFECT_LABELS,
    REGROUP_PENDING_HINT,
    _seg,
    _rev,
    _isEffectiveSeed,
    _isSpeakerAttributionView,
    _confirmedSpeakerInAllView,
    _attributedActiveSpeakerInAllView,
    _isMinorSpeakerLabel,
    _segMatchesActiveSpeaker,
    _displayText,
    _getSegmentCoreDuration,
    _getEffectiveSegmentDuration,
    _isInteractionLocked,
    _isRegroupPending,
    selectSegment,
    _segSttKey,
    _pushUndo,
    _cancelAutoEditStt,
    _clearPendingEditSttState,
    _markReviewDirty,
    _markManualTextDirty,
    _updateSeedStats,
    _syncSttButton,
    _syncTrustMainButton,
    _syncDecisionGridState,
    _computeDeckNeighbors,
    scheduleSaveReviews,
  } = deps;

  let inlineEditClosing = false;

  function isInlineEditClosing() {
    return inlineEditClosing;
  }

  function matchesFilter(seg, filterKey) {
    if (filterKey === "seeds") {
      return _isEffectiveSeed(seg);
    }
    const rev = _rev(seg);
    const lbl = rev?.label || "";
    if (_isSpeakerAttributionView()) {
      const confirmed = Boolean(_confirmedSpeakerInAllView(seg, rev));
      switch (filterKey) {
        case "unreviewed":
          return !confirmed && lbl !== "partial" && !ALL_SPEAKERS_DEFECT_LABELS.has(lbl);
        case "correct":
          return confirmed;
        case "rejected":
          return ALL_SPEAKERS_DEFECT_LABELS.has(lbl);
        case "partial":
          return lbl === "partial";
        case "borderline":
          return Boolean(seg.high_confidence_borderline || seg.view === "B");
        default:
          return true;
      }
    }
    switch (filterKey) {
      case "unreviewed":
        return !lbl;
      case "correct":
        return lbl === "correct";
      case "rejected":
        return REJECT_LABELS.has(lbl);
      case "partial":
        return lbl === "partial";
      case "borderline":
        return Boolean(seg.high_confidence_borderline || seg.view === "B");
      default:
        return true;
    }
  }

  function hasNumericScore(seg) {
    return seg && seg.score !== null && seg.score !== undefined && seg.score !== "" && Number.isFinite(Number(seg.score));
  }

  function rebuildFiltered(keepScroll = true) {
    const segs = state.detail?.segments || [];
    const q = state.search.trim().toLowerCase();
    const counts = { all: 0, unreviewed: 0, correct: 0, rejected: 0, partial: 0, borderline: 0, seeds: 0 };
    const indices = [];

    let reviewedTotal = 0;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (state.reviews[String(seg.ordinal)]?.label) reviewedTotal++;
      if (!_segMatchesActiveSpeaker(seg)) continue;

      counts.all++;
      if (_isEffectiveSeed(seg)) counts.seeds++;
      if (matchesFilter(seg, "unreviewed")) counts.unreviewed++;
      if (matchesFilter(seg, "correct")) counts.correct++;
      if (matchesFilter(seg, "rejected")) counts.rejected++;
      if (matchesFilter(seg, "partial")) counts.partial++;
      if (matchesFilter(seg, "borderline")) counts.borderline++;

      if (!matchesFilter(seg, state.filter)) continue;
      if (q) {
        const hay = `${seg.ordinal} #${seg.ordinal} ${seg.speaker_label || ""} ${seg.filename || ""} ${_displayText(seg)}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      indices.push(i);
    }

    if (state.sort && state.sort !== "ordinal" && indices.length > 1) {
      indices.sort((ai, bi) => {
        const aSeg = segs[ai];
        const bSeg = segs[bi];
        let diff = 0;
        if (state.sort === "suspicion") {
          diff = (Number(bSeg.suspicion_score ?? 0) || 0) - (Number(aSeg.suspicion_score ?? 0) || 0);
        } else if (state.sort === "score_asc" || state.sort === "score_desc") {
          const aHas = hasNumericScore(aSeg);
          const bHas = hasNumericScore(bSeg);
          if (aHas !== bHas) return aHas ? -1 : 1;
          if (aHas && bHas) {
            diff =
              state.sort === "score_asc"
                ? Number(aSeg.score) - Number(bSeg.score)
                : Number(bSeg.score) - Number(aSeg.score);
          }
        } else if (state.sort === "dur_asc") {
          diff = (Number(aSeg.duration) || 0) - (Number(bSeg.duration) || 0);
        }
        return diff !== 0 ? diff : (aSeg.ordinal || 0) - (bSeg.ordinal || 0);
      });
    }

    state.filteredIndices = indices;
    state.filterCounts = counts;

    // Update progress pill & filter chip counts
    container.querySelector("#rev-progress-pill").textContent = `已复核 ${reviewedTotal} / ${segs.length}`;
    for (const [key, val] of Object.entries(counts)) {
      const el = container.querySelector(`[data-fc="${key}"]`);
      if (el) el.textContent = String(val);
    }
    if (state.seedMode) _updateSeedStats();

    const viewport = container.querySelector("#rev-vlist-viewport");
    const spacer = container.querySelector("#rev-vlist-spacer");
    spacer.style.height = `${Math.max(indices.length * ROW_HEIGHT, 1)}px`;
    if (!keepScroll) viewport.scrollTop = 0;
    renderVirtualRows();
    _syncSttButton();
    _syncTrustMainButton();
  }

  function getActiveInlineEditEl() {
    return container.querySelector("#rev-vlist-spacer input.seg-inline-edit");
  }

  function clearInlineEditState() {
    state.inlineEditOrd = null;
    state.inlineEditRawVal = "";
    state.inlineEditInitialVal = "";
    state.inlineEditDraftVal = "";
    state.inlineEditIsPartial = false;
    state.inlineEditHadOverride = false;
  }

  function computeInlineEditSnapshot(seg, rev = _rev(seg)) {
    const isPartial = rev?.label === "partial";
    const hasOverride = isPartial
      ? rev?.partial_text !== undefined && rev?.partial_text !== null
      : rev?.revised_text !== undefined && rev?.revised_text !== null;
    const rawVal = isPartial
      ? String(rev?.partial_text || "")
      : hasOverride
      ? String(rev.revised_text)
      : String(seg?.text || "");
    const initialVal =
      isPartial && /[\r\n]/.test(rawVal)
        ? rawVal
            .split(/\r\n|\r|\n/)
            .map((s) => s.trim())
            .filter(Boolean)
            .join(" ;; ")
        : /[\r\n]/.test(rawVal)
        ? rawVal.replace(/\r\n|\r|\n/g, " ")
        : rawVal;
    return { isPartial, hasOverride, rawVal, initialVal };
  }

  function syncCleanInlineEditFromSeg(seg, rev = _rev(seg)) {
    if (!seg || state.inlineEditOrd === null || Number(seg.ordinal) !== Number(state.inlineEditOrd)) {
      return false;
    }
    const inlineEl = getActiveInlineEditEl();
    const liveDraftVal = inlineEl ? inlineEl.value : state.inlineEditDraftVal;
    if (liveDraftVal !== state.inlineEditInitialVal) {
      return false;
    }
    const snap = computeInlineEditSnapshot(seg, rev);
    state.inlineEditRawVal = snap.rawVal;
    state.inlineEditInitialVal = snap.initialVal;
    state.inlineEditDraftVal = snap.initialVal;
    state.inlineEditIsPartial = snap.isPartial;
    state.inlineEditHadOverride = snap.hasOverride;
    if (inlineEl) {
      const wasFocused = document.activeElement === inlineEl;
      if (inlineEl.value !== snap.initialVal) {
        inlineEl.value = snap.initialVal;
        if (wasFocused) {
          try {
            const end = snap.initialVal.length;
            inlineEl.setSelectionRange(end, end);
          } catch {
            // ignore selection errors on detached inputs
          }
        }
      }
      const nextPlaceholder = snap.isPartial
        ? PARTIAL_TRANSCRIPT_PLACEHOLDER
        : DEFAULT_TRANSCRIPT_PLACEHOLDER;
      if (inlineEl.placeholder !== nextPlaceholder) {
        inlineEl.placeholder = nextPlaceholder;
      }
    }
    return true;
  }

  function buildVirtualRowParts(seg, segIdx, { blind, allSpkView }) {
    const rev = _rev(seg);
    const dec = rev?.label ? DECISION_MAP[rev.label] : null;
    const isActive = segIdx === state.currentSegIndex;
    const isMultiSel = state.selectedSegIndices.has(segIdx);
    const isNeighborHover = segIdx === state.hoveredNeighborSegIdx;
    const isInlineEditing = state.inlineEditOrd !== null && Number(seg.ordinal) === state.inlineEditOrd;
    const rawText = _displayText(seg);
    const text = rawText || "(无文本)";
    const qc = seg.row?.diagnostics?.acoustic_qc || {};
    const grade = qc.quality_grade || "";
    const gradeCls = grade === "Gold" ? "grade-gold" : grade === "Silver" ? "grade-silver" : grade === "Review" ? "grade-review" : "";
    const scoreHtml = !blind && seg.score != null ? `<span class="seg-score mono">${Number(seg.score).toFixed(2)}</span>` : "";
    const gradeHtml = !blind && grade ? `<span class="seg-grade ${gradeCls}">${escapeHtml(grade)}</span>` : "";
    let spkHtml = "";
    if (seg.speaker_label && !(allSpkView && rev?.label === "wrong")) {
      if (allSpkView) {
        const activeSpk = _attributedActiveSpeakerInAllView(seg, rev);
        if (activeSpk) {
          spkHtml = `<span class="seg-spk-tag is-confirmed truncate" title="已归属：${escapeHtml(activeSpk)}">✓ ${escapeHtml(seg.speaker_label)}</span>`;
        } else if (_isMinorSpeakerLabel(seg.speaker_label, seg.speaker_kind)) {
          spkHtml = `<span class="seg-spk-tag is-minor truncate" title="${escapeHtml(seg.speaker_label)}">${escapeHtml(seg.speaker_label)}</span>`;
        } else {
          spkHtml = `<span class="seg-spk-tag truncate" title="${escapeHtml(seg.speaker_label)}">${escapeHtml(seg.speaker_label)}</span>`;
        }
      } else {
        spkHtml = `<span class="seg-spk-tag truncate">${escapeHtml(seg.speaker_label)}</span>`;
      }
    }
    const multiCheckHtml = isMultiSel ? `<span class="seg-multi-check" aria-hidden="true"></span>` : "";
    let textPreviewHtml = "";
    if (isInlineEditing) {
      const placeholder = state.inlineEditIsPartial
        ? PARTIAL_TRANSCRIPT_PLACEHOLDER
        : DEFAULT_TRANSCRIPT_PLACEHOLDER;
      textPreviewHtml = `<input class="seg-inline-edit" type="text" data-inline-edit-ord="${seg.ordinal}" value="${escapeHtml(state.inlineEditDraftVal)}" placeholder="${escapeHtml(placeholder)}" aria-label="编辑台词 #${String(seg.ordinal).padStart(3, "0")}" />`;
    } else if (seg.stt_pending) {
      textPreviewHtml = `<span class="seg-stt-pending"><span class="stt-pulse-dot" aria-hidden="true"></span>STT 识别中…</span>`;
    } else {
      const isPartialSeg = rev?.label === "partial";
      const previewTitle = rawText
        ? `${rawText}（双击修改${isPartialSeg ? "保留段" : ""}台词）`
        : `双击输入${isPartialSeg ? "保留段" : ""}台词`;
      textPreviewHtml = `<span class="seg-text-preview truncate" title="${escapeHtml(previewTitle)}">${escapeHtml(text)}</span>`;
    }
    const rowClasses = [
      "vlist-row",
      isActive ? "is-active" : "",
      isMultiSel ? "is-multi-selected" : "",
      isNeighborHover ? "is-neighbor-hover" : "",
      isInlineEditing ? "is-inline-editing" : "",
    ]
      .filter(Boolean)
      .join(" ");

    let badgeHtml = "";
    if (state.seedMode) {
      badgeHtml = _isEffectiveSeed(seg) ? `<span class="dec-badge dec-seed">种子</span>` : "";
    } else if (allSpkView) {
      if (rev?.label === "partial") {
        badgeHtml = `<span class="dec-badge dec-partial">${DECISION_MAP.partial.short}</span>`;
      } else if (rev?.label && ALL_SPEAKERS_DEFECT_LABELS.has(rev.label) && dec) {
        badgeHtml = `<span class="dec-badge dec-${dec.label}">${dec.short}</span>`;
      }
    } else if (dec) {
      badgeHtml = `<span class="dec-badge dec-${dec.label}">${dec.short}</span>`;
    }

    const coreDur = _getSegmentCoreDuration(seg);
    const effDur = _getEffectiveSegmentDuration(seg);
    const hasBounds = Math.abs(effDur - coreDur) > 0.005;
    const durHtml = `<span class="seg-dur mono${hasBounds ? " is-adjusted" : ""}"${hasBounds ? ` title="已调边界: ${effDur.toFixed(2)}s（原始 ${coreDur.toFixed(2)}s）"` : ""}>${effDur.toFixed(2)}s</span>`;

    const topInnerHtml = `
      <span class="seg-ord mono">#${String(seg.ordinal).padStart(3, "0")}</span>
      ${spkHtml}
      ${gradeHtml}
      ${scoreHtml}
      ${durHtml}
      ${multiCheckHtml}
    `;

    return { rowClasses, topInnerHtml, textPreviewHtml, badgeHtml, isInlineEditing };
  }

  function buildVirtualRowHtml(seg, segIdx, pos, ctxFlags) {
    const parts = buildVirtualRowParts(seg, segIdx, ctxFlags);
    return `
      <div class="${parts.rowClasses}" data-seg-idx="${segIdx}" style="top:${pos * ROW_HEIGHT}px;">
        <div class="vlist-row-top">${parts.topInnerHtml}</div>
        <div class="vlist-row-bottom">
          ${parts.textPreviewHtml}
          ${parts.badgeHtml}
        </div>
      </div>
    `;
  }

  function renderSingleVirtualRow(rowEl, segIdx) {
    const seg = _seg(segIdx);
    if (!rowEl || !seg) return false;
    const parts = buildVirtualRowParts(seg, segIdx, {
      blind: Boolean(store.settings.blind_mode),
      allSpkView: _isSpeakerAttributionView(),
    });
    rowEl.className = parts.rowClasses;
    rowEl.dataset.segIdx = String(segIdx);
    rowEl.innerHTML = `
      <div class="vlist-row-top">${parts.topInnerHtml}</div>
      <div class="vlist-row-bottom">
        ${parts.textPreviewHtml}
        ${parts.badgeHtml}
      </div>
    `;
    return true;
  }

  function restoreInlineEditRowDom(segIdx) {
    const spacer = container.querySelector("#rev-vlist-spacer");
    if (!spacer) return;
    const existingInput = getActiveInlineEditEl();
    const row =
      existingInput?.closest(".vlist-row") ||
      (segIdx >= 0 ? spacer.querySelector(`.vlist-row[data-seg-idx="${segIdx}"]`) : null);
    if (!row) return;
    if (segIdx >= 0 && renderSingleVirtualRow(row, segIdx)) {
      return;
    }
    renderVirtualRows();
  }

  function startInlineEdit(segIdx) {
    if (_isInteractionLocked()) return;
    if (_isRegroupPending()) {
      toast.warn(REGROUP_PENDING_HINT);
      return;
    }
    const seg = _seg(segIdx);
    if (!seg) return;
    const targetOrd = Number(seg.ordinal);
    if (!Number.isFinite(targetOrd)) return;

    if (state.inlineEditOrd === targetOrd) {
      const existing = getActiveInlineEditEl();
      if (existing) {
        existing.focus({ preventScroll: true });
        existing.select();
        return;
      }
    } else if (state.inlineEditOrd !== null) {
      commitInlineEdit();
    }

    if (state.currentSegIndex !== segIdx) {
      selectSegment(segIdx, false);
    }

    const liveSeg = _seg(segIdx);
    if (!liveSeg) return;
    const rev = _rev(liveSeg);
    const { isPartial, hasOverride, rawVal, initialVal } = computeInlineEditSnapshot(liveSeg, rev);

    state.inlineEditOrd = Number(liveSeg.ordinal);
    state.inlineEditRawVal = rawVal;
    state.inlineEditInitialVal = initialVal;
    state.inlineEditDraftVal = initialVal;
    state.inlineEditIsPartial = isPartial;
    state.inlineEditHadOverride = hasOverride;

    const spacer = container.querySelector("#rev-vlist-spacer");
    const row = spacer?.querySelector(`.vlist-row[data-seg-idx="${segIdx}"]`) || null;
    if (row) {
      renderSingleVirtualRow(row, segIdx);
    } else {
      scrollSegIntoView(segIdx);
      renderVirtualRows();
    }

    const input = getActiveInlineEditEl();
    if (input) {
      input.value = initialVal;
      input.focus({ preventScroll: true });
      input.select();
    }
  }

  function commitInlineEdit({ scheduleSave = true, rerender = true } = {}) {
    if (inlineEditClosing || state.inlineEditOrd === null) return false;
    inlineEditClosing = true;
    try {
      const ordNum = state.inlineEditOrd;
      const input = getActiveInlineEditEl();
      const nextVal = String(input ? input.value : state.inlineEditDraftVal ?? "");
      const committedVal = nextVal.trim() === "" ? "" : nextVal;
      const initialVal = state.inlineEditInitialVal;
      const segs = state.detail?.segments || [];
      const segIdx = segs.findIndex((s) => Number(s.ordinal) === ordNum);
      const seg = segIdx >= 0 ? segs[segIdx] : null;

      clearInlineEditState();

      const changed = Boolean(seg) && !_isRegroupPending() && committedVal !== initialVal;

      if (!changed) {
        if (rerender) restoreInlineEditRowDom(segIdx);
        return false;
      }

      const ordStr = String(seg.ordinal);
      const segKey = _segSttKey(seg);
      _pushUndo([ordStr]);
      _cancelAutoEditStt(segKey || seg);
      _clearPendingEditSttState(seg);
      state.transcriptDraftSeq += 1;
      state.transcriptDraftOrd = seg.ordinal;
      if (segKey) state.manualEditSeqBySeg.set(segKey, state.transcriptDraftSeq);

      let rev = state.reviews[ordStr];
      if (!rev) {
        rev = { ordinal: seg.ordinal, filename: seg.filename };
        state.reviews[ordStr] = rev;
      } else if (!rev.filename && seg.filename) {
        rev.filename = seg.filename;
      }
      if (rev.label === "partial") {
        rev.partial_text = committedVal;
        delete rev.partial_texts;
        delete rev.partial_stt_auto;
      } else {
        rev.revised_text = committedVal;
        delete rev.boundary_stt_auto;
      }

      const textDirtySeq = _markReviewDirty(ordNum);
      _markManualTextDirty(ordNum, textDirtySeq);

      if (rerender) {
        restoreInlineEditRowDom(segIdx);
      }
      _syncSttButton();
      if (!state.seedMode) {
        _syncDecisionGridState(_seg());
      }
      const curSegNow = _seg();
      if (curSegNow && Number(curSegNow.ordinal) !== ordNum) {
        const curPath = curSegNow.path || curSegNow.file || curSegNow.audio_file || "";
        if (curPath && deck.path === curPath) {
          deck.setNeighbors(_computeDeckNeighbors(curSegNow));
        }
      }
      if (scheduleSave) {
        scheduleSaveReviews(150);
      }
      return true;
    } finally {
      inlineEditClosing = false;
    }
  }

  function cancelInlineEdit({ rerender = true } = {}) {
    if (inlineEditClosing || state.inlineEditOrd === null) return;
    inlineEditClosing = true;
    try {
      const ordNum = state.inlineEditOrd;
      const segs = state.detail?.segments || [];
      const segIdx = segs.findIndex((s) => Number(s.ordinal) === ordNum);
      clearInlineEditState();
      if (rerender) {
        restoreInlineEditRowDom(segIdx);
      }
    } finally {
      inlineEditClosing = false;
    }
  }

  function renderVirtualRows() {
    const viewport = container.querySelector("#rev-vlist-viewport");
    const spacer = container.querySelector("#rev-vlist-spacer");
    const indices = state.filteredIndices;
    if (!indices.length) {
      if (state.inlineEditOrd !== null) {
        commitInlineEdit({ rerender: false });
      }
      spacer.innerHTML = `<div class="muted" style="padding:28px 14px;text-align:center;font-size:12px;">当前筛选条件下没有片段</div>`;
      return;
    }

    const scrollTop = viewport.scrollTop;
    const viewH = viewport.clientHeight || 500;
    const startPos = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
    const endPos = Math.min(indices.length - 1, Math.ceil((scrollTop + viewH) / ROW_HEIGHT) + OVERSCAN);
    const ctxFlags = {
      blind: Boolean(store.settings.blind_mode),
      allSpkView: _isSpeakerAttributionView(),
    };
    const segs = state.detail.segments;

    if (state.inlineEditOrd !== null) {
      let activePos = -1;
      for (let pos = startPos; pos <= endPos; pos++) {
        if (Number(segs[indices[pos]]?.ordinal) === state.inlineEditOrd) {
          activePos = pos;
          break;
        }
      }
      const existingInput = getActiveInlineEditEl();
      const existingRow = existingInput?.closest(".vlist-row") || null;
      if (activePos >= 0 && existingRow && Number(existingInput.dataset.inlineEditOrd) === state.inlineEditOrd) {
        const activeSegIdx = indices[activePos];
        const activeSeg = segs[activeSegIdx];
        const parts = buildVirtualRowParts(activeSeg, activeSegIdx, ctxFlags);
        existingRow.className = parts.rowClasses;
        existingRow.dataset.segIdx = String(activeSegIdx);
        existingRow.style.top = `${activePos * ROW_HEIGHT}px`;
        const topEl = existingRow.querySelector(".vlist-row-top");
        if (topEl) topEl.innerHTML = parts.topInnerHtml;
        const bottomEl = existingRow.querySelector(".vlist-row-bottom");
        if (bottomEl) {
          bottomEl.querySelectorAll(".dec-badge").forEach((el) => el.remove());
          if (parts.badgeHtml) {
            bottomEl.insertAdjacentHTML("beforeend", parts.badgeHtml);
          }
        }
        for (const child of [...spacer.children]) {
          if (child !== existingRow) child.remove();
        }
        let beforeHtml = "";
        for (let pos = startPos; pos < activePos; pos++) {
          const segIdx = indices[pos];
          beforeHtml += buildVirtualRowHtml(segs[segIdx], segIdx, pos, ctxFlags);
        }
        let afterHtml = "";
        for (let pos = activePos + 1; pos <= endPos; pos++) {
          const segIdx = indices[pos];
          afterHtml += buildVirtualRowHtml(segs[segIdx], segIdx, pos, ctxFlags);
        }
        if (beforeHtml) {
          const tpl = document.createElement("template");
          tpl.innerHTML = beforeHtml;
          spacer.insertBefore(tpl.content, existingRow);
        }
        if (afterHtml) {
          const tpl = document.createElement("template");
          tpl.innerHTML = afterHtml;
          spacer.appendChild(tpl.content);
        }
        return;
      }
      if (activePos < 0) {
        commitInlineEdit({ rerender: false });
      }
    }

    let html = "";
    for (let pos = startPos; pos <= endPos; pos++) {
      const segIdx = indices[pos];
      html += buildVirtualRowHtml(segs[segIdx], segIdx, pos, ctxFlags);
    }
    spacer.innerHTML = html;
  }

  function scrollSegIntoView(segIdx) {
    const pos = state.filteredIndices.indexOf(segIdx);
    if (pos < 0) return;
    const viewport = container.querySelector("#rev-vlist-viewport");
    const top = pos * ROW_HEIGHT;
    const bottom = top + ROW_HEIGHT;
    if (top < viewport.scrollTop) {
      viewport.scrollTop = Math.max(0, top - 16);
    } else if (bottom > viewport.scrollTop + viewport.clientHeight) {
      viewport.scrollTop = bottom - viewport.clientHeight + 16;
    }
  }

  function bindInlineEditEvents(viewportEl = container.querySelector("#rev-vlist-viewport")) {
    if (!viewportEl) return () => {};

    const onDblClick = (ev) => {
      if (ev.target.closest(".seg-inline-edit")) {
        ev.stopPropagation();
        return;
      }
      if (ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
      if (_isInteractionLocked()) return;
      if (_isRegroupPending()) {
        toast.warn(REGROUP_PENDING_HINT);
        return;
      }
      const row = ev.target.closest(".vlist-row[data-seg-idx]");
      if (!row) return;
      const segIdx = Number(row.dataset.segIdx);
      if (!Number.isInteger(segIdx) || segIdx < 0) return;
      startInlineEdit(segIdx);
    };

    const onInput = (ev) => {
      if (!ev.target.matches("input.seg-inline-edit")) return;
      state.inlineEditDraftVal = ev.target.value;
    };

    const onKeyDown = (ev) => {
      if (!ev.target.matches("input.seg-inline-edit")) return;
      if (ev.key === "Enter") {
        if (ev.isComposing || ev.keyCode === 229) return;
        ev.preventDefault();
        ev.stopPropagation();
        commitInlineEdit();
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        cancelInlineEdit();
      }
    };

    const onFocusOut = (ev) => {
      if (!ev.target.matches("input.seg-inline-edit")) return;
      if (inlineEditClosing || state.inlineEditOrd === null) return;
      commitInlineEdit();
    };

    viewportEl.addEventListener("dblclick", onDblClick);
    viewportEl.addEventListener("input", onInput);
    viewportEl.addEventListener("keydown", onKeyDown);
    viewportEl.addEventListener("focusout", onFocusOut);

    return () => {
      viewportEl.removeEventListener?.("dblclick", onDblClick);
      viewportEl.removeEventListener?.("input", onInput);
      viewportEl.removeEventListener?.("keydown", onKeyDown);
      viewportEl.removeEventListener?.("focusout", onFocusOut);
    };
  }

  return {
    isInlineEditClosing,
    matchesFilter,
    hasNumericScore,
    rebuildFiltered,
    getActiveInlineEditEl,
    clearInlineEditState,
    computeInlineEditSnapshot,
    syncCleanInlineEditFromSeg,
    buildVirtualRowParts,
    buildVirtualRowHtml,
    renderSingleVirtualRow,
    restoreInlineEditRowDom,
    startInlineEdit,
    commitInlineEdit,
    cancelInlineEdit,
    renderVirtualRows,
    scrollSegIntoView,
    bindInlineEditEvents,
  };
}
