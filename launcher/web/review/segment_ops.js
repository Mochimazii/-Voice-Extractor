/**
 * Voice Extractor Studio — Review segment operations and waveform tools
 *
 * Required deps (signatures used by this controller)
 *
 *   container: HTMLElement
 *   state: shared review state, including the live activeSpeaker getter (string | symbol)
 *     Reads currentBatch, detail, activeSpeaker, activeContextPad, search, reviewSaveSeq.
 *     Updates segmentOpBusy, seedMode, filter, lastAnchorSegIdx, contextPadCustomized,
 *     markMode, spanMode, selectedSegIndices (Set<number>) and mediaVersions (Map<string, number>).
 *   deck: WaveformDeck
 *   store: { settings: { auto_jump_on_create?: boolean } }
 *   api: { post(path: string, body: object): Promise<object> }
 *   toast: { warn(message: string): void, error(message: string): void,
 *            success(message: string, durationMs?: number): void }
 *   escapeHtml(text: string): string
 *   MIN_KEEP_SEGMENT_SEC: number
 *
 *   _seg(idx?: number): Segment | null
 *   _rev(seg: Segment): Review | null
 *   _getSegmentCoreDuration(seg: Segment): number
 *   _getIntervals(review: Review): [number, number][]
 *   _padOrd(ord: number | string): string
 *   _isInteractionLocked(): boolean
 *   _isBatchStructureEditable(): boolean
 *   _structEditLockHint(): string
 *   _syncSegmentOpButtons(): void
 *   _selectedSegmentsSpeakerConflict(indices?: Iterable<number>): string
 *   _renderMultiSelectBar(): void
 *   _clearMultiSelection(options?: { render?: boolean }): void
 *
 *   flushPendingSave(options?: { commitInline?: boolean }): Promise<boolean>
 *   flushSeedSaves(): Promise<boolean>
 *   _applyBatchDetail(detail: BatchDetail, options?: { keepSpeaker?, keepOrdinal?,
 *     preserveContextPad?, autoPlay?, preserveUndo?, ensureVisible?, discardLocalDraft?,
 *     requestSaveSeq? }): void
 *   _pushBatchEditUndo(entry: { label, opId, syncDetail, prevOrdinal, prevSpeaker,
 *     prevFilter?, prevSearch?, prevSeedMode?, prevContextPad?, prevContextPadCustomized?,
 *     affectedPaths? }): void
 *   _pushJumpBackUndo(entry: { targetOrdinal, prevSpeaker, prevFilter, prevSearch,
 *     prevSeedMode, prevContextPad, prevContextPadCustomized }): void
 *
 *   _segMatchesActiveSpeaker(seg: Segment, activeSpeaker?: string | symbol): boolean
 *   _setSpeakerFilter(mode: "speaker" | "unassigned" | "all", name?: string): void
 *   _isRemainingSegment(seg: Segment): boolean
 *   _isNonSeedableSpeaker(speaker?: string | symbol): boolean
 *   _syncExportSpeakerState(options?: { preserveManual?: boolean, resetForNewBatch?: boolean }): void
 *   _syncSeedExportName(): void
 *   _renderSpeakerStrip(): void
 *   _renderFilterChips(): void
 *   _renderDecisionGrid(): void
 *   _renderExportFooter(): void
 *   _rebuildFiltered(keepScroll?: boolean): void
 *   selectSegment(segIdx: number, autoPlay?: boolean, options?: { overridePad?: number | null, force?: boolean }): void
 *
 *   _segSttKey(seg: Segment, batchId?: string): string
 *   _cancelAutoEditStt(segOrKey: Segment | string): void
 *   _clearPendingEditSttState(seg: Segment): void
 *   _deleteRecentSttForSeg(seg: Segment, fallbackOrd?: number | null, eventKey?: string): void
 */
import { computeKeepSegments, hasValidKeepSegment, mergeIntervals } from "../waveform.js";

const CREATE_SPAN_MIN_SEC = 0.20;
const CREATE_SPAN_MAX_SEC = 60.0;

export function createSegmentOpsController(deps) {
  const {
    container,
    state,
    deck,
    store,
    api,
    toast,
    escapeHtml,
    MIN_KEEP_SEGMENT_SEC,
    _seg,
    _rev,
    _getSegmentCoreDuration,
    _getIntervals,
    _padOrd,
    _isInteractionLocked,
    _isBatchStructureEditable,
    _structEditLockHint,
    _syncSegmentOpButtons,
    _selectedSegmentsSpeakerConflict,
    _renderMultiSelectBar,
    _clearMultiSelection,
    flushPendingSave,
    flushSeedSaves,
    _applyBatchDetail,
    _pushBatchEditUndo,
    _pushJumpBackUndo,
    _segMatchesActiveSpeaker,
    _setSpeakerFilter,
    _isRemainingSegment,
    _isNonSeedableSpeaker,
    _syncExportSpeakerState,
    _syncSeedExportName,
    _renderSpeakerStrip,
    _renderFilterChips,
    _renderDecisionGrid,
    _renderExportFooter,
    _rebuildFiltered,
    selectSegment,
    _segSttKey,
    _cancelAutoEditStt,
    _clearPendingEditSttState,
    _deleteRecentSttForSeg,
  } = deps;

  async function splitCurrentSegment() {
    const seg = _seg();
    if (!seg || !state.currentBatch || _isInteractionLocked()) return;
    if (!_isBatchStructureEditable()) {
      toast.warn(_structEditLockHint());
      return;
    }

    const coreDur = deck.duration > 0 ? deck.duration : _getSegmentCoreDuration(seg);
    const splitTime = Number(deck.currentTime || 0);
    const effStart = deck.duration > 0 ? deck.effectiveStart() : Number(deck.leftDelta || 0);
    const effEnd = deck.duration > 0 ? deck.effectiveEnd() : coreDur + Number(deck.rightDelta || 0);

    if (!Number.isFinite(splitTime) || splitTime <= effStart + 0.15 || splitTime >= effEnd - 0.15) {
      toast.warn("请先在波形上左键定位时间指示器，再按鼠标中键切分（距左右边界至少 0.15 秒）");
      return;
    }

    const opSnap = {
      batchId: state.currentBatch,
      ordinal: seg.ordinal,
      splitTime: Number(splitTime.toFixed(4)),
      startAdjust: Number((deck.leftDelta || 0).toFixed(4)),
      endAdjust: Number((deck.rightDelta || 0).toFixed(4)),
      prevOrd: seg.ordinal,
      prevSpeaker: state.activeSpeaker,
    };

    deck.cancelDrag?.();
    deck.pause();
    state.segmentOpBusy = true;
    _syncSegmentOpButtons();
    try {
      const saved = await flushPendingSave();
      if (!saved) return;
      if (!(await flushSeedSaves())) {
        toast.error("选种状态保存存在失败，已取消切分片段，请确认后重试");
        return;
      }
      const requestSaveSeq = state.reviewSaveSeq;
      const res = await api.post(`/api/batches/${encodeURIComponent(opSnap.batchId)}/segments/split`, {
        ordinal: opSnap.ordinal,
        split_time: opSnap.splitTime,
        start_adjust: opSnap.startAdjust,
        end_adjust: opSnap.endAdjust,
      });
      const created = Array.isArray(res?.created_ordinals) ? res.created_ordinals : [];
      const keepOrd = created.length ? created[0] : opSnap.ordinal;
      if (res?.detail) {
        _applyBatchDetail(res.detail, { keepSpeaker: true, keepOrdinal: keepOrd, preserveUndo: true, requestSaveSeq });
      }
      _pushBatchEditUndo({
        label: "切分片段",
        opId: res?.op_id ?? res?.undo_op_id ?? null,
        syncDetail: res?.detail || null,
        prevOrdinal: opSnap.prevOrd,
        prevSpeaker: opSnap.prevSpeaker,
      });
      const sttHint = Number(res?.stt_queued || 0) > 0 ? "，后台正在静默识别台词…" : "";
      if (created.length >= 2) {
        toast.success(`已切分为 #${_padOrd(created[0])} 与 #${_padOrd(created[1])}${sttHint}`, 4200);
      } else {
        toast.success(`片段已切分${sttHint}`, 4000);
      }
    } catch (err) {
      toast.error(`切分片段失败：${err.message}`);
    } finally {
      state.segmentOpBusy = false;
      _syncSegmentOpButtons();
    }
  }

  async function mergeSelectedSegments() {
    if (!state.currentBatch || !state.detail || _isInteractionLocked()) return;
    if (!_isBatchStructureEditable()) {
      toast.warn(_structEditLockHint());
      return;
    }
    const segs = state.detail.segments || [];
    const ordinalSet = new Set();
    for (const idx of state.selectedSegIndices) {
      const s = segs[idx];
      if (s && s.ordinal != null) ordinalSet.add(Number(s.ordinal));
    }
    const ordinals = [...ordinalSet].filter(Number.isFinite).sort((a, b) => a - b);
    if (ordinals.length < 2) return;
    const mergeConflict = _selectedSegmentsSpeakerConflict();
    if (mergeConflict) {
      toast.warn(mergeConflict);
      return;
    }

    const opSnap = {
      batchId: state.currentBatch,
      ordinals,
      prevOrd: _seg()?.ordinal ?? ordinals[0],
      prevSpeaker: state.activeSpeaker,
    };

    deck.cancelDrag?.();
    deck.pause();
    state.segmentOpBusy = true;
    _syncSegmentOpButtons();
    try {
      const saved = await flushPendingSave();
      if (!saved) return;
      if (!(await flushSeedSaves())) {
        toast.error("选种状态保存存在失败，已取消合并片段，请确认后重试");
        return;
      }
      const liveSegs = state.detail?.segments || [];
      const liveIndices = [];
      for (const ord of opSnap.ordinals) {
        const idx = liveSegs.findIndex((s) => Number(s?.ordinal) === Number(ord));
        if (idx >= 0) liveIndices.push(idx);
      }
      const liveConflict = _selectedSegmentsSpeakerConflict(liveIndices);
      if (liveConflict) {
        toast.warn(liveConflict);
        return;
      }
      const requestSaveSeq = state.reviewSaveSeq;
      const res = await api.post(`/api/batches/${encodeURIComponent(opSnap.batchId)}/segments/merge`, {
        ordinals: opSnap.ordinals,
      });
      const mergedOrd = res?.merged_ordinal ?? opSnap.ordinals[0];
      state.selectedSegIndices.clear();
      _renderMultiSelectBar();
      if (res?.detail) {
        _applyBatchDetail(res.detail, { keepSpeaker: true, keepOrdinal: mergedOrd, preserveUndo: true, requestSaveSeq });
      }
      _pushBatchEditUndo({
        label: "合并片段",
        opId: res?.op_id ?? res?.undo_op_id ?? null,
        syncDetail: res?.detail || null,
        prevOrdinal: opSnap.prevOrd,
        prevSpeaker: opSnap.prevSpeaker,
      });
      const n = opSnap.ordinals.length;
      const sttHint = Number(res?.stt_queued || 0) > 0 ? "，后台正在静默识别台词…" : "";
      if (res?.fallback_reason) {
        toast.success(`已合并为 #${_padOrd(mergedOrd)}（${res.fallback_reason}）${sttHint}`, 4800);
      } else if (res?.actual_mode === "timeline") {
        toast.success(`已按时间轴合并 ${n} 段为 #${_padOrd(mergedOrd)}${sttHint}`, 4200);
      } else {
        toast.success(`已直接拼接 ${n} 段为 #${_padOrd(mergedOrd)}${sttHint}`, 4200);
      }
    } catch (err) {
      toast.error(`合并片段失败：${err.message}`);
    } finally {
      state.segmentOpBusy = false;
      _syncSegmentOpButtons();
    }
  }

  let _waveCtxMenuEl = null;

  function _ensureWaveCtxMenu() {
    if (_waveCtxMenuEl && document.body.contains(_waveCtxMenuEl)) return _waveCtxMenuEl;
    const el = document.createElement("div");
    el.className = "wave-ctx-menu is-hidden";
    el.id = "wave-ctx-menu";
    el.setAttribute("role", "menu");
    el.addEventListener("contextmenu", (ev) => ev.preventDefault());
    document.body.appendChild(el);
    _waveCtxMenuEl = el;
    return el;
  }

  function _isWaveCtxMenuOpen() {
    return Boolean(_waveCtxMenuEl && !_waveCtxMenuEl.classList.contains("is-hidden"));
  }

  function _closeWaveCtxMenu() {
    if (!_waveCtxMenuEl) return;
    _waveCtxMenuEl.classList.add("is-hidden");
    _waveCtxMenuEl.innerHTML = "";
  }

  function _handleWaveCtxPointerDown(ev) {
    if (!_isWaveCtxMenuOpen()) return;
    if (_waveCtxMenuEl && _waveCtxMenuEl.contains(ev.target)) return;
    _closeWaveCtxMenu();
  }

  function _hasMultiSpeakers() {
    return (state.detail?.speakers || []).filter((s) => s && s.speaker_label).length > 0;
  }

  function _openWaveCtxMenu(nb, pos) {
    if (!nb || !state.detail || _isInteractionLocked()) return;
    const menu = _ensureWaveCtxMenu();
    const hasMultiSpeakers = _hasMultiSpeakers();
    const structEditable = _isBatchStructureEditable();
    const targetRole = _resolveSpanTargetSpeaker(_seg());
    const hasConcreteActiveRole = hasMultiSpeakers && Boolean(targetRole);
    const alreadyInActiveRole = hasConcreteActiveRole && nb.speaker_label === targetRole;
    const canReassign = !_isInteractionLocked() && structEditable && hasConcreteActiveRole && !alreadyInActiveRole;

    const reassignLabel = hasConcreteActiveRole
      ? alreadyInActiveRole
        ? `已在当前角色（${targetRole}）`
        : `归入当前角色（${targetRole}）`
      : "归入当前角色";

    let reassignTitle = "";
    if (!structEditable) {
      reassignTitle = _structEditLockHint();
    } else if (state.segmentOpBusy) {
      reassignTitle = "正在处理其他片段操作，请稍候";
    } else if (!hasMultiSpeakers) {
      reassignTitle = "当前为单角色批次，无需切换归属";
    } else if (!hasConcreteActiveRole) {
      reassignTitle = "请先在上方切换到一个具体角色";
    } else if (alreadyInActiveRole) {
      reassignTitle = "该片段已在当前角色中";
    } else {
      reassignTitle = `将 #${_padOrd(nb.ordinal)} 归入「${targetRole}」`;
    }

    const metaLine = `#${_padOrd(nb.ordinal)} · ${nb.speaker_label || "当前批次"} · ${Number(nb.duration || 0).toFixed(2)}s`;
    const previewText = String(nb.text || "").trim();

    menu.innerHTML = `
      <div class="wave-ctx-header">
        <div class="wave-ctx-meta mono">${escapeHtml(metaLine)}</div>
        ${previewText ? `<div class="wave-ctx-preview" title="${escapeHtml(previewText)}">${escapeHtml(previewText)}</div>` : ""}
      </div>
      <button class="wave-ctx-item is-primary-action ${!canReassign ? "is-disabled" : ""}" type="button" role="menuitem" data-ctx-action="reassign" ${!canReassign ? "disabled" : ""} title="${escapeHtml(reassignTitle)}">${escapeHtml(reassignLabel)}</button>
      <button class="wave-ctx-item" type="button" role="menuitem" data-ctx-action="play">试听此句</button>
      <button class="wave-ctx-item" type="button" role="menuitem" data-ctx-action="jump">跳转到此句</button>
    `;

    menu.querySelector('[data-ctx-action="reassign"]')?.addEventListener("click", () => {
      if (!canReassign) return;
      _closeWaveCtxMenu();
      reassignNeighborToActiveSpeaker(nb);
    });
    menu.querySelector('[data-ctx-action="play"]')?.addEventListener("click", () => {
      _closeWaveCtxMenu();
      deck.playRange(nb.start, nb.end);
    });
    menu.querySelector('[data-ctx-action="jump"]')?.addEventListener("click", () => {
      _closeWaveCtxMenu();
      _jumpToNeighbor(nb);
    });

    menu.style.visibility = "hidden";
    menu.style.left = "0px";
    menu.style.top = "0px";
    menu.classList.remove("is-hidden");

    const rect = menu.getBoundingClientRect();
    const margin = 8;
    let left = Number(pos?.clientX) || 0;
    let top = Number(pos?.clientY) || 0;
    if (left + rect.width > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - rect.width - margin);
    }
    if (top + rect.height > window.innerHeight - margin) {
      top = Math.max(margin, window.innerHeight - rect.height - margin);
    }
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
    menu.style.visibility = "";
  }

  function _jumpToNeighbor(nb) {
    if (!nb || !state.detail) return;
    const segs = state.detail.segments || [];
    let targetIdx = Number.isInteger(nb.segIdx) ? nb.segIdx : -1;
    if (targetIdx < 0 || !segs[targetIdx] || Number(segs[targetIdx].ordinal) !== Number(nb.ordinal)) {
      targetIdx = segs.findIndex((s) => Number(s.ordinal) === Number(nb.ordinal));
    }
    const targetSeg = targetIdx >= 0 ? segs[targetIdx] : null;
    if (
      state.activeSpeaker &&
      (targetSeg ? !_segMatchesActiveSpeaker(targetSeg) : nb.speaker_label !== state.activeSpeaker)
    ) {
      const nextConcreteSpk = String(targetSeg?.speaker_label || nb.speaker_label || "").trim();
      if (nextConcreteSpk) {
        _setSpeakerFilter("speaker", nextConcreteSpk);
      } else if (_hasMultiSpeakers() && targetSeg && _isRemainingSegment(targetSeg)) {
        _setSpeakerFilter("unassigned", "");
      } else {
        _setSpeakerFilter("all", "");
      }
      if (state.seedMode && _isNonSeedableSpeaker(state.activeSpeaker)) {
        state.seedMode = false;
        if (state.filter === "seeds") state.filter = "all";
      }
      _clearMultiSelection({ render: false });
      _syncExportSpeakerState();
      if (state.seedMode) _syncSeedExportName();
      _renderSpeakerStrip();
      _renderFilterChips();
      _renderDecisionGrid();
      _renderExportFooter();
      _rebuildFiltered(false);
    }
    if (targetIdx >= 0) {
      _clearMultiSelection({ render: false });
      state.lastAnchorSegIdx = targetIdx;
      selectSegment(targetIdx, true);
    }
  }

  async function reassignNeighborToActiveSpeaker(nb) {
    if (!nb || !state.currentBatch || _isInteractionLocked()) return;
    if (!_isBatchStructureEditable()) {
      toast.warn(_structEditLockHint());
      return;
    }
    const targetRole = _resolveSpanTargetSpeaker(_seg());
    if (!_hasMultiSpeakers() || !targetRole) return;
    if (nb.speaker_label === targetRole) return;

    const curOrd = _seg()?.ordinal ?? null;
    const opSnap = {
      batchId: state.currentBatch,
      ordinal: nb.ordinal,
      targetRole,
      curOrd,
      prevOrd: curOrd,
      prevSpeaker: state.activeSpeaker,
      savedPad: state.activeContextPad,
      savedCust: state.contextPadCustomized,
    };

    deck.cancelDrag?.();
    state.segmentOpBusy = true;
    _syncSegmentOpButtons();
    try {
      const saved = await flushPendingSave();
      if (!saved) return;
      if (!(await flushSeedSaves())) {
        toast.error("选种状态保存存在失败，已取消归入角色，请确认后重试");
        return;
      }
      const requestSaveSeq = state.reviewSaveSeq;
      const res = await api.post(`/api/batches/${encodeURIComponent(opSnap.batchId)}/segments/reassign`, {
        ordinals: [opSnap.ordinal],
        target_speaker: opSnap.targetRole,
      });
      if (res?.detail) {
        _applyBatchDetail(res.detail, {
          keepSpeaker: true,
          keepOrdinal: opSnap.curOrd,
          preserveContextPad: opSnap.savedPad,
          autoPlay: false,
          preserveUndo: true,
          requestSaveSeq,
        });
        state.contextPadCustomized = opSnap.savedCust;
      }
      _pushBatchEditUndo({
        label: "归入角色",
        opId: res?.op_id ?? res?.undo_op_id ?? null,
        syncDetail: res?.detail || null,
        prevOrdinal: opSnap.prevOrd,
        prevSpeaker: opSnap.prevSpeaker,
      });
      toast.success(`已将 #${_padOrd(opSnap.ordinal)} 归入「${opSnap.targetRole}」`);
    } catch (err) {
      toast.error(`归入角色失败：${err.message}`);
    } finally {
      state.segmentOpBusy = false;
      _syncSegmentOpButtons();
    }
  }

  function _setToolMode(mode) {
    state.markMode = mode === "mark";
    state.spanMode = mode === "span";
    if (state.markMode) {
      deck.setMarkMode?.(true);
    } else if (state.spanMode) {
      deck.setSpanMode?.(true);
    } else {
      deck.setMarkMode?.(false);
      deck.setSpanMode?.(false);
    }
  }

  function _validateExciseIntervals(seg, rawIntervals, effStart, effEnd) {
    const lo = Number(effStart);
    const hi = Number(effEnd);
    const activeDur = Math.max(0, hi - lo);
    if (!seg || !Number.isFinite(lo) || !Number.isFinite(hi) || activeDur <= 0) {
      return { ok: false, reason: "当前片段无有效音频区间，无法剪除" };
    }
    const cuts = [];
    let overlapTotal = 0;
    for (const pair of Array.isArray(rawIntervals) ? rawIntervals : []) {
      if (!Array.isArray(pair) || pair.length < 2) continue;
      let a = Number(pair[0]);
      let b = Number(pair[1]);
      if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
      if (a > b) [a, b] = [b, a];
      const ca = Math.max(lo, a);
      const cb = Math.min(hi, b);
      if (cb - ca >= 0.02 - 1e-9) {
        cuts.push([ca, cb]);
      }
    }
    cuts.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    const mergedCuts = [];
    for (const [a, b] of cuts) {
      if (mergedCuts.length && a <= mergedCuts[mergedCuts.length - 1][1] + 1e-9) {
        mergedCuts[mergedCuts.length - 1][1] = Math.max(mergedCuts[mergedCuts.length - 1][1], b);
      } else {
        mergedCuts.push([a, b]);
      }
    }
    for (const [a, b] of mergedCuts) {
      overlapTotal += b - a;
    }
    if (overlapTotal < 0.03 - 1e-6) {
      return { ok: false, reason: "选区未覆盖当前片段有效区间（至少需重叠 0.03 秒）" };
    }
    const kept = [];
    let cursor = lo;
    for (const [a, b] of mergedCuts) {
      if (a - cursor >= 0.02 - 1e-9) {
        kept.push([cursor, a]);
      }
      cursor = Math.max(cursor, b);
    }
    if (hi - cursor >= 0.02 - 1e-9) {
      kept.push([cursor, hi]);
    }
    const newDuration = kept.reduce((sum, [a, b]) => sum + (b - a), 0);
    if (newDuration < 0.20 - 1e-6) {
      return { ok: false, reason: "剪除后剩余音频不足 0.20 秒，无法剪除" };
    }
    const rev = _rev(seg);
    const rawExclusions = rev?.label === "partial" ? _getIntervals(rev) : [];
    if (rawExclusions.length > 0) {
      const coreDur = deck.duration > 0 ? deck.duration : _getSegmentCoreDuration(seg);
      const exclusions = mergeIntervals(rawExclusions, coreDur > 0 ? coreDur : Infinity);
      const projected = [];
      let offset = 0;
      for (const [kStart, kEnd] of kept) {
        for (const [a, b] of exclusions) {
          const left = Math.max(kStart, a);
          const right = Math.min(kEnd, b);
          if (right <= left) continue;
          const pLo = Math.max(0, offset + left - kStart);
          const pHi = Math.min(newDuration, offset + right - kStart);
          if (projected.length && pLo <= projected[projected.length - 1][1] + 1e-9) {
            projected[projected.length - 1][1] = Math.max(projected[projected.length - 1][1], pHi);
          } else {
            projected.push([pLo, pHi]);
          }
        }
        offset += kEnd - kStart;
      }
      const residual = projected
        .map(([a, b]) => [Number(a.toFixed(6)), Number(b.toFixed(6))])
        .filter(([a, b]) => b - a >= 0.01 - 1e-9);
      if (residual.length > 0 && !hasValidKeepSegment(newDuration, residual, 0, newDuration)) {
        const cleanTotal = computeKeepSegments(newDuration, residual, 0, newDuration).reduce(
          (sum, [a, b]) => sum + (b - a),
          0
        );
        return {
          ok: false,
          reason:
            cleanTotal < 0.01
              ? "剪除后剩余音频将全部落入混入污染区间，无法剪除"
              : `剪除后与现有混入区间冲突，剩余有效保留段不足 ${MIN_KEEP_SEGMENT_SEC.toFixed(2)} 秒，无法剪除`,
        };
      }
    }
    return { ok: true, reason: "" };
  }

  function _resolveSpanTargetSpeaker(seg) {
    if (!_hasMultiSpeakers()) return "";
    if (!_isNonSeedableSpeaker(state.activeSpeaker)) {
      return state.activeSpeaker;
    }
    const segSpk = String(seg?.speaker_label || "").trim();
    if (segSpk && segSpk !== "_minor_speakers") {
      return segSpk;
    }
    return "";
  }

  function _renderSpanBar() {
    const bar = container.querySelector("#wave-span-bar");
    if (!bar) return;
    const span = Array.isArray(deck.spanSelect) && deck.spanSelect.length >= 2 ? deck.spanSelect : null;
    const seg = _seg();
    if (!span || !seg) {
      bar.classList.add("is-hidden");
      return;
    }

    const sA = Number(span[0]);
    const sB = Number(span[1]);
    const spanDur = Math.max(0, sB - sA);
    bar.classList.remove("is-hidden");

    const infoEl = container.querySelector("#wave-span-info");
    if (infoEl) {
      infoEl.textContent = `选区 ${sA >= 0 ? "+" : ""}${sA.toFixed(2)}s ~ ${sB >= 0 ? "+" : ""}${sB.toFixed(2)}s（${spanDur.toFixed(2)}s）`;
    }

    const locked = _isInteractionLocked();
    const structEditable = _isBatchStructureEditable();
    const structHint = _structEditLockHint();
    const playBtn = container.querySelector("#btn-span-play");
    if (playBtn) playBtn.disabled = locked;

    const createBtn = container.querySelector("#btn-span-create");
    if (createBtn) {
      const hasMultiSpeakers = _hasMultiSpeakers();
      const targetSpeaker = _resolveSpanTargetSpeaker(seg);
      const hasCtx = Boolean(seg?.context?.available);
      const clipDur = deck.duration > 0 ? deck.duration : Number(seg?.duration || 0);
      const coreStart = Math.max(0, Number(seg?.context?.core_start) || 0);
      const stemDur = Number(seg?.context?.stem_duration);
      const ctxStart = Math.max(0, coreStart + sA);
      const ctxEnd = Number.isFinite(stemDur) && stemDur > 0 ? Math.min(stemDur, coreStart + sB) : coreStart + sB;
      const effSpanDur = hasCtx
        ? Math.max(0, ctxEnd - ctxStart)
        : Math.max(0, Math.min(sB, clipDur) - Math.max(sA, 0));
      const hasAudioSource = Boolean(hasCtx || (seg && (seg.path || seg.file || seg.audio_file) && clipDur > 0));
      const tooShort = effSpanDur < CREATE_SPAN_MIN_SEC - 1e-6;
      const tooLong = effSpanDur > CREATE_SPAN_MAX_SEC + 1e-6;
      const validDuration = !tooShort && !tooLong;
      const autoJumpOnCreate = Boolean(store.settings.auto_jump_on_create ?? true);

      if (hasMultiSpeakers) {
        if (targetSpeaker) {
          createBtn.textContent = `+ 收录到 ${targetSpeaker}`;
          const enabled = !locked && structEditable && hasAudioSource && validDuration;
          createBtn.disabled = !enabled;
          if (!structEditable) {
            createBtn.title = structHint;
          } else if (locked) {
            createBtn.title = "正在处理片段操作，请稍候";
          } else if (!hasAudioSource) {
            createBtn.title = "当前片段无可用音频源，无法收录为新句";
          } else if (tooShort) {
            createBtn.title = "选区时长需至少 0.20 秒才能收录为新句";
          } else if (tooLong) {
            createBtn.title = "圈选补录区间不能超过 60.0 秒，请缩小选区范围";
          } else {
            createBtn.title = autoJumpOnCreate
              ? `将圈选区间收录到「${targetSpeaker}」、自动跳至新句并后台识别台词`
              : `将圈选区间收录到「${targetSpeaker}」并后台识别台词`;
          }
        } else {
          createBtn.textContent = "+ 收录到当前角色";
          createBtn.disabled = true;
          createBtn.title = !structEditable ? structHint : "请先在上方切换到一个具体角色";
        }
      } else {
        createBtn.textContent = "+ 收录为新句";
        const enabled = !locked && structEditable && hasAudioSource && validDuration;
        createBtn.disabled = !enabled;
        if (!structEditable) {
          createBtn.title = structHint;
        } else if (locked) {
          createBtn.title = "正在处理片段操作，请稍候";
        } else if (!hasAudioSource) {
          createBtn.title = "当前片段无可用音频源，无法收录为新句";
        } else if (tooShort) {
          createBtn.title = "选区时长需至少 0.20 秒才能收录为新句";
        } else if (tooLong) {
          createBtn.title = "圈选补录区间不能超过 60.0 秒，请缩小选区范围";
        } else {
          createBtn.title = autoJumpOnCreate
            ? "将圈选区间收录为新句、自动跳至新句并后台识别台词"
            : "将圈选区间收录为新句并后台识别台词";
        }
      }
    }

    const exciseBtn = container.querySelector("#btn-span-excise");
    if (exciseBtn) {
      const effStart = deck.effectiveStart();
      const effEnd = deck.effectiveEnd();
      const exciseCheck = _validateExciseIntervals(seg, [[sA, sB]], effStart, effEnd);
      const canExcise = !locked && structEditable && exciseCheck.ok;
      exciseBtn.disabled = !canExcise;
      if (!structEditable) {
        exciseBtn.title = structHint;
      } else if (locked) {
        exciseBtn.title = "正在处理片段操作，请稍候";
      } else if (!exciseCheck.ok) {
        exciseBtn.title = exciseCheck.reason;
      } else {
        exciseBtn.title = "直接从当前片段中剪除该选区并无缝拼接为单句";
      }
    }
  }

  async function createSegmentFromSpan() {
    const seg = _seg();
    const span = Array.isArray(deck.spanSelect) && deck.spanSelect.length >= 2 ? deck.spanSelect : null;
    if (!seg || !span || !state.currentBatch || _isInteractionLocked()) return;
    if (!_isBatchStructureEditable()) {
      toast.warn(_structEditLockHint());
      return;
    }

    const sA = Number(span[0]);
    const sB = Number(span[1]);
    if (!Number.isFinite(sA) || !Number.isFinite(sB)) return;

    const hasCtx = Boolean(seg?.context?.available);
    const clipDur = deck.duration > 0 ? deck.duration : Number(seg?.duration || 0);
    const hasAudioSource = Boolean(hasCtx || (seg && (seg.path || seg.file || seg.audio_file) && clipDur > 0));
    if (!hasAudioSource) return;

    const relStart = hasCtx ? sA : Math.max(0, Math.min(clipDur, sA));
    const relEnd = hasCtx ? sB : Math.max(0, Math.min(clipDur, sB));
    const coreStart = Math.max(0, Number(seg?.context?.core_start) || 0);
    const stemDur = Number(seg?.context?.stem_duration);
    const ctxStart = Math.max(0, coreStart + relStart);
    const ctxEnd =
      Number.isFinite(stemDur) && stemDur > 0 ? Math.min(stemDur, coreStart + relEnd) : coreStart + relEnd;
    const effSpanDur = hasCtx ? Math.max(0, ctxEnd - ctxStart) : Math.max(0, relEnd - relStart);
    if (effSpanDur < CREATE_SPAN_MIN_SEC - 1e-6) {
      toast.warn("圈选补录区间时长需至少 0.20 秒");
      return;
    }
    if (effSpanDur > CREATE_SPAN_MAX_SEC + 1e-6) {
      toast.warn("圈选补录区间时长不能超过 60.0 秒，请缩小选区范围后再收录");
      return;
    }

    const hasMultiSpeakers = _hasMultiSpeakers();
    const targetSpeaker = _resolveSpanTargetSpeaker(seg);
    if (hasMultiSpeakers && !targetSpeaker) return;

    const opSnap = {
      batchId: state.currentBatch,
      anchorOrdinal: seg.ordinal,
      relStart: Number(relStart.toFixed(4)),
      relEnd: Number(relEnd.toFixed(4)),
      targetSpeaker,
      hasMultiSpeakers,
      prevOrd: seg.ordinal,
      prevSpeaker: state.activeSpeaker,
      prevFilter: state.filter,
      prevSearch: state.search,
      prevSeedMode: state.seedMode,
      savedPad: state.activeContextPad,
      savedCust: state.contextPadCustomized,
    };

    deck.cancelDrag?.();
    deck.pause();
    state.segmentOpBusy = true;
    _syncSegmentOpButtons();
    try {
      const saved = await flushPendingSave();
      if (!saved) return;
      if (!(await flushSeedSaves())) {
        toast.error("选种状态保存存在失败，已取消收录新句，请确认后重试");
        return;
      }
      const requestSaveSeq = state.reviewSaveSeq;
      const res = await api.post(`/api/batches/${encodeURIComponent(opSnap.batchId)}/segments/create`, {
        anchor_ordinal: opSnap.anchorOrdinal,
        rel_start: opSnap.relStart,
        rel_end: opSnap.relEnd,
        target_speaker: opSnap.targetSpeaker,
      });
      deck.clearSpanSelect(false);
      _renderSpanBar();
      const autoJump = Boolean(store.settings.auto_jump_on_create ?? true);
      const shouldJump = autoJump && res?.created_ordinal != null;
      const keepOrd = shouldJump
        ? res.created_ordinal
        : res?.anchor_ordinal != null
        ? res.anchor_ordinal
        : opSnap.anchorOrdinal;
      const createdSeg =
        res?.created_ordinal != null
          ? (res?.detail?.segments || []).find((s) => Number(s.ordinal) === Number(res.created_ordinal))
          : null;
      const createdPath = createdSeg ? createdSeg.path || createdSeg.file || createdSeg.audio_file || "" : "";
      if (res?.detail) {
        state.contextPadCustomized = opSnap.savedCust;
        _applyBatchDetail(res.detail, {
          keepSpeaker: true,
          keepOrdinal: keepOrd,
          preserveContextPad: shouldJump ? null : opSnap.savedPad,
          autoPlay: shouldJump,
          preserveUndo: true,
          ensureVisible: shouldJump,
          requestSaveSeq,
        });
        state.contextPadCustomized = opSnap.savedCust;
      }
      _pushBatchEditUndo({
        label: "收录新句",
        opId: res?.op_id ?? res?.undo_op_id ?? null,
        syncDetail: res?.detail || null,
        prevOrdinal: opSnap.prevOrd,
        prevSpeaker: opSnap.prevSpeaker,
        prevFilter: opSnap.prevFilter,
        prevSearch: opSnap.prevSearch,
        prevSeedMode: opSnap.prevSeedMode,
        prevContextPad: opSnap.savedPad,
        prevContextPadCustomized: opSnap.savedCust,
        affectedPaths: createdPath ? [createdPath] : [],
      });
      if (shouldJump && res?.detail) {
        _pushJumpBackUndo({
          targetOrdinal: res?.anchor_ordinal != null ? res.anchor_ordinal : opSnap.prevOrd,
          prevSpeaker: opSnap.prevSpeaker,
          prevFilter: opSnap.prevFilter,
          prevSearch: opSnap.prevSearch,
          prevSeedMode: opSnap.prevSeedMode,
          prevContextPad: opSnap.savedPad,
          prevContextPadCustomized: opSnap.savedCust,
        });
      }
      if (res?.created_ordinal != null) {
        const roleHint = opSnap.hasMultiSpeakers && opSnap.targetSpeaker ? `到「${opSnap.targetSpeaker}」` : "";
        const sttHint = Number(res?.stt_queued || 0) > 0 ? "，后台正在静默识别台词…" : "";
        toast.success(`已收录新句 #${_padOrd(res.created_ordinal)}${roleHint}${sttHint}`, 4200);
      } else {
        toast.success("已收录为新句", 3600);
      }
    } catch (err) {
      toast.error(`收录新句失败：${err.message}`);
    } finally {
      state.segmentOpBusy = false;
      _syncSegmentOpButtons();
    }
  }

  async function exciseSelectedSpan() {
    if (!Array.isArray(deck.spanSelect) || deck.spanSelect.length < 2) return;
    await exciseIntervals([[deck.spanSelect[0], deck.spanSelect[1]]]);
  }

  async function exciseIntervals(intervals) {
    const seg = _seg();
    if (!seg || !state.currentBatch || _isInteractionLocked()) return;
    if (!_isBatchStructureEditable()) {
      toast.warn(_structEditLockHint());
      return;
    }
    const clean = (Array.isArray(intervals) ? intervals : [])
      .filter((pair) => Array.isArray(pair) && pair.length >= 2)
      .map(([a, b]) => [Number(a), Number(b)])
      .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(b - a) >= 0.03 - 1e-6)
      .map(([a, b]) => (a <= b ? [Number(a.toFixed(4)), Number(b.toFixed(4))] : [Number(b.toFixed(4)), Number(a.toFixed(4))]));
    if (!clean.length) return;

    const effStart = deck.duration > 0 ? deck.effectiveStart() : Number(deck.leftDelta || 0);
    const effEnd =
      deck.duration > 0
        ? deck.effectiveEnd()
        : _getSegmentCoreDuration(seg) + Number(deck.rightDelta || 0);
    const exciseCheck = _validateExciseIntervals(seg, clean, effStart, effEnd);
    if (!exciseCheck.ok) {
      toast.warn(exciseCheck.reason);
      return;
    }

    const opSnap = {
      batchId: state.currentBatch,
      ordinal: seg.ordinal,
      intervals: clean,
      startAdjust: Number((deck.leftDelta || 0).toFixed(4)),
      endAdjust: Number((deck.rightDelta || 0).toFixed(4)),
      oldPath: seg.path || seg.file || seg.audio_file || "",
      segKey: _segSttKey(seg),
      prevOrd: seg.ordinal,
      prevSpeaker: state.activeSpeaker,
    };

    deck.cancelDrag?.();
    deck.pause();
    state.segmentOpBusy = true;
    _syncSegmentOpButtons();
    try {
      _cancelAutoEditStt(seg);
      _clearPendingEditSttState(seg);
      _deleteRecentSttForSeg(seg, opSnap.ordinal);
      const saved = await flushPendingSave();
      if (!saved) return;
      if (!(await flushSeedSaves())) {
        toast.error("选种状态保存存在失败，已取消剪除区间，请确认后重试");
        return;
      }
      const requestSaveSeq = state.reviewSaveSeq;
      const res = await api.post(`/api/batches/${encodeURIComponent(opSnap.batchId)}/segments/excise`, {
        ordinal: opSnap.ordinal,
        intervals: opSnap.intervals,
        start_adjust: opSnap.startAdjust,
        end_adjust: opSnap.endAdjust,
      });
      deck.clearSpanSelect(false);
      _renderSpanBar();
      const ver = Date.now();
      if (opSnap.oldPath) {
        state.mediaVersions.set(opSnap.oldPath, ver);
        deck.invalidateCache(opSnap.oldPath);
      }
      const keepOrd = res?.ordinal != null ? res.ordinal : opSnap.ordinal;
      let nextPath = "";
      if (res?.detail) {
        const nextSeg = (res.detail.segments || []).find((s) => Number(s.ordinal) === Number(keepOrd));
        nextPath = nextSeg ? nextSeg.path || nextSeg.file || nextSeg.audio_file || "" : "";
        if (nextPath && nextPath !== opSnap.oldPath) {
          state.mediaVersions.set(nextPath, ver);
          deck.invalidateCache(nextPath);
        }
        // Trust server-projected label & partial_intervals in res.detail verbatim
        _applyBatchDetail(res.detail, {
          keepSpeaker: true,
          keepOrdinal: keepOrd,
          autoPlay: true,
          preserveUndo: true,
          discardLocalDraft: true,
          requestSaveSeq,
        });
      }
      _pushBatchEditUndo({
        label: "剪除选区",
        opId: res?.op_id ?? res?.undo_op_id ?? null,
        syncDetail: res?.detail || null,
        prevOrdinal: opSnap.prevOrd,
        prevSpeaker: opSnap.prevSpeaker,
        affectedPaths: [opSnap.oldPath, nextPath].filter(Boolean),
      });
      const newDur = Number(res?.duration ?? _seg()?.duration ?? 0);
      const sttHint = Number(res?.stt_queued || 0) > 0 ? "，正在后台重新识别台词…" : "";
      toast.success(`已剪除所选区间并拼接（现长 ${newDur.toFixed(2)}s）${sttHint}`);
    } catch (err) {
      toast.error(`剪除区间失败：${err.message}`);
    } finally {
      state.segmentOpBusy = false;
      _syncSegmentOpButtons();
    }
  }

  return {
    splitCurrentSegment,
    mergeSelectedSegments,
    _ensureWaveCtxMenu,
    _isWaveCtxMenuOpen,
    _closeWaveCtxMenu,
    _handleWaveCtxPointerDown,
    _hasMultiSpeakers,
    _openWaveCtxMenu,
    _jumpToNeighbor,
    reassignNeighborToActiveSpeaker,
    _setToolMode,
    _validateExciseIntervals,
    _resolveSpanTargetSpeaker,
    _renderSpanBar,
    createSegmentFromSpan,
    exciseSelectedSpan,
    exciseIntervals,
  };
}
