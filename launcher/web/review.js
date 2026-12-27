/**
 * Voice Extractor Studio — Review & Export Mastering Deck (试听与导出)
 * - 60fps Virtualized Segment List (handles 3000+ clips smoothly)
 * - Speaker Capsule Bar (rename, merge, in-place seed selection & export)
 * - HiDPI WaveformDeck with click-to-seek, master-stem surrounding context expansion (up to ±30s),
 *   draggable boundary handles, one-click reset (0), partial contamination excision & keep-only preview
 * - Full keyboard workflow (Space, W/S/↑/↓, R, 0, 1-6, B, Ctrl+Z) with strict input focus guard
 * - Single-batch Dataset Export & Multi-Batch Corpus Merge Modal
 */

import { WaveformDeck, hasValidKeepSegment, mergeIntervals } from "./waveform.js";
import { buildReviewLayoutHtml } from "./review/template.js";
import { createVideoSyncController } from "./review/video_sync.js";
import { createExportPanelController, buildMsOptions } from "./review/export_panel.js";
import { createSegmentListController } from "./review/segment_list.js";
import { createDeckViewController } from "./review/deck_view.js";
import { createUndoController, segAudioIdentity as _segAudioIdentity } from "./review/undo_controller.js";
import { createSpeakerSeedController } from "./review/speaker_seed.js";
import { createSegmentOpsController } from "./review/segment_ops.js";
import { createPartialModalController } from "./review/partial_modal.js";
import { createLlmCorrectionController } from "./review/llm_modal.js";
import { createCorpusMergeController } from "./review/merge_modal.js";

const ROW_HEIGHT = 56;
const MAX_UNDO = 60;

const DECISIONS = [
  { key: "1", label: "correct", text: "目标", short: "目标" },
  { key: "2", label: "wrong", text: "非目标", short: "非目标" },
  { key: "3", label: "partial", text: "部分混入", short: "部分" },
  { key: "4", label: "singing", text: "歌声", short: "歌声" },
  { key: "5", label: "overlap", text: "重叠", short: "重叠" },
  { key: "6", label: "skip", text: "跳过", short: "跳过" },
];

const DECISION_MAP = Object.fromEntries(DECISIONS.map((d) => [d.label, d]));
const REJECT_LABELS = new Set(["wrong", "singing", "overlap", "skip"]);
const ALL_SPEAKERS_DEFECT_LABELS = new Set(["singing", "overlap", "skip"]);
const REMAINING_SPEAKER_KEY = "__remaining__";
const UNASSIGNED_SPEAKER_SENTINEL = Symbol("ve:unassigned_remaining");
const MIN_KEEP_SEGMENT_SEC = 0.35;
const BATCH_MODE_LABELS = Object.assign(Object.create(null), {
  zero_ref: "无参考",
  multi_target: "多角色",
  target_plus_all: "目标+全发现",
  single: "单角色",
  multi: "多角色",
  discover: "无参考",
  preprocess: "纯分离切句",
  stt_only: "纯台词识别",
  imported: "本地导入",
});

export function initReviewView(container, ctx) {
  const {
    api,
    bus,
    store,
    toast,
    modal,
    escapeHtml,
    basename,
    dirname,
    formatDuration,
    mediaUrl,
    mediaSliceUrl,
    videoSliceUrl,
    waveformUrl,
    updateSettings,
    switchView,
    getSttLanguages,
    openInstallModal,
  } = ctx;

  const INCOMPLETE_BATCH_EDIT_HINT = "该批次尚未完成提取或归档，仅支持只读审听与标注";
  const REGROUP_PENDING_HINT = "多集发现尚未完成全集人物重整，当前仅支持试听预览";

  let reviewSaveChain = Promise.resolve(true);
  let pendingReviewSaves = 0;
  let importingFolder = false;
  let pendingActionLock = 0;
  let sttTriggerBusy = false;
  let autoSttSeq = 0;
  let sttTerminalEventSeq = 0;
  let activateSyncRaf = 0;
  let activateSyncTimer = null;
  let closeActiveReviewModal = null;

  function _trackReviewModal(closeFn) {
    closeActiveReviewModal = closeFn;
    return () => {
      if (closeActiveReviewModal === closeFn) closeActiveReviewModal = null;
    };
  }

  function _closeActiveReviewModal() {
    const closeFn = closeActiveReviewModal;
    closeActiveReviewModal = null;
    if (typeof closeFn === "function") closeFn();
  }

  function _isReviewModalStale(modalBatch, modalDetailGen, closeFn = null) {
    if (state.currentBatch !== modalBatch) {
      closeFn?.();
      toast.warn("当前批次已切换，已取消旧弹窗提交");
      return true;
    }
    if (state.detailReqSeq !== modalDetailGen) {
      closeFn?.();
      toast.warn("当前批次数据已更新，已取消旧弹窗提交，请重试");
      return true;
    }
    return false;
  }

  function _clearActivateSync() {
    if (activateSyncRaf) {
      window.cancelAnimationFrame(activateSyncRaf);
      activateSyncRaf = 0;
    }
    if (activateSyncTimer !== null) {
      window.clearTimeout(activateSyncTimer);
      activateSyncTimer = null;
    }
  }

  const state = {
    batches: [],
    currentBatch: "",
    loadingBatch: null,
    loadedBatchSummarySig: "",
    detail: null, // { name, path, manifest, reviews, review_path, segments, speakers, cluster_summary, languages }
    reviews: {}, // map of str(ordinal) -> review entry
    seedOverrides: {}, // map of str(ordinal) -> boolean
    speakerFilterMode: "all", // "all" | "unassigned" | "speaker"
    selectedSpeakerName: "", // concrete speaker label when speakerFilterMode === "speaker" (may be "__remaining__")
    get activeSpeaker() {
      if (this.speakerFilterMode === "unassigned") return UNASSIGNED_SPEAKER_SENTINEL;
      if (this.speakerFilterMode === "speaker") return this.selectedSpeakerName;
      return "";
    },
    set activeSpeaker(value) {
      if (value === UNASSIGNED_SPEAKER_SENTINEL) {
        this.speakerFilterMode = "unassigned";
        this.selectedSpeakerName = "";
        return;
      }
      const str = String(value || "");
      if (!str) {
        this.speakerFilterMode = "all";
        this.selectedSpeakerName = "";
        return;
      }
      if (str === REMAINING_SPEAKER_KEY) {
        const hasRealNamedRemaining = (this.detail?.speakers || []).some(
          (s) => s && s.speaker_label === REMAINING_SPEAKER_KEY
        );
        if (hasRealNamedRemaining) {
          this.speakerFilterMode = "speaker";
          this.selectedSpeakerName = REMAINING_SPEAKER_KEY;
        } else {
          this.speakerFilterMode = "unassigned";
          this.selectedSpeakerName = "";
        }
        return;
      }
      this.speakerFilterMode = "speaker";
      this.selectedSpeakerName = str;
    },
    filter: "all", // all | unreviewed | correct | rejected | partial | borderline | seeds
    sort: "ordinal", // ordinal | suspicion | score_asc | score_desc | dur_asc
    seedMode: false,
    seedExportBusy: false,
    filterCounts: { all: 0, unreviewed: 0, correct: 0, rejected: 0, partial: 0, borderline: 0, seeds: 0 },
    search: "",
    filteredIndices: [], // array of indices into detail.segments
    currentSegIndex: -1, // index into detail.segments
    undoStack: [], // [{ kind: "review", snapshot: { [ordStr]: prevEntry|undefined }, segIndex } | { kind: "batch_edit", label, prevOrdinal, prevSpeaker, affectedPaths } | { kind: "seeds", prevIsSeed, prevOverrides, segIndex }]
    saving: false,
    saveTimer: null,
    exportBusy: false,
    exportSpeakerManual: false,
    exportLangManual: false,
    speed: 1.0,
    markMode: false,
    spanMode: false,
    contextPad: 0.8,
    contextPadCustomized: false,
    activeContextPad: 0.8,
    vScrollRaf: 0,
    selectedSegIndices: new Set(),
    lastAnchorSegIdx: -1,
    hoveredNeighborSegIdx: -1,
    segmentOpBusy: false,
    batchSwitching: false,
    videoPreviewEnabled: true,
    loadedVideoSrc: "",
    videoTimeOffset: 0,
    transcriptDirtyOrd: null,
    transcriptDraftOrd: null,
    transcriptDraftSeq: 0,
    transcriptSavedSeq: 0,
    inlineEditOrd: null,
    inlineEditRawVal: "",
    inlineEditInitialVal: "",
    inlineEditDraftVal: "",
    inlineEditIsPartial: false,
    inlineEditHadOverride: false,
    detailReqSeq: 0,
    reviewDirtySeq: 0,
    reviewSavedSeq: 0,
    reviewSaveSeq: 0,
    reviewRevision: null,
    dirtyReviewOrds: new Set(),
    dirtyReviewVersions: new Map(),
    seedSaveChain: Promise.resolve(true),
    recentSavedTranscripts: new Map(),
    manualTextVersions: new Map(),
    get pendingManualTextOrds() {
      return this.manualTextVersions;
    },
    recentSttByFile: new Map(),
    mediaVersions: new Map(),
    autoSttTimers: new Map(),
    pendingAutoSttJobs: new Map(),
    autoSttRequestDraftSeq: new Map(),
    autoSttPending: new Map(),
    sttStartPending: new Map(),
    sttTerminalSeqBySeg: new Map(),
    manualEditSeqBySeg: new Map(),
  };

  // ============================================================================
  // Build Static Layout
  // ============================================================================

  container.innerHTML = buildReviewLayoutHtml({
    incompleteHint: INCOMPLETE_BATCH_EDIT_HINT,
    regroupHint: REGROUP_PENDING_HINT,
    decisions: DECISIONS,
  });

  // ============================================================================
  // Initialize WaveformDeck and Review Controllers
  // ============================================================================

  const deck = new WaveformDeck(
    container.querySelector("#wave-canvas"),
    container.querySelector("#wave-loading"),
    {
      getMediaUrl: (p) => {
        const base = mediaUrl(p);
        const ver = state.mediaVersions.get(p);
        return ver ? `${base}&v=${ver}` : base;
      },
      getMediaSliceUrl: (p, start, end) =>
        typeof mediaSliceUrl === "function" ? mediaSliceUrl(p, start, end) : mediaUrl(p),
      fetchPeaks: (p, bins, start, end) => api.get(waveformUrl(p, bins, start, end)),
      onTimeUpdate: (cur, activeDur, meta) => {
        const curEl = container.querySelector("#wave-tc-cur");
        const durEl = container.querySelector("#wave-tc-dur");
        if (curEl) curEl.textContent = `${Number(cur || 0).toFixed(2)}s`;
        if (durEl) {
          const coreDur = Number(meta?.coreDuration ?? deck.duration ?? 0);
          const effDur = Number(activeDur || 0);
          if (coreDur > 0 && Math.abs(effDur - coreDur) > 0.01) {
            durEl.textContent = `${effDur.toFixed(2)}s (原 ${coreDur.toFixed(2)}s)`;
          } else {
            durEl.textContent = `${(coreDur > 0 ? coreDur : effDur).toFixed(2)}s`;
          }
        }
        _syncVideoTime(cur);
      },
      onMetaLoaded: ({ sampleRate, channels }) => {
        const srEl = container.querySelector("#wave-sr-info");
        if (srEl) {
          srEl.textContent = sampleRate > 0 ? `${sampleRate} Hz${channels ? ` · ${channels}ch` : ""}` : "";
        }
        _updateBoundaryReadout(deck.leftDelta, deck.rightDelta);
      },
      onPlayStateChange: (playing) => {
        const btn = container.querySelector("#tp-play");
        if (btn) {
          btn.innerHTML = playing
            ? `暂停 <span class="kbd" style="color:var(--accent-ink);background:rgba(0,0,0,0.12);border-color:rgba(0,0,0,0.2);">Space</span>`
            : `播放 <span class="kbd" style="color:var(--accent-ink);background:rgba(0,0,0,0.12);border-color:rgba(0,0,0,0.2);">Space</span>`;
        }
        _syncVideoPlayState(playing);
      },
      onSeek: (targetSec) => _syncVideoSeek(targetSec),
      onNeighborHover: (neighbor) => _handleNeighborHover(neighbor),
      onNeighborContextMenu: (neighbor, pos) => _openWaveCtxMenu(neighbor, pos),
      onSpanSelectChange: () => _renderSpanBar(),
      onBoundaryPreview: (leftDelta, rightDelta) => {
        _updateBoundaryReadout(leftDelta, rightDelta);
        if (Array.isArray(deck.spanSelect)) _renderSpanBar();
      },
      onBoundaryChange: (leftDelta, rightDelta) => _handleBoundaryChange(leftDelta, rightDelta),
      onIntervalsChange: (intervals) => _handleIntervalsChange(intervals),
      onMiddleSplit: () => splitCurrentSegment(),
      onError: (msg) => toast.warn(msg),
    }
  );

  const {
    getVideoEl: _getVideoEl,
    videoTargetTime: _videoTargetTime,
    syncVideoSource: _syncVideoSource,
    syncVideoPlayState: _syncVideoPlayState,
    syncVideoSeek: _syncVideoSeek,
    syncVideoTime: _syncVideoTime,
  } = createVideoSyncController({
    container,
    state,
    deck,
    getReview: _rev,
    mediaUrl,
    videoSliceUrl,
  });

  // 工厂会立即解构 deps。多个控制器共用的反向回调在调用时再取实例，避免循环初始化。
  const _pushUndo = (...args) => undoCtrl.pushUndo(...args);
  const _isEffectiveSeed = (seg) => speakerSeed._isEffectiveSeed(seg);
  const _updateSeedStats = () => speakerSeed._updateSeedStats();
  const _syncTrustMainButton = () => speakerSeed._syncTrustMainButton();

  const {
    syncExportSpeakerState: _syncExportSpeakerState,
    syncExportVideoState: _syncExportVideoState,
    syncExportEdgeControls: _syncExportEdgeControls,
    renderExportFooter: _renderExportFooter,
    runExportDataset,
    setExportProgress: _setExportProgress,
  } = createExportPanelController({
    container,
    state,
    store,
    api,
    toast,
    regroupPendingHint: REGROUP_PENDING_HINT,
    getReview: _rev,
    segSttKey: _segSttKey,
    isInteractionLocked: _isInteractionLocked,
    isRegroupPending: _isRegroupPending,
    isRemainingSpeakerActive: _isRemainingSpeakerActive,
    batchSpeakers: _batchSpeakers,
    activeSpeakerName: _activeSpeakerName,
    flushPendingSave,
    syncSegmentOpButtons: _syncSegmentOpButtons,
    updateSeedStats: _updateSeedStats,
  });

  const segmentList = createSegmentListController({
    container,
    state,
    store,
    deck,
    toast,
    escapeHtml,
    ROW_HEIGHT,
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
    _getSegmentCoreDuration: (seg) => _getSegmentCoreDuration(seg),
    _getEffectiveSegmentDuration: (seg) => _getEffectiveSegmentDuration(seg),
    _isInteractionLocked,
    _isRegroupPending,
    selectSegment: (...args) => selectSegment(...args),
    _segSttKey,
    _pushUndo,
    _cancelAutoEditStt,
    _clearPendingEditSttState,
    _markReviewDirty,
    _markManualTextDirty,
    _updateSeedStats,
    _syncSttButton,
    _syncTrustMainButton,
    _syncDecisionGridState: (...args) => _syncDecisionGridState(...args),
    _computeDeckNeighbors,
    scheduleSaveReviews,
  });
  const {
    matchesFilter: _matchesFilter,
    rebuildFiltered: _rebuildFiltered,
    getActiveInlineEditEl: _getActiveInlineEditEl,
    clearInlineEditState: _clearInlineEditState,
    syncCleanInlineEditFromSeg: _syncCleanInlineEditFromSeg,
    commitInlineEdit: _commitInlineEdit,
    cancelInlineEdit: _cancelInlineEdit,
    renderVirtualRows: _renderVirtualRows,
    scrollSegIntoView: _scrollSegIntoView,
  } = segmentList;

  const {
    formatPadValue: _formatPadValue,
    clearAllSpkSelectBlur: _clearAllSpkSelectBlur,
    releaseAllSpkSelectFocus: _releaseAllSpkSelectFocus,
    scheduleAllSpkSelectBlur: _scheduleAllSpkSelectBlur,
    renderFilterChips: _renderFilterChips,
    openAllSpkSelectPicker: _openAllSpkSelectPicker,
    handleAllSpkConfirmAction: _handleAllSpkConfirmAction,
    syncDecisionGridState: _syncDecisionGridState,
    renderDecisionGrid: _renderDecisionGrid,
    renderSpeakerStrip: _renderSpeakerStrip,
    syncSpeakerStripFade: _syncSpeakerStripFade,
    getSegmentCoreDuration: _getSegmentCoreDuration,
    getEffectiveSegmentDuration: _getEffectiveSegmentDuration,
    updateBoundaryReadout: _updateBoundaryReadout,
    setContextPad: _setContextPad,
    clearCurrentSelection: _clearCurrentSelection,
    syncSelectionToFiltered: _syncSelectionToFiltered,
    syncActiveSegmentView: _syncActiveSegmentView,
    selectSegment,
    renderDeck: _renderDeck,
    renderAll: _renderAll,
  } = createDeckViewController({
    container,
    state,
    store,
    deck,
    toast,
    escapeHtml,
    basename,
    formatDuration,
    decisions: DECISIONS,
    regroupPendingHint: REGROUP_PENDING_HINT,
    getSeg: _seg,
    getRev: _rev,
    getPendingReviewSaves: () => pendingReviewSaves,
    isInteractionLocked: _isInteractionLocked,
    isRegroupPending: _isRegroupPending,
    isBatchStructureEditable: _isBatchStructureEditable,
    getStructEditLockHint: _structEditLockHint,
    isSpeakerAttributionView: _isSpeakerAttributionView,
    hasConcreteSpeakerAttribution: _hasConcreteSpeakerAttribution,
    attributedActiveSpeakerInAllView: _attributedActiveSpeakerInAllView,
    concreteSpeakers: _concreteSpeakers,
    remainingSegments: _remainingSegments,
    isEffectiveSeed: _isEffectiveSeed,
    getIntervals: _getIntervals,
    computeDeckNeighbors: _computeDeckNeighbors,
    hasDraftPayload: _hasDraftPayload,
    isReviewDirty: _isReviewDirty,
    markReviewDirty: _markReviewDirty,
    pushUndo: _pushUndo,
    scheduleSaveReviews,
    saveReviewsNow,
    commitInlineEdit: _commitInlineEdit,
    setSaveIndicator: _setSaveIndicator,
    assignOrConfirmSpeakerInAllView,
    sttEditSignature: _sttEditSignature,
    cancelAutoEditStt: _cancelAutoEditStt,
    invalidateEditTextForSigChange: _invalidateEditTextForSigChange,
    clearPendingEditSttState: _clearPendingEditSttState,
    scheduleAutoEditStt: _scheduleAutoEditStt,
    scheduleAutoRawSttIfEmpty: _scheduleAutoRawSttIfEmpty,
    warnIfPartialTextCountMismatch: (...args) => _warnIfPartialTextCountMismatch(...args),
    rebuildFiltered: _rebuildFiltered,
    renderVirtualRows: _renderVirtualRows,
    scrollSegIntoView: _scrollSegIntoView,
    renderSpanBar: () => _renderSpanBar(),
    closeWaveCtxMenu: () => _closeWaveCtxMenu(),
    syncVideoSource: _syncVideoSource,
    syncSegmentOpButtons: _syncSegmentOpButtons,
    syncSpeakerActionButtons: _syncSpeakerActionButtons,
    syncTrustMainButton: _syncTrustMainButton,
    syncSttButton: _syncSttButton,
    syncLlmCorrectButton: () => llm.syncLlmCorrectButton(),
    renderSegmentLangPill: _renderSegmentLangPill,
    syncExportEdgeControls: _syncExportEdgeControls,
    syncExportVideoState: _syncExportVideoState,
    renderExportFooter: _renderExportFooter,
    renderMultiSelectBar: _renderMultiSelectBar,
  });

  // 撤销、人物调整和切句都会重载批次并同步说话人、筛选与选中状态。
  const batchEditDeps = {
    container,
    state,
    deck,
    api,
    toast,
    _isInteractionLocked,
    _isBatchStructureEditable,
    _structEditLockHint,
    _syncSegmentOpButtons,
    _seg,
    _isNonSeedableSpeaker,
    _setSpeakerFilter,
    _clearMultiSelection,
    _syncExportSpeakerState,
    _renderSpeakerStrip,
    _renderFilterChips,
    _renderDecisionGrid,
    _renderExportFooter,
    _rebuildFiltered,
    selectSegment,
    flushPendingSave,
    _applyBatchDetail,
  };

  const undoCtrl = createUndoController({
    ...batchEditDeps,
    REGROUP_PENDING_HINT,
    MAX_UNDO,
    _isRegroupPending,
    _restoreSpeakerFilterValue,
    _isValidActiveSpeaker,
    _syncSeedExportName: () => speakerSeed._syncSeedExportName(),
    _syncSelectionToFiltered,
    _updateSeedStats,
    flushSeedSaves: () => speakerSeed.flushSeedSaves(),
    _enqueueSeedSave: (options) => speakerSeed._enqueueSeedSave(options),
    _cancelInlineEdit,
    _markReviewDirty,
    _markManualTextDirty,
    saveReviewsNow,
    _clearAllAutoEditSttTimers,
    _segSttKey,
    _resolveSegSttKey,
    _cancelAutoEditStt,
    _clearPendingEditSttState,
    _deleteRecentSttForSeg,
    _sttEditSignature,
    _sttEditSigMatches,
    _hasSavedManualEditText,
    _scheduleAutoEditStt,
  });
  const {
    syncUndoButton: _syncUndoButton,
    syncStructureUndoStack: _syncStructureUndoStack,
    pushBatchEditUndo: _pushBatchEditUndo,
    pushJumpBackUndo: _pushJumpBackUndo,
    undoLast,
  } = undoCtrl;

  const speakerSeed = createSpeakerSeedController({
    ...batchEditDeps,
    modal,
    escapeHtml,
    REGROUP_PENDING_HINT,
    MAX_UNDO,
    _isRegroupPending,
    _acquireActionLock,
    _trackReviewModal,
    _isReviewModalStale,
    _batchSpeakers,
    _isAllSpeakersView,
    _isRemainingSpeakerActive,
    _activeSpeakerName,
    _isMinorSpeakerLabel,
    _segMatchesActiveSpeaker,
    _rev,
    _segAudioIdentity,
    _getEffectiveSegmentDuration,
    _normalizeReviewRevision,
    _markReviewDirty,
    saveReviewsNow,
    _pushUndo,
    _pushBatchEditUndo,
    _syncUndoButton,
    _syncSelectionToFiltered,
    _syncDecisionGridState,
    _clearCurrentSelection,
    stepSegment,
    _renderDeck,
  });
  const {
    hasPendingSeedSaves,
    _resetSeedSaveTracking,
    flushSeedSaves,
    _applyAutoSeedOrdinals,
    _syncSeedExportName,
    _isSeedBlockedLabel,
    _restoreAutoSeedIfNeeded,
    trustMainOutput,
    renameActiveSpeaker,
    mergeActiveSpeaker,
    exitSeedMode,
    toggleSeedMode,
    setCurrentSeed,
    resetScopedSeedsToAuto,
    exportSelectedSeeds,
  } = speakerSeed;

  const {
    splitCurrentSegment,
    mergeSelectedSegments,
    _isWaveCtxMenuOpen,
    _closeWaveCtxMenu,
    _handleWaveCtxPointerDown,
    _openWaveCtxMenu,
    _setToolMode,
    _renderSpanBar,
    createSegmentFromSpan,
    exciseSelectedSpan,
  } = createSegmentOpsController({
    ...batchEditDeps,
    store,
    escapeHtml,
    MIN_KEEP_SEGMENT_SEC,
    _rev,
    _getSegmentCoreDuration,
    _getIntervals,
    _padOrd,
    _selectedSegmentsSpeakerConflict,
    _renderMultiSelectBar,
    flushSeedSaves,
    _pushBatchEditUndo,
    _pushJumpBackUndo,
    _segMatchesActiveSpeaker,
    _isRemainingSegment,
    _syncSeedExportName,
    _segSttKey,
    _cancelAutoEditStt,
    _clearPendingEditSttState,
    _deleteRecentSttForSeg,
  });

  const {
    segEffectiveBounds: _segEffectiveBounds,
    warnIfPartialTextCountMismatch: _warnIfPartialTextCountMismatch,
    openPartialModal: _openPartialModal,
  } = createPartialModalController({
    state,
    deck,
    toast,
    modal,
    escapeHtml,
    getIntervals: _getIntervals,
    trackReviewModal: _trackReviewModal,
    isReviewModalStale: _isReviewModalStale,
    isInteractionLocked: _isInteractionLocked,
    isSpeakerAttributionView: _isSpeakerAttributionView,
    isSeedBlockedLabel: _isSeedBlockedLabel,
    setToolMode: _setToolMode,
    pushUndo: _pushUndo,
    sttEditSignature: _sttEditSignature,
    sttEditSigMatches: _sttEditSigMatches,
    restoreAutoSeedIfNeeded: _restoreAutoSeedIfNeeded,
    markReviewDirty: _markReviewDirty,
    segSttKey: _segSttKey,
    clearManualTranscriptTracking: _clearManualTranscriptTracking,
    scheduleAutoEditStt: _scheduleAutoEditStt,
    cancelAutoEditStt: _cancelAutoEditStt,
    clearPendingEditSttState: _clearPendingEditSttState,
    markManualTextDirty: _markManualTextDirty,
    rebuildFiltered: _rebuildFiltered,
    renderDeck: _renderDeck,
    updateSeedStats: _updateSeedStats,
    scheduleSaveReviews,
  });

  const llm = createLlmCorrectionController({
    container,
    state,
    api,
    store,
    toast,
    modal,
    escapeHtml,
    switchView,
    REGROUP_PENDING_HINT,
    MAX_UNDO,
    _isInteractionLocked,
    _isRegroupPending,
    _acquireActionLock,
    _trackReviewModal,
    _isReviewModalStale,
    _seg,
    _rev,
    _activeSpeakerName,
    _isSegTranscriptEmpty,
    _getActiveInlineEditEl,
    _syncCleanInlineEditFromSeg,
    _segSttKey,
    _sttOrdKey,
    _cancelAutoEditStt,
    _clearPendingEditSttState,
    _deleteRecentSttForSeg,
    flushPendingSave,
    scheduleSaveReviews,
    saveReviewsNow,
    _mergeServerDetailWithLocalDirty,
    _normalizeReviewRevision,
    _markReviewDirty,
    _segAudioIdentity,
    _syncUndoButton,
    _rebuildFiltered,
    _renderVirtualRows,
    _renderDeck,
  });
  const { openLlmCorrectionModal } = llm;

  const { openCorpusMergeModal } = createCorpusMergeController({
    container,
    state,
    store,
    api,
    toast,
    modal,
    escapeHtml,
    batchModeLabels: BATCH_MODE_LABELS,
    regroupPendingHint: REGROUP_PENDING_HINT,
    isMinorSpeakerLabel: _isMinorSpeakerLabel,
    buildMsOptions,
    isInteractionLocked: _isInteractionLocked,
    acquireActionLock: _acquireActionLock,
    flushPendingSave,
    syncSegmentOpButtons: _syncSegmentOpButtons,
    setExportProgress: _setExportProgress,
  });

  // ============================================================================
  // Data Helpers & Persistence
  // ============================================================================

  function _seg(idx = state.currentSegIndex) {
    if (!state.detail || idx < 0 || idx >= state.detail.segments.length) return null;
    return state.detail.segments[idx];
  }

  function _rev(seg) {
    if (!seg) return null;
    return state.reviews[String(seg.ordinal)] || null;
  }

  function _batchSpeakers() {
    return (state.detail?.speakers || []).filter((s) => s && s.speaker_label);
  }

  function _setSpeakerFilter(mode, name = "") {
    if (mode === "unassigned") {
      state.speakerFilterMode = "unassigned";
      state.selectedSpeakerName = "";
    } else if (mode === "speaker" && name) {
      state.speakerFilterMode = "speaker";
      state.selectedSpeakerName = String(name);
    } else {
      state.speakerFilterMode = "all";
      state.selectedSpeakerName = "";
    }
  }

  function _activeSpeakerName(speaker = state.activeSpeaker) {
    return typeof speaker === "string" ? speaker : "";
  }

  function _isMinorSpeakerLabel(label, kind = "") {
    return (
      !label ||
      label === UNASSIGNED_SPEAKER_SENTINEL ||
      label === "_minor_speakers" ||
      kind === "minor" ||
      kind === "remaining"
    );
  }

  function _isRemainingSegment(seg) {
    return Boolean(
      seg &&
        !String(seg.speaker_label || "").trim() &&
        (seg.view === "remaining" || seg.speaker_kind === "remaining")
    );
  }

  function _remainingSegments(segs = state.detail?.segments) {
    return (Array.isArray(segs) ? segs : []).filter(_isRemainingSegment);
  }

  function _isRemainingSpeakerActive(speaker = state.activeSpeaker) {
    return speaker === UNASSIGNED_SPEAKER_SENTINEL;
  }

  function _isNonSeedableSpeaker(speaker = state.activeSpeaker) {
    return !speaker || speaker === "_minor_speakers" || speaker === UNASSIGNED_SPEAKER_SENTINEL;
  }

  function _segMatchesActiveSpeaker(seg, activeSpeaker = state.activeSpeaker) {
    if (!activeSpeaker) return true;
    if (activeSpeaker === UNASSIGNED_SPEAKER_SENTINEL) return _isRemainingSegment(seg);
    return seg.speaker_label === activeSpeaker;
  }

  function _isValidActiveSpeaker(speaker, detail = state.detail) {
    if (!speaker) return false;
    const speakers = (detail?.speakers || []).filter((s) => s && s.speaker_label);
    if (speaker === UNASSIGNED_SPEAKER_SENTINEL) {
      return speakers.length > 0 && _remainingSegments(detail?.segments).length > 0;
    }
    return speakers.some((s) => s.speaker_label === speaker);
  }

  function _restoreSpeakerFilterValue(prevSpeaker, detail = state.detail) {
    if (prevSpeaker === UNASSIGNED_SPEAKER_SENTINEL) {
      if (!detail || _isValidActiveSpeaker(UNASSIGNED_SPEAKER_SENTINEL, detail)) {
        _setSpeakerFilter("unassigned", "");
      } else {
        _setSpeakerFilter("all", "");
      }
      return;
    }
    if (typeof prevSpeaker === "string" && prevSpeaker) {
      if (!detail || _isValidActiveSpeaker(prevSpeaker, detail)) {
        _setSpeakerFilter("speaker", prevSpeaker);
      } else {
        _setSpeakerFilter("all", "");
      }
      return;
    }
    _setSpeakerFilter("all", "");
  }

  function _concreteSpeakers() {
    return _batchSpeakers().filter((s) => !_isMinorSpeakerLabel(s.speaker_label, s.kind));
  }

  function _isAllSpeakersView() {
    return _batchSpeakers().length > 0 && state.speakerFilterMode === "all";
  }

  function _isSpeakerAttributionView() {
    return (
      _batchSpeakers().length > 0 &&
      (state.speakerFilterMode === "all" || state.speakerFilterMode === "unassigned")
    );
  }

  function _hasConcreteSpeakerAttribution(seg, rev = _rev(seg)) {
    return Boolean(
      seg &&
        !_isMinorSpeakerLabel(seg.speaker_label, seg.speaker_kind) &&
        rev?.label !== "wrong" &&
        String(seg.speaker_label || "").trim()
    );
  }

  function _confirmedSpeakerInAllView(seg, rev = _rev(seg)) {
    if (seg && rev?.label === "correct" && !_isMinorSpeakerLabel(seg.speaker_label, seg.speaker_kind)) {
      return String(seg.speaker_label).trim();
    }
    return "";
  }

  function _attributedActiveSpeakerInAllView(seg, rev = _rev(seg)) {
    if ((rev?.label === "correct" || rev?.label === "partial") && _hasConcreteSpeakerAttribution(seg, rev)) {
      return String(seg.speaker_label).trim();
    }
    return "";
  }

  function _hasDraftPayload(entry) {
    if (!entry || typeof entry !== "object") return false;
    if (entry.label) return true;
    if (entry.boundary_adjust && typeof entry.boundary_adjust === "object") {
      const l = Math.abs(Number(entry.boundary_adjust.left_delta) || 0);
      const r = Math.abs(Number(entry.boundary_adjust.right_delta) || 0);
      if (l > 1e-4 || r > 1e-4) return true;
    }
    if (entry.revised_text !== undefined && entry.revised_text !== null) {
      return true;
    }
    if (entry.notes !== undefined && entry.notes !== null && String(entry.notes).trim() !== "") {
      return true;
    }
    return false;
  }

  function _padOrd(ord) {
    return String(ord).padStart(3, "0");
  }

  function _isInteractionLocked() {
    return Boolean(
      state.segmentOpBusy ||
        state.batchSwitching ||
        state.exportBusy ||
        state.seedExportBusy ||
        pendingActionLock > 0
    );
  }

  function _acquireActionLock() {
    let released = false;
    pendingActionLock += 1;
    _syncSegmentOpButtons();
    return () => {
      if (released) return;
      released = true;
      pendingActionLock = Math.max(0, pendingActionLock - 1);
      _syncSegmentOpButtons();
    };
  }

  function _isRegroupPending() {
    return Boolean(state.detail && state.detail.regroup_pending === true);
  }

  function _isBatchStructureEditable() {
    return Boolean(state.detail && state.detail.batch_completed !== false && !_isRegroupPending());
  }

  function _structEditLockHint() {
    return _isRegroupPending() ? REGROUP_PENDING_HINT : INCOMPLETE_BATCH_EDIT_HINT;
  }

  function _normalizeReviewRevision(raw) {
    if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) {
      return raw;
    }
    return null;
  }

  function _isReviewConflictError(err) {
    if (!err || Number(err.status) !== 409) return false;
    const code = err.code || err.data?.code || err.payload?.code || "";
    return code === "review_conflict";
  }

  function _markReviewDirty(ords = null) {
    state.reviewDirtySeq += 1;
    const seq = state.reviewDirtySeq;
    if (ords !== null && ords !== undefined) {
      const list = Array.isArray(ords) || ords instanceof Set ? ords : [ords];
      for (const rawOrd of list) {
        const ordNum = Number(rawOrd);
        if (!Number.isFinite(ordNum)) continue;
        const prev = state.dirtyReviewVersions.get(ordNum) || 0;
        if (seq >= prev) {
          state.dirtyReviewVersions.set(ordNum, seq);
        }
        state.dirtyReviewOrds.add(ordNum);
      }
    }
    return seq;
  }

  function _clearDirtyReviewOrdsUpTo(snapshotDirtySeq) {
    for (const [ord, ver] of [...state.dirtyReviewVersions.entries()]) {
      if (ver <= snapshotDirtySeq) {
        state.dirtyReviewVersions.delete(ord);
        state.dirtyReviewOrds.delete(ord);
      }
    }
    if (state.reviewSavedSeq >= state.reviewDirtySeq) {
      for (const ord of [...state.dirtyReviewOrds]) {
        if (!state.dirtyReviewVersions.has(ord)) {
          state.dirtyReviewOrds.delete(ord);
        }
      }
    }
  }

  function _clearAllDirtyReviewOrds() {
    state.dirtyReviewVersions.clear();
    state.dirtyReviewOrds.clear();
  }

  function _markManualTextDirty(ord, dirtySeq = state.reviewDirtySeq) {
    const ordNum = Number(ord);
    if (!Number.isFinite(ordNum)) return;
    const prev = state.manualTextVersions.get(ordNum) || 0;
    if (dirtySeq >= prev) {
      state.manualTextVersions.set(ordNum, dirtySeq);
    }
  }

  function _isReviewDirty() {
    return (
      state.reviewDirtySeq > state.reviewSavedSeq ||
      state.manualTextVersions.size > 0 ||
      state.dirtyReviewOrds.size > 0
    );
  }

  function _syncSpeakerActionButtons() {
    const locked = _isInteractionLocked();
    const regroupPending = _isRegroupPending();
    const structEditable = _isBatchStructureEditable();
    const lockHint = _structEditLockHint();
    const renameBtn = container.querySelector("#spk-rename-btn");
    const mergeBtn = container.querySelector("#spk-merge-btn");
    const seedsBtn = container.querySelector("#spk-seeds-btn");
    const isMinorActive = _activeSpeakerName() === "_minor_speakers";
    const isRemainingActive = _isRemainingSpeakerActive();
    if (renameBtn) {
      renameBtn.disabled = locked || !structEditable || isMinorActive || isRemainingActive;
      renameBtn.title = !structEditable && state.detail ? lockHint : "重命名当前人物";
    }
    if (mergeBtn) {
      mergeBtn.disabled = locked || !structEditable || isRemainingActive;
      mergeBtn.title = !structEditable && state.detail ? lockHint : "将当前人物合并到其他人物";
    }
    if (seedsBtn) {
      seedsBtn.disabled = locked || regroupPending || isRemainingActive;
      seedsBtn.title = regroupPending ? REGROUP_PENDING_HINT : "";
    }
  }

  function _selectedSegmentsSpeakerConflict(indices = state.selectedSegIndices) {
    const segs = state.detail?.segments || [];
    const namedSpeakers = new Set();
    let hasUnassigned = false;
    for (const idx of indices) {
      const seg = segs[idx];
      if (!seg) continue;
      const label = String(seg.speaker_label || "").trim();
      if (
        !label ||
        label === "_excluded" ||
        label === "其他人物" ||
        _isMinorSpeakerLabel(label, seg.speaker_kind)
      ) {
        hasUnassigned = true;
        continue;
      }
      namedSpeakers.add(label);
    }
    if (namedSpeakers.size > 1) return "不能跨不同人物合并片段";
    if (namedSpeakers.size > 0 && hasUnassigned) {
      return "不能将具名人物片段与未归属散句直接合并，请先改归人物";
    }
    return "";
  }

  function _selectedSegmentsCrossSpeakers(indices = state.selectedSegIndices) {
    return Boolean(_selectedSegmentsSpeakerConflict(indices));
  }

  function _syncSegmentOpButtons() {
    const locked = _isInteractionLocked();
    const regroupPending = _isRegroupPending();
    const structEditable = _isBatchStructureEditable();
    const structHint = _structEditLockHint();
    deck.setInteractionLocked(locked);
    const incompletePill = container.querySelector("#rev-incomplete-pill");
    if (incompletePill) {
      const showIncomplete = Boolean(state.detail && (regroupPending || state.detail.batch_completed === false));
      incompletePill.classList.toggle("is-hidden", !showIncomplete);
      incompletePill.textContent = regroupPending ? "重整待完成 · 仅试听预览" : "未完成批次 · 结构编辑已锁定";
      incompletePill.title = structHint;
    }
    const curSeg = _seg();
    const curRev = _rev(curSeg);
    const adj = curRev?.boundary_adjust && typeof curRev.boundary_adjust === "object" ? curRev.boundary_adjust : null;
    const hasBounds = Boolean(
      curSeg &&
        ((adj && (Math.abs(Number(adj.left_delta || 0)) > 1e-4 || Math.abs(Number(adj.right_delta || 0)) > 1e-4)) ||
          Math.abs(deck.leftDelta || 0) > 1e-4 ||
          Math.abs(deck.rightDelta || 0) > 1e-4)
    );
    const hasPartial = Boolean(curSeg && curRev?.label === "partial" && _getIntervals(curRev).length > 0);

    const batchSel = container.querySelector("#rev-batch-sel");
    if (batchSel) batchSel.disabled = locked;
    const refreshBtn = container.querySelector("#rev-refresh-btn");
    if (refreshBtn) refreshBtn.disabled = locked;
    const mergeCorpusBtn = container.querySelector("#rev-merge-corpus-btn");
    if (mergeCorpusBtn) mergeCorpusBtn.disabled = locked;
    const prevBtn = container.querySelector("#tp-prev");
    if (prevBtn) prevBtn.disabled = locked;
    const nextBtn = container.querySelector("#tp-next");
    if (nextBtn) nextBtn.disabled = locked;
    const resetBoundsBtn = container.querySelector("#tp-reset-bounds");
    if (resetBoundsBtn) {
      resetBoundsBtn.disabled = locked || regroupPending || !hasBounds;
      resetBoundsBtn.title = regroupPending ? REGROUP_PENDING_HINT : "";
    }
    const clearPartialBtn = container.querySelector("#tp-clear-partial");
    if (clearPartialBtn) {
      clearPartialBtn.disabled = locked || regroupPending || !hasPartial;
      clearPartialBtn.title = regroupPending ? REGROUP_PENDING_HINT : "";
    }

    const mergeBtn = container.querySelector("#rev-merge-segs-btn");
    if (mergeBtn) {
      const mergeConflict = _selectedSegmentsSpeakerConflict();
      mergeBtn.disabled = locked || !structEditable || state.selectedSegIndices.size < 2 || Boolean(mergeConflict);
      mergeBtn.title = !structEditable && state.detail ? structHint : mergeConflict;
    }
    const allSpkSel = container.querySelector("#rev-allspk-select");
    if (allSpkSel) {
      const hasSelectable = _concreteSpeakers().length > 0 || _hasConcreteSpeakerAttribution(curSeg);
      allSpkSel.disabled = locked || !structEditable || !hasSelectable;
      allSpkSel.title = !structEditable && state.detail ? structHint : "";
    }
    container
      .querySelectorAll("#rev-decision-grid button[data-label], #rev-decision-grid button[data-seed-action], #rev-decision-grid button[data-allspk-confirm]")
      .forEach((btn) => {
        btn.disabled = locked || regroupPending;
        if (regroupPending) btn.title = REGROUP_PENDING_HINT;
      });
    container.querySelectorAll("#rev-decision-grid button[data-allspk-pick]").forEach((btn) => {
      btn.disabled = locked || !structEditable;
      btn.title = !structEditable && state.detail ? structHint : "按 2 或点击展开人物下拉框";
    });
    const inlineEditEl = _getActiveInlineEditEl();
    if (inlineEditEl) {
      if (regroupPending) {
        _cancelInlineEdit();
      } else {
        inlineEditEl.readOnly = locked;
        inlineEditEl.setAttribute("aria-busy", locked ? "true" : "false");
      }
    }
    const saveReviewBtn = container.querySelector("#exp-save-review-btn");
    if (saveReviewBtn) {
      saveReviewBtn.disabled = locked || regroupPending || !state.currentBatch;
      saveReviewBtn.title = regroupPending ? REGROUP_PENDING_HINT : "立即保存当前审听标注 (Ctrl+S)";
    }
    const expRunBtn = container.querySelector("#exp-run-btn");
    if (expRunBtn) {
      expRunBtn.disabled = locked || state.exportBusy || regroupPending;
      expRunBtn.title = regroupPending ? REGROUP_PENDING_HINT : "";
    }
    const seedResetBtn = container.querySelector("#seed-reset-auto-btn");
    if (seedResetBtn) {
      seedResetBtn.disabled = locked || regroupPending;
      seedResetBtn.title = regroupPending ? REGROUP_PENDING_HINT : "";
    }
    const seedExportBtn = container.querySelector("#seed-run-export-btn");
    if (seedExportBtn) {
      seedExportBtn.disabled = state.seedExportBusy || locked || regroupPending;
      seedExportBtn.title = regroupPending ? REGROUP_PENDING_HINT : "";
    }
    _syncSpeakerActionButtons();
    _syncUndoButton();
    llm.syncLlmCorrectButton();
    _syncTrustMainButton();
    _syncSttButton();
    _renderSpanBar();
  }

  function _clearMultiSelection({ render = true } = {}) {
    if (state.selectedSegIndices.size === 0) return;
    state.selectedSegIndices.clear();
    _renderMultiSelectBar();
    if (render) _renderVirtualRows();
  }

  function _renderMultiSelectBar() {
    const bar = container.querySelector("#rev-multiselect-bar");
    if (!bar) return;
    const count = state.selectedSegIndices.size;
    bar.classList.toggle("is-hidden", count < 2);
    const countEl = container.querySelector("#rev-multiselect-count");
    if (countEl) countEl.textContent = `已选 ${count} 段`;
    const modeEl = container.querySelector("#rev-multiselect-mode");
    if (modeEl) {
      const mergeMode = store.settings.merge_audio_mode === "concat" ? "concat" : "timeline";
      modeEl.textContent = mergeMode === "concat" ? "直接拼接" : "时间轴跨度";
    }
    _syncSegmentOpButtons();
  }

  function _computeDeckNeighbors(seg) {
    if (!seg || !seg.context?.available || !seg.context.stem_path || !state.detail?.segments) {
      return [];
    }
    const stemPath = seg.context.stem_path;
    const coreStart = Number(seg.context.core_start);
    const coreEnd = Number(seg.context.core_end);
    if (!Number.isFinite(coreStart) || !Number.isFinite(coreEnd) || coreEnd <= coreStart) {
      return [];
    }
    const stemDur = Math.max(coreEnd, Number(seg.context.stem_duration) || coreEnd);
    const pad = Math.max(0, Number(state.activeContextPad) || 0);
    const leftPad = Math.min(pad, Math.max(0, coreStart));
    const rightPad = Math.min(pad, Math.max(0, stemDur - coreEnd));
    const winStart = coreStart - leftPad;
    const winEnd = coreEnd + rightPad;
    const neighbors = [];
    const segs = state.detail.segments;
    for (let i = 0; i < segs.length; i++) {
      const other = segs[i];
      if (!other || other.ordinal === seg.ordinal) continue;
      if (!other.context?.available || other.context.stem_path !== stemPath) continue;
      const rawStart = Number(other.context.core_start);
      const rawEnd = Number(other.context.core_end);
      if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd) || rawEnd <= rawStart) continue;
      const otherStemDur = Math.max(rawEnd, Number(other.context.stem_duration) || stemDur);
      const otherRev = _rev(other);
      const otherAdj =
        otherRev?.boundary_adjust && typeof otherRev.boundary_adjust === "object"
          ? otherRev.boundary_adjust
          : null;
      const oLeftDelta = Number(otherAdj?.left_delta || 0);
      const oRightDelta = Number(otherAdj?.right_delta || 0);
      const oStart = Math.max(0, Math.min(otherStemDur - 0.05, rawStart + oLeftDelta));
      const oEnd = Math.max(oStart + 0.05, Math.min(otherStemDur, rawEnd + oRightDelta));
      if (oEnd <= winStart + 1e-4 || oStart >= winEnd - 1e-4) continue;
      const sameSpk = seg.speaker_label
        ? other.speaker_label === seg.speaker_label
        : !other.speaker_label;
      neighbors.push({
        ordinal: other.ordinal,
        segIdx: i,
        start: Number((oStart - coreStart).toFixed(4)),
        end: Number((oEnd - coreStart).toFixed(4)),
        isAdjusted: Math.abs(oLeftDelta) > 1e-4 || Math.abs(oRightDelta) > 1e-4,
        speaker_label: other.speaker_label || "",
        isSameSpeaker: sameSpk,
        text: _displayText(other),
        duration: _getEffectiveSegmentDuration(other),
      });
    }
    return neighbors;
  }

  function _handleNeighborHover(neighbor) {
    if (neighbor && Number.isInteger(neighbor.segIdx)) {
      state.hoveredNeighborSegIdx = neighbor.segIdx;
      const pos = state.filteredIndices.indexOf(neighbor.segIdx);
      if (pos >= 0) {
        const viewport = container.querySelector("#rev-vlist-viewport");
        if (viewport) {
          const top = pos * ROW_HEIGHT;
          const bottom = top + ROW_HEIGHT;
          const isVisible = top >= viewport.scrollTop && bottom <= viewport.scrollTop + viewport.clientHeight;
          if (!isVisible) {
            _scrollSegIntoView(neighbor.segIdx);
          }
        }
      }
      _renderVirtualRows();
    } else if (state.hoveredNeighborSegIdx !== -1) {
      state.hoveredNeighborSegIdx = -1;
      // Only clear highlight; never jump scrollTop back
      container.querySelectorAll("#rev-vlist-spacer .vlist-row.is-neighbor-hover").forEach((el) => {
        el.classList.remove("is-neighbor-hover");
      });
    }
  }

  function _displayText(seg) {
    const r = _rev(seg);
    if (r?.label === "partial" && r.partial_text !== undefined && r.partial_text !== null && r.partial_text !== "") {
      return String(r.partial_text);
    }
    if (r && r.revised_text !== undefined && r.revised_text !== null) {
      return String(r.revised_text);
    }
    return String(seg.text || seg.raw_text || "");
  }

  function _getIntervals(review) {
    if (!review || review.label !== "partial") return [];
    if (Array.isArray(review.partial_intervals) && review.partial_intervals.length) {
      return review.partial_intervals;
    }
    if (review.partial_end > (review.partial_start || 0)) {
      return [[Number(review.partial_start || 0), Number(review.partial_end)]];
    }
    return [];
  }

  function _formatLanguageDisplay(rawCode) {
    const code = String(rawCode || "").trim().toLowerCase();
    if (!code || code === "auto") return null;
    const langs = typeof getSttLanguages === "function" ? getSttLanguages(store.bootstrap) : [];
    const matched = langs.find((item) => item && item.code === code);
    const short = code.toUpperCase();
    return {
      code,
      short,
      label: matched?.label || short,
    };
  }

  function _resolveSegmentLanguage(seg, rev = _rev(seg)) {
    if (!seg || typeof seg !== "object") return "";
    const curSig = _sttEditSignature(rev);
    if (
      rev &&
      typeof rev === "object" &&
      curSig &&
      rev.language &&
      rev.language_sig &&
      _sttEditSigMatches(curSig, rev.language_sig)
    ) {
      return String(rev.language).trim();
    }
    return String(seg.row?.language || seg.row?.language_code || seg.language || "").trim();
  }

  function _renderSegmentLangPill(seg, rev = _rev(seg)) {
    const langPill = container.querySelector("#rev-lang-pill");
    if (!langPill) return;
    const langInfo = _formatLanguageDisplay(_resolveSegmentLanguage(seg, rev));
    if (langInfo) {
      langPill.textContent = langInfo.short;
      langPill.title = `识别语种：${langInfo.label}`;
      langPill.classList.remove("is-hidden");
    } else {
      langPill.textContent = "";
      langPill.title = "";
      langPill.classList.add("is-hidden");
    }
  }

  function _setSaveIndicator(mode, text) {
    const el = container.querySelector("#rev-save-status");
    if (!el) return;
    el.className = `save-indicator ${mode ? `is-${mode}` : ""}`;
    el.textContent = text;
  }

  function scheduleSaveReviews(delayMs = 350) {
    if (_isRegroupPending()) return;
    if (state.saveTimer) clearTimeout(state.saveTimer);
    _setSaveIndicator("saving", "保存中…");
    state.saveTimer = window.setTimeout(() => {
      state.saveTimer = null;
      saveReviewsNow(true);
    }, delayMs);
  }

  function _mergeServerDetailWithLocalDirty(
    latestDetail,
    { keepSpeaker = true, keepOrdinal = null, preserveUndo = true, preserveSelection = true } = {}
  ) {
    if (!latestDetail || typeof latestDetail !== "object") {
      return {
        mergedReviews: JSON.parse(JSON.stringify(state.reviews || {})),
        hasLocalDirty: _isReviewDirty(),
        droppedCount: 0,
      };
    }
    const baseReviews =
      state.detail?.reviews && typeof state.detail.reviews === "object" ? state.detail.reviews : {};
    const localReviews = state.reviews && typeof state.reviews === "object" ? state.reviews : {};
    const serverReviews =
      latestDetail.reviews && typeof latestDetail.reviews === "object"
        ? JSON.parse(JSON.stringify(latestDetail.reviews))
        : {};
    const mergedReviews = JSON.parse(JSON.stringify(serverReviews));

    const nextSegments = Array.isArray(latestDetail.segments)
      ? latestDetail.segments
      : Array.isArray(state.detail?.segments)
      ? state.detail.segments
      : [];
    const nextSpeakers = Array.isArray(latestDetail.speakers)
      ? latestDetail.speakers
      : Array.isArray(state.detail?.speakers)
      ? state.detail.speakers
      : [];
    const liveSegByOrd = new Map();
    for (const s of nextSegments) {
      if (s && s.ordinal != null) {
        liveSegByOrd.set(Number(s.ordinal), s);
      }
    }

    const inlineEl = _getActiveInlineEditEl();
    const activeInlineOrd =
      state.inlineEditOrd !== null && Number.isFinite(Number(state.inlineEditOrd))
        ? Number(state.inlineEditOrd)
        : null;
    const hasOpenInlineEdit = activeInlineOrd !== null;
    const activeInlineVal = inlineEl ? inlineEl.value : state.inlineEditDraftVal;
    const hasDirtyInlineEdit = Boolean(
      hasOpenInlineEdit && activeInlineVal !== state.inlineEditInitialVal
    );

    const localDirtyOrds = new Set();
    for (const ord of state.dirtyReviewOrds) {
      const n = Number(ord);
      if (Number.isFinite(n)) localDirtyOrds.add(n);
    }
    for (const ord of state.dirtyReviewVersions.keys()) {
      const n = Number(ord);
      if (Number.isFinite(n)) localDirtyOrds.add(n);
    }
    for (const ord of state.manualTextVersions.keys()) {
      const n = Number(ord);
      if (Number.isFinite(n)) localDirtyOrds.add(n);
    }
    if (state.transcriptDirtyOrd !== null && state.transcriptDirtyOrd !== undefined) {
      const n = Number(state.transcriptDirtyOrd);
      if (Number.isFinite(n)) localDirtyOrds.add(n);
    }
    if (
      state.transcriptDraftSeq > state.transcriptSavedSeq &&
      state.transcriptDraftOrd !== null &&
      state.transcriptDraftOrd !== undefined
    ) {
      const n = Number(state.transcriptDraftOrd);
      if (Number.isFinite(n)) localDirtyOrds.add(n);
    }

    let droppedCount = 0;
    let appliedLocalCount = 0;
    for (const ordNum of localDirtyOrds) {
      const key = String(ordNum);
      const liveSeg = liveSegByOrd.get(ordNum);
      const hasLocal = Object.prototype.hasOwnProperty.call(localReviews, key);
      const localEntry =
        hasLocal && localReviews[key] && typeof localReviews[key] === "object"
          ? JSON.parse(JSON.stringify(localReviews[key]))
          : undefined;

      if (!liveSeg) {
        state.dirtyReviewOrds.delete(ordNum);
        state.dirtyReviewVersions.delete(ordNum);
        state.manualTextVersions.delete(ordNum);
        droppedCount += 1;
        continue;
      }

      if (localEntry === undefined) {
        delete mergedReviews[key];
        appliedLocalCount += 1;
        continue;
      }

      if (localEntry.filename && liveSeg.filename && localEntry.filename !== liveSeg.filename) {
        state.dirtyReviewOrds.delete(ordNum);
        state.dirtyReviewVersions.delete(ordNum);
        state.manualTextVersions.delete(ordNum);
        droppedCount += 1;
        continue;
      }

      if (!localEntry.filename && liveSeg.filename) {
        localEntry.filename = liveSeg.filename;
      }
      localEntry.ordinal = liveSeg.ordinal;

      // Field-level 3-way preservation: if local did not edit text, keep server's latest LLM / auto-STT text
      const baseEntry =
        baseReviews[key] && typeof baseReviews[key] === "object" ? baseReviews[key] : null;
      const srvEntry =
        serverReviews[key] && typeof serverReviews[key] === "object" ? serverReviews[key] : null;
      const hasLocalManualText =
        (hasDirtyInlineEdit && ordNum === activeInlineOrd) ||
        state.manualTextVersions.has(ordNum) ||
        (state.transcriptDirtyOrd !== null && Number(state.transcriptDirtyOrd) === ordNum) ||
        (state.transcriptDraftSeq > state.transcriptSavedSeq &&
          state.transcriptDraftOrd !== null &&
          Number(state.transcriptDraftOrd) === ordNum);

      if (!hasLocalManualText && srvEntry) {
        const localEditSig = _sttEditSignature(localEntry);
        const sameEditSig = _sttEditSigMatches(localEditSig, _sttEditSignature(srvEntry));
        if (sameEditSig && localEditSig) {
          if (srvEntry.language && srvEntry.language_sig && _sttEditSigMatches(localEditSig, srvEntry.language_sig)) {
            localEntry.language = srvEntry.language;
            localEntry.language_sig = srvEntry.language_sig;
          }
          if (srvEntry.stt_edit_sig && _sttEditSigMatches(localEditSig, srvEntry.stt_edit_sig)) {
            localEntry.stt_edit_sig = srvEntry.stt_edit_sig;
          }
        }
        if (localEntry.label === "partial") {
          if (
            srvEntry.label === "partial" &&
            localEntry.partial_text === baseEntry?.partial_text &&
            srvEntry.partial_text !== baseEntry?.partial_text &&
            sameEditSig
          ) {
            if (srvEntry.partial_text !== undefined) {
              localEntry.partial_text = srvEntry.partial_text;
            }
            if (srvEntry.partial_stt_auto) {
              localEntry.partial_stt_auto = true;
            } else {
              delete localEntry.partial_stt_auto;
            }
            if (Array.isArray(srvEntry.partial_texts)) {
              localEntry.partial_texts = JSON.parse(JSON.stringify(srvEntry.partial_texts));
            } else {
              delete localEntry.partial_texts;
            }
          }
        } else if (
          localEntry.revised_text === baseEntry?.revised_text &&
          srvEntry.revised_text !== baseEntry?.revised_text &&
          (!srvEntry.boundary_stt_auto || sameEditSig)
        ) {
          if (srvEntry.revised_text !== undefined) {
            localEntry.revised_text = srvEntry.revised_text;
            if (srvEntry.boundary_stt_auto) {
              localEntry.boundary_stt_auto = true;
            } else {
              delete localEntry.boundary_stt_auto;
            }
          } else {
            delete localEntry.revised_text;
            delete localEntry.boundary_stt_auto;
            if (!localEditSig) delete localEntry.stt_edit_sig;
          }
        }
      }

      if (_isSeedBlockedLabel(localEntry.label) && state.seedOverrides[key] !== true) {
        if (liveSeg.seed_auto === true) liveSeg._seedAutoBeforeWrong = true;
        if (Object.prototype.hasOwnProperty.call(liveSeg, "seed_auto")) liveSeg.seed_auto = false;
        liveSeg.is_seed = false;
      }

      mergedReviews[key] = localEntry;
      appliedLocalCount += 1;
    }

    if (hasDirtyInlineEdit && !localDirtyOrds.has(activeInlineOrd) && liveSegByOrd.has(activeInlineOrd)) {
      const key = String(activeInlineOrd);
      const localEntry =
        Object.prototype.hasOwnProperty.call(localReviews, key) &&
        localReviews[key] &&
        typeof localReviews[key] === "object"
          ? localReviews[key]
          : null;
      const srvEntry =
        mergedReviews[key] && typeof mergedReviews[key] === "object" ? mergedReviews[key] : null;
      const liveSeg = liveSegByOrd.get(activeInlineOrd);
      const sameFile = !localEntry?.filename || !liveSeg?.filename || localEntry.filename === liveSeg.filename;
      if (sameFile && srvEntry) {
        const nextEntry = JSON.parse(JSON.stringify(srvEntry));
        const isPartial = (localEntry?.label ?? srvEntry.label) === "partial";
        if (isPartial) {
          if (localEntry && Object.prototype.hasOwnProperty.call(localEntry, "partial_text")) {
            nextEntry.partial_text = localEntry.partial_text;
          } else {
            delete nextEntry.partial_text;
          }
          if (localEntry && Array.isArray(localEntry.partial_texts)) {
            nextEntry.partial_texts = JSON.parse(JSON.stringify(localEntry.partial_texts));
          } else {
            delete nextEntry.partial_texts;
          }
          if (localEntry?.partial_stt_auto) {
            nextEntry.partial_stt_auto = true;
          } else {
            delete nextEntry.partial_stt_auto;
          }
        } else {
          if (localEntry && Object.prototype.hasOwnProperty.call(localEntry, "revised_text")) {
            nextEntry.revised_text = localEntry.revised_text;
          } else {
            delete nextEntry.revised_text;
          }
          if (localEntry?.boundary_stt_auto) {
            nextEntry.boundary_stt_auto = true;
          } else {
            delete nextEntry.boundary_stt_auto;
          }
        }
        const resolvedEntry = _hasDraftPayload(nextEntry) ? nextEntry : undefined;
        if (JSON.stringify(resolvedEntry ?? null) !== JSON.stringify(srvEntry ?? null)) {
          if (resolvedEntry === undefined) {
            delete mergedReviews[key];
          } else {
            mergedReviews[key] = resolvedEntry;
          }
          _markReviewDirty(activeInlineOrd);
          appliedLocalCount += 1;
        }
      }
    }

    const prevSegsBeforeMerge = Array.isArray(state.detail?.segments) ? state.detail.segments : [];
    const prevSelectedOrdinals = new Set();
    let prevAnchorOrdinal = null;
    if (preserveSelection) {
      for (const idx of state.selectedSegIndices) {
        const s = prevSegsBeforeMerge[idx];
        if (s && s.ordinal != null) prevSelectedOrdinals.add(Number(s.ordinal));
      }
      if (state.lastAnchorSegIdx >= 0 && prevSegsBeforeMerge[state.lastAnchorSegIdx]?.ordinal != null) {
        prevAnchorOrdinal = Number(prevSegsBeforeMerge[state.lastAnchorSegIdx].ordinal);
      }
    }

    const prevSegIdx = state.currentSegIndex;
    const curSegBefore = _seg();
    const prevOrdBefore =
      curSegBefore && curSegBefore.ordinal != null ? Number(curSegBefore.ordinal) : null;
    const prevAudioPath = curSegBefore
      ? String(curSegBefore.path || curSegBefore.file || curSegBefore.audio_file || "")
      : "";
    const prevRelPath = curSegBefore ? String(curSegBefore.relative || "") : "";
    const targetKeepOrd = keepOrdinal ?? (curSegBefore ? curSegBefore.ordinal : null);

    // Keep state.detail.reviews as the true server baseline until merged local edits are confirmed saved
    const syncedDetail = {
      ...(state.detail && typeof state.detail === "object" ? state.detail : {}),
      ...latestDetail,
      segments: nextSegments,
      speakers: nextSpeakers,
      reviews: serverReviews,
    };

    state.detailReqSeq += 1;
    state.detail = syncedDetail;
    state.reviews = mergedReviews;
    _reconcileSttTrackingOnDetail(prevSegsBeforeMerge, nextSegments, state.currentBatch);
    const prevInlineSeg = hasOpenInlineEdit
      ? prevSegsBeforeMerge.find((s) => Number(s.ordinal) === activeInlineOrd) || null
      : null;
    const nextInlineSeg = hasOpenInlineEdit ? liveSegByOrd.get(activeInlineOrd) || null : null;
    const inlineSameSeg = Boolean(
      nextInlineSeg &&
        (!prevInlineSeg?.filename || !nextInlineSeg.filename || prevInlineSeg.filename === nextInlineSeg.filename)
    );
    if (hasOpenInlineEdit && !hasDirtyInlineEdit && inlineSameSeg) {
      _syncCleanInlineEditFromSeg(nextInlineSeg);
    } else if (hasOpenInlineEdit && !inlineSameSeg) {
      _clearInlineEditState();
    }
    if (Object.prototype.hasOwnProperty.call(latestDetail, "review_revision")) {
      state.reviewRevision = _normalizeReviewRevision(latestDetail.review_revision);
    }
    if (
      latestDetail.seed_overrides &&
      typeof latestDetail.seed_overrides === "object" &&
      !hasPendingSeedSaves()
    ) {
      state.seedOverrides = JSON.parse(JSON.stringify(latestDetail.seed_overrides));
    } else if (hasPendingSeedSaves() && Array.isArray(syncedDetail.segments)) {
      for (const s of syncedDetail.segments) {
        const k = String(s.ordinal);
        if (Object.prototype.hasOwnProperty.call(state.seedOverrides, k)) {
          s.is_seed = Boolean(state.seedOverrides[k]);
        }
      }
    }
    if (latestDetail.regroup_pending === true) {
      state.seedMode = false;
      if (state.filter === "seeds") state.filter = "all";
      if (state.markMode) _setToolMode(null);
    }

    const prevSpeakerBeforeSync = state.activeSpeaker;
    if (!keepSpeaker || !_isValidActiveSpeaker(state.activeSpeaker, syncedDetail)) {
      _setSpeakerFilter("all", "");
    }
    const speakerUnchanged = prevSpeakerBeforeSync === state.activeSpeaker;
    const nextSegs = syncedDetail.segments || [];
    state.selectedSegIndices.clear();
    state.lastAnchorSegIdx = -1;
    if (preserveSelection && speakerUnchanged && (prevSelectedOrdinals.size > 0 || prevAnchorOrdinal !== null)) {
      const ordToIdx = new Map();
      for (let i = 0; i < nextSegs.length; i++) {
        if (nextSegs[i]?.ordinal != null) ordToIdx.set(Number(nextSegs[i].ordinal), i);
      }
      for (const ord of prevSelectedOrdinals) {
        const mapped = ordToIdx.get(ord);
        if (mapped !== undefined && (!state.activeSpeaker || _segMatchesActiveSpeaker(nextSegs[mapped]))) {
          state.selectedSegIndices.add(mapped);
        }
      }
      if (
        prevAnchorOrdinal !== null &&
        (prevSelectedOrdinals.size === 0 || state.selectedSegIndices.size > 0) &&
        ordToIdx.has(prevAnchorOrdinal)
      ) {
        const mappedAnchor = ordToIdx.get(prevAnchorOrdinal);
        if (!state.activeSpeaker || _segMatchesActiveSpeaker(nextSegs[mappedAnchor])) {
          state.lastAnchorSegIdx = mappedAnchor;
        }
      }
    }
    if (!preserveUndo) {
      state.undoStack = [];
    } else {
      _syncStructureUndoStack(latestDetail);
    }

    _syncExportSpeakerState({ preserveManual: speakerUnchanged });
    _renderSpeakerStrip();
    _renderFilterChips();
    _renderExportFooter();
    _renderMultiSelectBar();
    _rebuildFiltered(true);

    let nextIdx = -1;
    if (targetKeepOrd != null) {
      nextIdx = nextSegs.findIndex((s) => Number(s.ordinal) === Number(targetKeepOrd));
    }
    if (nextIdx >= 0 && state.filteredIndices.includes(nextIdx)) {
      state.currentSegIndex = nextIdx;
    } else if (
      state.filteredIndices.length > 0 &&
      !state.filteredIndices.includes(state.currentSegIndex)
    ) {
      state.currentSegIndex = state.filteredIndices[0];
    } else if (!state.filteredIndices.length) {
      state.currentSegIndex = -1;
    }

    const curSegAfter = _seg();
    const nextOrdAfter =
      curSegAfter && curSegAfter.ordinal != null ? Number(curSegAfter.ordinal) : null;
    const nextAudioPath = curSegAfter
      ? String(curSegAfter.path || curSegAfter.file || curSegAfter.audio_file || "")
      : "";
    const nextRelPath = curSegAfter ? String(curSegAfter.relative || "") : "";
    const selectionChanged =
      state.currentSegIndex !== prevSegIdx ||
      nextOrdAfter !== prevOrdBefore ||
      nextAudioPath !== prevAudioPath ||
      nextRelPath !== prevRelPath;
    const deckOutOfSync = Boolean(
      curSegAfter && nextAudioPath && deck.path && String(deck.path) !== nextAudioPath
    );
    const keepFocusedTranscript = Boolean(
      state.inlineEditOrd !== null &&
        inlineSameSeg &&
        !selectionChanged
    );
    if (state.inlineEditOrd !== null && !keepFocusedTranscript) {
      _clearInlineEditState();
    }
    if (!curSegAfter) {
      _syncActiveSegmentView(-1, { autoPlay: false, resetTranscriptDirty: true });
    } else if (selectionChanged || deckOutOfSync) {
      _syncActiveSegmentView(state.currentSegIndex, {
        autoPlay: false,
        keepFocusedTranscript,
        resetTranscriptDirty: selectionChanged,
      });
    } else {
      if (!keepFocusedTranscript) {
        _renderDeck();
      } else {
        _renderVirtualRows();
        _syncSegmentOpButtons();
      }
      const revAfter = _rev(curSegAfter) || {};
      const adjAfter =
        revAfter.boundary_adjust && typeof revAfter.boundary_adjust === "object"
          ? revAfter.boundary_adjust
          : {};
      deck.setBoundaryDeltas?.(Number(adjAfter.left_delta || 0), Number(adjAfter.right_delta || 0));
      deck.setIntervals?.(_getIntervals(revAfter));
      _renderSpanBar();
    }

    return {
      mergedReviews,
      hasLocalDirty:
        appliedLocalCount > 0 || state.dirtyReviewOrds.size > 0 || state.manualTextVersions.size > 0,
      droppedCount,
    };
  }

  async function saveReviewsNow(silent = false, { commitInline = false } = {}) {
    if (commitInline && state.inlineEditOrd !== null) {
      _commitInlineEdit({ scheduleSave: false });
    }
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = null;
    }
    const batchName = state.currentBatch;
    if (!batchName) return false;
    if (_isRegroupPending()) {
      if (!silent) toast.warn(REGROUP_PENDING_HINT);
      return false;
    }
    const enqueuedDirtySeq = state.reviewDirtySeq;
    pendingReviewSaves += 1;
    state.saving = true;
    _setSaveIndicator("saving", "保存中…");
    const run = async () => {
      try {
        if (state.currentBatch !== batchName) {
          return false;
        }
        if (
          silent &&
          enqueuedDirtySeq > 0 &&
          state.reviewSavedSeq >= state.reviewDirtySeq &&
          state.manualTextVersions.size === 0 &&
          state.dirtyReviewOrds.size === 0 &&
          state.transcriptSavedSeq >= state.transcriptDraftSeq
        ) {
          if (!state.saveTimer && pendingReviewSaves <= 1 && !_isReviewDirty()) {
            _setSaveIndicator("saved", "已自动保存");
          }
          return true;
        }

        for (let attempt = 0; attempt < 2; attempt++) {
          if (state.currentBatch !== batchName) {
            return false;
          }
          const payloadReviews = JSON.parse(JSON.stringify(state.reviews || {}));
          const snapshotDirtySeq = state.reviewDirtySeq;
          const snapshotDraftSeq = state.transcriptDraftSeq;
          const manualTextOrdinals = [];
          for (const [ord, ver] of state.manualTextVersions.entries()) {
            if (ver <= snapshotDirtySeq) {
              manualTextOrdinals.push(ord);
            }
          }
          const savedOrdRaw = state.transcriptDraftOrd ?? state.transcriptDirtyOrd;
          let savedTranscriptSnapshot = null;
          if (savedOrdRaw !== null && savedOrdRaw !== undefined) {
            const savedOrd = Number(savedOrdRaw);
            const savedKey = String(savedOrdRaw);
            const savedRev = payloadReviews[savedKey];
            if (Number.isFinite(savedOrd) && savedRev && typeof savedRev === "object") {
              const seg = (state.detail?.segments || []).find((s) => Number(s.ordinal) === savedOrd);
              const savedFilename = String(savedRev.filename || seg?.filename || "");
              const field = savedRev.label === "partial" ? "partial_text" : "revised_text";
              if (
                Object.prototype.hasOwnProperty.call(savedRev, field) &&
                savedRev[field] !== undefined &&
                savedRev[field] !== null
              ) {
                savedTranscriptSnapshot = {
                  ordinal: savedOrd,
                  filename: savedFilename,
                  field,
                  value: savedRev[field],
                };
              }
            }
          }

          const postBody = {
            reviews: payloadReviews,
            manual_text_ordinals: manualTextOrdinals,
          };
          if (state.reviewRevision !== null) {
            postBody.base_revision = state.reviewRevision;
          }

          try {
            const res = await api.post(`/api/batches/${encodeURIComponent(batchName)}/review`, postBody);
            if (state.currentBatch === batchName) {
              if (res && typeof res === "object" && Object.prototype.hasOwnProperty.call(res, "review_revision")) {
                state.reviewRevision = _normalizeReviewRevision(res.review_revision);
              }
              state.reviewSavedSeq = Math.max(state.reviewSavedSeq, snapshotDirtySeq);
              state.transcriptSavedSeq = Math.max(state.transcriptSavedSeq, snapshotDraftSeq);
              for (const [ord, ver] of [...state.manualTextVersions.entries()]) {
                if (ver <= snapshotDirtySeq) {
                  state.manualTextVersions.delete(ord);
                }
              }
              _clearDirtyReviewOrdsUpTo(snapshotDirtySeq);
              if (state.transcriptDraftSeq === state.transcriptSavedSeq) {
                state.transcriptDirtyOrd = null;
                state.transcriptDraftOrd = null;
              }
              if (state.detail) {
                state.detail.reviews = JSON.parse(JSON.stringify(payloadReviews));
              }
              if (Array.isArray(res?.auto_seed_ordinals)) {
                _applyAutoSeedOrdinals(res.auto_seed_ordinals);
              }
              state.reviewSaveSeq += 1;
              if (savedTranscriptSnapshot) {
                const recentKey = `${savedTranscriptSnapshot.ordinal}\0${savedTranscriptSnapshot.filename}`;
                if (state.recentSavedTranscripts.has(recentKey)) {
                  state.recentSavedTranscripts.delete(recentKey);
                }
                state.recentSavedTranscripts.set(recentKey, {
                  ordinal: savedTranscriptSnapshot.ordinal,
                  filename: savedTranscriptSnapshot.filename,
                  field: savedTranscriptSnapshot.field,
                  value: savedTranscriptSnapshot.value,
                  saveSeq: state.reviewSaveSeq,
                });
                while (state.recentSavedTranscripts.size > 64) {
                  const oldestKey = state.recentSavedTranscripts.keys().next().value;
                  if (oldestKey === undefined) break;
                  state.recentSavedTranscripts.delete(oldestKey);
                }
              }
              if (!state.saveTimer && pendingReviewSaves <= 1 && !_isReviewDirty()) {
                _setSaveIndicator("saved", "已自动保存");
              }
            }
            if (!silent) toast.success("标注已保存");
            return true;
          } catch (err) {
            if (_isReviewConflictError(err)) {
              if (attempt === 0 && state.currentBatch === batchName) {
                const latestDetail = await api.get(`/api/batches/${encodeURIComponent(batchName)}`);
                if (state.currentBatch !== batchName) {
                  return false;
                }
                const mergeInfo = _mergeServerDetailWithLocalDirty(latestDetail, {
                  keepSpeaker: true,
                  keepOrdinal: _seg()?.ordinal ?? null,
                  preserveUndo: true,
                  preserveSelection: true,
                });
                if (!Object.prototype.hasOwnProperty.call(latestDetail || {}, "review_revision")) {
                  const errRev = _normalizeReviewRevision(
                    err.review_revision ?? err.payload?.review_revision ?? err.data?.review_revision
                  );
                  if (errRev !== null) {
                    state.reviewRevision = errRev;
                  }
                }
                if (mergeInfo.droppedCount > 0) {
                  toast.warn(`有 ${mergeInfo.droppedCount} 句的序号已在后台变更，已保留服务端最新片段`, 4200);
                }
                if (_isRegroupPending()) {
                  _setSaveIndicator("error", "重整待完成");
                  toast.warn(REGROUP_PENDING_HINT);
                  return false;
                }
                continue;
              }
              if (state.currentBatch === batchName) {
                _setSaveIndicator("error", "保存冲突");
              }
              toast.error("标注保存冲突：后台仍在修改该批次，已保留本地未保存修改，请稍后重试保存", 6000);
              return false;
            }
            throw err;
          }
        }
        return false;
      } catch (err) {
        if (state.currentBatch === batchName) {
          _setSaveIndicator("error", "保存失败");
        }
        toast.error(`保存标注失败：${err.message}`);
        return false;
      } finally {
        pendingReviewSaves = Math.max(0, pendingReviewSaves - 1);
        state.saving = pendingReviewSaves > 0;
      }
    };
    const next = reviewSaveChain.catch(() => false).then(run);
    reviewSaveChain = next;
    return next;
  }

  async function flushPendingSave({ commitInline = true } = {}) {
    if (commitInline && state.inlineEditOrd !== null) {
      _commitInlineEdit({ scheduleSave: false });
    }
    if (!state.currentBatch) return true;
    if (state.saveTimer) {
      return await saveReviewsNow(true, { commitInline });
    }
    if (pendingReviewSaves > 0) {
      let ok = false;
      try {
        ok = await reviewSaveChain;
      } catch {
        ok = false;
      }
      if (!ok) return false;
      if (state.saveTimer) {
        return await saveReviewsNow(true, { commitInline });
      }
    }
    if (_isReviewDirty()) {
      return await saveReviewsNow(true, { commitInline });
    }
    return true;
  }

  // ============================================================================
  // Batch Loading & Speaker Capsule Bar
  // ============================================================================

  function _batchSummarySignature(batch) {
    if (!batch || typeof batch !== "object") return "";
    return JSON.stringify({
      name: batch.name || "",
      mtime: batch.mtime ?? null,
      mode: batch.mode || "",
      accepted_count: batch.accepted_count ?? null,
      speaker_count: batch.speaker_count ?? null,
      incomplete: Boolean(batch.incomplete),
      regroup_pending: Boolean(batch.regroup_pending),
      reviewed_count: batch.reviewed_count ?? null,
      exportable_reviewed_count: batch.exportable_reviewed_count ?? null,
      accepted_reviewable_count: batch.accepted_reviewable_count ?? null,
      has_review: Boolean(batch.has_review),
      exportable_count: batch.exportable_count ?? null,
      speakers: Array.isArray(batch.speakers) ? batch.speakers : null,
    });
  }

  async function loadBatches(
    preferredName = "",
    preloadedBatches = null,
    { forceReload = false, preserveCurrentState = false } = {}
  ) {
    if (Array.isArray(preloadedBatches)) {
      state.batches = preloadedBatches;
    } else {
      try {
        state.batches = await api.get("/api/batches");
      } catch (err) {
        toast.error(`加载批次列表失败：${err.message}`);
        return;
      }
    }
    const sel = container.querySelector("#rev-batch-sel");
    if (!state.batches.length) {
      _closeActiveReviewModal();
      sel.innerHTML = `<option value="">暂无批次</option><option value="__import__">+ 导入本地音频目录…</option>`;
      sel.value = "";
      state.currentBatch = "";
      state.loadedBatchSummarySig = "";
      state.detail = null;
      state.reviews = {};
      state.seedOverrides = {};
      _setSpeakerFilter("all", "");
      state.undoStack = [];
      state.seedMode = false;
      if (state.filter === "seeds") state.filter = "all";
      state.filterCounts = { all: 0, unreviewed: 0, correct: 0, rejected: 0, partial: 0, borderline: 0, seeds: 0 };
      state.filteredIndices = [];
      state.currentSegIndex = -1;
      state.selectedSegIndices.clear();
      state.lastAnchorSegIdx = -1;
      state.hoveredNeighborSegIdx = -1;
      state.transcriptDirtyOrd = null;
      state.transcriptDraftOrd = null;
      _clearInlineEditState();
      state.transcriptSavedSeq = state.transcriptDraftSeq;
      state.reviewSavedSeq = state.reviewDirtySeq;
      state.reviewRevision = null;
      _clearAllDirtyReviewOrds();
      state.detailReqSeq += 1;
      state.recentSavedTranscripts.clear();
      state.manualTextVersions.clear();
      _resetSeedSaveTracking();
      _clearAllAutoEditSttTimers({ clearTracking: true });
      state.exportSpeakerManual = false;
      state.exportLangManual = false;
      const spkInputEmpty = container.querySelector("#exp-speaker");
      if (spkInputEmpty) spkInputEmpty.value = "";
      const onlyChkEmpty = container.querySelector("#exp-only-spk");
      if (onlyChkEmpty) onlyChkEmpty.checked = false;
      const expLangEmpty = container.querySelector("#exp-lang");
      if (expLangEmpty) expLangEmpty.value = "auto";
      _syncVideoSource(null);
      deck.setNeighbors([]);
      _renderAll();
      return;
    }

    const targetName =
      (preferredName && state.batches.some((b) => b.name === preferredName) && preferredName) ||
      (state.currentBatch && state.batches.some((b) => b.name === state.currentBatch) && state.currentBatch) ||
      state.batches[0].name;

    sel.innerHTML =
      state.batches
        .map((b) => {
          const modeTag = BATCH_MODE_LABELS[b.mode] || "单角色";
          const spkStr = b.speaker_count ? ` · ${b.speaker_count}人` : "";
          const flags = `${b.has_review ? " · 已审" : ""}${b.incomplete ? " · 未完" : ""}${b.regroup_pending ? " · 待重整" : ""}`;
          return `<option value="${escapeHtml(b.name)}" ${b.name === targetName ? "selected" : ""}>${escapeHtml(b.name)} [${modeTag} · ${b.accepted_count || 0}句${spkStr}]${flags}</option>`;
        })
        .join("") + `<option value="__import__">+ 导入本地音频目录…</option>`;

    const targetBatch = state.batches.find((b) => b.name === targetName) || null;
    const nextSummarySig = _batchSummarySignature(targetBatch);
    const sameBatch = Boolean(
      state.currentBatch &&
        state.detail &&
        state.detail.name === targetName &&
        targetName === state.currentBatch
    );

    if (sameBatch) {
      if (
        preserveCurrentState &&
        !forceReload &&
        state.loadedBatchSummarySig &&
        nextSummarySig === state.loadedBatchSummarySig
      ) {
        return;
      }
      await loadBatchDetail(targetName, {
        keepSpeaker: true,
        keepOrdinal: _seg()?.ordinal ?? null,
        preserveContextPad: state.activeContextPad,
        preserveUndo: true,
        preserveSelection: true,
      });
      if (state.currentBatch === targetName) {
        state.loadedBatchSummarySig = nextSummarySig;
      }
      return;
    }

    await loadBatchDetail(targetName);
    if (state.currentBatch === targetName) {
      state.loadedBatchSummarySig = nextSummarySig;
    }
  }

  async function importAudioFolder(folder) {
    const cleanFolder = String(folder || "").trim();
    if (!cleanFolder || importingFolder) return;
    importingFolder = true;
    try {
      const res = await api.post("/api/batches/import-folder", { folder: cleanFolder });
      const batchName = res?.name || "";
      const count = Number(res?.imported_count ?? 0);
      toast.success(
        count > 0
          ? `已导入「${batchName || basename(cleanFolder)}」（共 ${count} 段音频）`
          : `已导入目录「${batchName || basename(cleanFolder)}」`
      );
      await loadBatches(batchName, Array.isArray(res?.batches) ? res.batches : null);
    } catch (err) {
      toast.error(`导入音频目录失败：${err.message}`);
    } finally {
      importingFolder = false;
    }
  }

  async function pickAndImportFolder() {
    try {
      const folder = await api.post("/api/dialog/pick-folder", {
        title: "选择本地音频目录",
        initial_dir: store.bootstrap?.directories?.output || "",
      });
      if (!folder) return;
      await importAudioFolder(folder);
    } catch (err) {
      toast.error(`选择目录失败：${err.message}`);
    }
  }

  async function handleNativeDrop(paths) {
    const clean = (paths || []).map((p) => String(p || "").trim()).filter(Boolean);
    if (!clean.length || importingFolder) return;
    importingFolder = true;
    try {
      const expanded = await api.post("/api/media/expand-paths", { paths: clean });
      const items = Array.isArray(expanded?.items) ? expanded.items : [];
      const dirs = items.filter((it) => it && it.is_dir && it.input);
      if (!dirs.length) {
        toast.warn("请拖入本地音频文件夹进行导入");
        return;
      }
      let lastBatchName = "";
      let lastBatches = null;
      let totalImported = 0;
      for (const dirItem of dirs) {
        const imp = await api.post("/api/batches/import-folder", { folder: dirItem.input });
        if (imp?.name) lastBatchName = imp.name;
        if (Array.isArray(imp?.batches)) lastBatches = imp.batches;
        totalImported += Number(imp?.imported_count ?? 0);
      }
      if (dirs.length === 1) {
        toast.success(
          totalImported > 0
            ? `已导入「${lastBatchName || dirs[0].name}」（共 ${totalImported} 段音频）`
            : `已导入目录「${lastBatchName || dirs[0].name}」`
        );
      } else {
        toast.success(`已导入 ${dirs.length} 个音频目录（共 ${totalImported} 段音频）`);
      }
      await loadBatches(lastBatchName, lastBatches);
    } catch (err) {
      toast.error(`导入音频目录失败：${err.message}`);
    } finally {
      importingFolder = false;
    }
  }

  function _round4(v, zeroEps = 0) {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0;
    if (zeroEps > 0 && Math.abs(n) <= zeroEps) return 0;
    const rounded = Number(n.toFixed(4));
    return Object.is(rounded, -0) ? 0 : rounded;
  }

  function _sttEditSignature(rev) {
    if (!rev || typeof rev !== "object") return "";
    const isPartial = Boolean(rev.label === "partial");
    const adj = rev.boundary_adjust && typeof rev.boundary_adjust === "object" ? rev.boundary_adjust : null;
    const left = _round4(adj?.left_delta, 1e-4);
    const right = _round4(adj?.right_delta, 1e-4);
    const intervals = isPartial
      ? _getIntervals(rev)
          .filter((pair) => Array.isArray(pair) && pair.length >= 2)
          .map(([a, b]) => [_round4(a), _round4(b)])
          .filter(([a, b]) => b > a)
          .sort((x, y) => x[0] - y[0] || x[1] - y[1])
      : [];
    if (!isPartial && left === 0 && right === 0) return "";
    return JSON.stringify([isPartial, left, right, intervals]);
  }

  function _normalizeSttEditSig(sig) {
    if (sig == null || sig === "") return "";
    let parsed = sig;
    if (typeof sig === "string") {
      const trimmed = sig.trim();
      if (!trimmed) return "";
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return trimmed;
      }
    }
    if (Array.isArray(parsed) && parsed.length === 4) {
      const isPartial = Boolean(parsed[0]);
      const left = _round4(parsed[1], 1e-4);
      const right = _round4(parsed[2], 1e-4);
      const rawIntervals = Array.isArray(parsed[3]) ? parsed[3] : [];
      const intervals = rawIntervals
        .filter((pair) => Array.isArray(pair) && pair.length >= 2)
        .map(([a, b]) => [_round4(a), _round4(b)])
        .filter(([a, b]) => b > a)
        .sort((x, y) => x[0] - y[0] || x[1] - y[1]);
      if (!isPartial && left === 0 && right === 0) return "";
      return JSON.stringify([isPartial, left, right, intervals]);
    }
    return typeof sig === "string" ? sig : JSON.stringify(sig);
  }

  function _sttEditSigMatches(localSig, eventSig) {
    if (!localSig || eventSig == null || eventSig === "") return false;
    if (localSig === eventSig) return true;
    const normLocal = _normalizeSttEditSig(localSig);
    const normEvent = _normalizeSttEditSig(eventSig);
    return Boolean(normLocal && normEvent && normLocal === normEvent);
  }

  function _normSttPath(v) {
    return String(v || "").replace(/\\/g, "/").replace(/^\.\//, "").trim();
  }

  function _segSttPath(seg) {
    if (!seg || typeof seg !== "object") return "";
    const p = _normSttPath(seg.relative || seg.audio_file || seg.path || seg.file || "");
    if (p) return p;
    return seg.filename ? `file:${String(seg.filename).trim()}` : "";
  }

  function _sttOrdKey(ord, batchId = state.currentBatch) {
    const ordNum = Number(ord);
    if (ord == null || String(ord).trim() === "" || !Number.isFinite(ordNum)) return "";
    const b = String(batchId ?? state.currentBatch ?? "").trim();
    return `${b}\0ord:${ordNum}`;
  }

  function _parseSttKey(key) {
    if (!key || typeof key !== "string") return { batch: "", path: "", ordinal: null };
    if (key.includes("\0")) {
      const parts = key.split("\0");
      if (parts.length >= 3) {
        const ordNum = Number(parts[2]);
        return {
          batch: parts[0],
          path: parts[1],
          ordinal: parts[2] !== "" && Number.isFinite(ordNum) ? ordNum : null,
        };
      }
      if (parts.length === 2) {
        if (parts[1].startsWith("ord:")) {
          const ordNum = Number(parts[1].slice(4));
          return { batch: parts[0], path: "", ordinal: Number.isFinite(ordNum) ? ordNum : null };
        }
        return { batch: parts[0], path: parts[1], ordinal: null };
      }
    }
    if (key.startsWith("ord:")) {
      const ordNum = Number(key.slice(4));
      return { batch: "", path: "", ordinal: Number.isFinite(ordNum) ? ordNum : null };
    }
    return { batch: "", path: _normSttPath(key), ordinal: null };
  }

  function _segSttKey(seg, batchId = state.currentBatch) {
    if (!seg || typeof seg !== "object") return "";
    const b = String(batchId ?? state.currentBatch ?? "").trim();
    const p = _segSttPath(seg);
    const hasOrd =
      seg.ordinal != null && String(seg.ordinal).trim() !== "" && Number.isFinite(Number(seg.ordinal));
    const ord = hasOrd ? Number(seg.ordinal) : null;
    if (p) {
      return ord !== null ? `${b}\0${p}\0${ord}` : `${b}\0${p}`;
    }
    return ord !== null ? `${b}\0ord:${ord}` : "";
  }

  function _eventSttKey(ev, batchId = null) {
    if (!ev || typeof ev !== "object") return "";
    const b = String(batchId ?? ev.batch ?? state.currentBatch ?? "").trim();
    const p = _normSttPath(ev.audio_file || "");
    const hasOrd =
      ev.ordinal != null && String(ev.ordinal).trim() !== "" && Number.isFinite(Number(ev.ordinal));
    const ord = hasOrd ? Number(ev.ordinal) : null;
    if (p) {
      return ord !== null ? `${b}\0${p}\0${ord}` : `${b}\0${p}`;
    }
    return ord !== null ? `${b}\0ord:${ord}` : "";
  }

  function _resolveSegSttKey(segOrKey, batchId = state.currentBatch) {
    if (!segOrKey) return "";
    if (typeof segOrKey === "string") return segOrKey;
    if (typeof segOrKey === "object") return _segSttKey(segOrKey, batchId);
    const ord = Number(segOrKey);
    if (!Number.isFinite(ord)) return "";
    const live = (state.detail?.segments || []).find((s) => Number(s.ordinal) === ord);
    return live ? _segSttKey(live, batchId) : _sttOrdKey(ord, batchId);
  }

  function _isUniqueSegPath(seg, segs = state.detail?.segments) {
    const p = _segSttPath(seg);
    if (!p || !Array.isArray(segs)) return false;
    let count = 0;
    for (const s of segs) {
      if (_segSttPath(s) === p) {
        count += 1;
        if (count > 1) return false;
      }
    }
    return count === 1;
  }

  function _locateLiveSegByKey(
    segKey,
    fallbackOrd = null,
    fallbackFilename = "",
    { allowPathMigration = true } = {}
  ) {
    const segs = state.detail?.segments;
    if (!Array.isArray(segs)) return null;
    if (segKey) {
      const byKey = segs.find((s) => _segSttKey(s) === segKey);
      if (byKey) return byKey;

      const parsed = _parseSttKey(segKey);
      const curBatch = String(state.currentBatch || "").trim();
      if (parsed.batch && curBatch && parsed.batch !== curBatch) return null;

      if (parsed.path && parsed.ordinal !== null) {
        const byPathAndOrd = segs.find(
          (s) => _segSttPath(s) === parsed.path && Number(s.ordinal) === parsed.ordinal
        );
        if (byPathAndOrd) return byPathAndOrd;
      }

      if (parsed.path) {
        const byPath = segs.filter((s) => _segSttPath(s) === parsed.path);
        if (allowPathMigration && byPath.length === 1) return byPath[0];
        if (byPath.length >= 1) return null;
        if (parsed.path.includes("/")) return null;
      }
    }
    if (fallbackOrd != null && Number.isFinite(Number(fallbackOrd)) && fallbackFilename) {
      const ordNum = Number(fallbackOrd);
      return segs.find((s) => Number(s.ordinal) === ordNum && s.filename === fallbackFilename) || null;
    }
    return null;
  }

  function _deleteRecentSttForSeg(seg, fallbackOrd = null, eventKey = "") {
    if (eventKey) state.recentSttByFile.delete(eventKey);
    const segKey = seg ? _segSttKey(seg) : "";
    if (segKey) state.recentSttByFile.delete(segKey);
    const ordVal = seg?.ordinal ?? fallbackOrd;
    if (ordVal != null && String(ordVal).trim() !== "" && Number.isFinite(Number(ordVal))) {
      const ordKey = _sttOrdKey(ordVal);
      if (ordKey) state.recentSttByFile.delete(ordKey);
      state.recentSttByFile.delete(`ord:${Number(ordVal)}`);
    }
    if (seg) {
      const p = _segSttPath(seg);
      const b = String(state.currentBatch || "").trim();
      if (p) {
        const samePathCount = (state.detail?.segments || []).filter((s) => _segSttPath(s) === p).length;
        if (samePathCount <= 1) {
          state.recentSttByFile.delete(`${b}\0${p}`);
        }
      }
    }
  }

  function _cacheRecentSttEvent(ev, { blockedManual = false, manualTrigger = false } = {}) {
    const cacheKey = _eventSttKey(ev);
    if (!cacheKey) return;
    const now = Date.now();
    for (const [k, rec] of state.recentSttByFile.entries()) {
      const recBatch = rec.batch || rec.ev?.batch;
      if (
        now - rec.ts > 15000 ||
        (recBatch !== state.currentBatch && (!state.loadingBatch || recBatch !== state.loadingBatch))
      ) {
        state.recentSttByFile.delete(k);
      }
    }
    state.recentSttByFile.set(cacheKey, {
      ev,
      batch: ev.batch || state.currentBatch,
      ts: now,
      draftSeq: state.transcriptDraftSeq,
      blockedManual: Boolean(blockedManual),
      manualTrigger: Boolean(manualTrigger),
    });
  }

  function _clearManualTranscriptTracking(ordNum, { fields = null } = {}) {
    if (!Number.isFinite(ordNum)) return;
    state.manualTextVersions.delete(ordNum);
    if (state.transcriptDirtyOrd !== null && Number(state.transcriptDirtyOrd) === ordNum) {
      state.transcriptDirtyOrd = null;
    }
    if (state.transcriptDraftOrd !== null && Number(state.transcriptDraftOrd) === ordNum) {
      state.transcriptDraftOrd = null;
    }
    for (const [recentKey, recentEntry] of [...state.recentSavedTranscripts.entries()]) {
      if (
        recentEntry &&
        Number(recentEntry.ordinal) === ordNum &&
        (!fields || fields.includes(recentEntry.field))
      ) {
        state.recentSavedTranscripts.delete(recentKey);
      }
    }
  }

  function _invalidateEditTextForSigChange(rev, seg = null, { keepRevisedText = false } = {}) {
    if (!rev || typeof rev !== "object") return;
    const isPartial = rev.label === "partial";
    if (!keepRevisedText) {
      delete rev.revised_text;
      delete rev.boundary_stt_auto;
    }
    if (isPartial) {
      rev.partial_text = "";
    } else {
      delete rev.partial_text;
    }
    delete rev.partial_texts;
    delete rev.partial_stt_auto;
    delete rev.stt_edit_sig;
    const curSig = _sttEditSignature(rev);
    if (rev.language_sig && !_sttEditSigMatches(curSig, rev.language_sig)) {
      delete rev.language;
      delete rev.language_sig;
    }
    const ordNum = Number(seg?.ordinal ?? rev.ordinal);
    _clearManualTranscriptTracking(ordNum, {
      fields: keepRevisedText ? ["partial_text"] : ["revised_text", "partial_text"],
    });
  }

  function _clearUneditedRevisedOverride(ordStr, segOrd, filename, { clearAny = false } = {}) {
    let cleared = false;
    const clearEntry = (map) => {
      if (!map || typeof map !== "object") return;
      const entry = map[ordStr];
      if (!entry || (!clearAny && !entry.boundary_stt_auto) || _sttEditSignature(entry)) return;
      if (
        entry.revised_text !== undefined ||
        entry.boundary_stt_auto !== undefined ||
        entry.stt_edit_sig !== undefined
      ) {
        delete entry.revised_text;
        delete entry.boundary_stt_auto;
        delete entry.stt_edit_sig;
        if (!_hasDraftPayload(entry)) {
          delete map[ordStr];
        }
        cleared = true;
      }
    };
    clearEntry(state.reviews);
    clearEntry(state.detail?.reviews);
    const hasEditSig = Boolean(
      _sttEditSignature(state.reviews[ordStr]) || _sttEditSignature(state.detail?.reviews?.[ordStr])
    );
    if (!hasEditSig && (clearAny || cleared)) {
      const recentSttKey = `${segOrd}\0${String(filename || "")}`;
      const existingRecent = state.recentSavedTranscripts.get(recentSttKey);
      if (existingRecent && existingRecent.field === "revised_text") {
        state.recentSavedTranscripts.delete(recentSttKey);
      }
    }
    return cleared;
  }

  function _reconcileSttTrackingOnDetail(prevSegs, nextSegs, batchName) {
    const liveKeys = new Set();
    const nextByPath = new Map();
    for (const s of nextSegs || []) {
      const k = _segSttKey(s, batchName);
      if (k) liveKeys.add(k);
      const p = _segSttPath(s);
      if (p) {
        if (!nextByPath.has(p)) nextByPath.set(p, []);
        nextByPath.get(p).push(s);
      }
    }
    const prevPathCounts = new Map();
    for (const s of prevSegs || []) {
      const p = _segSttPath(s);
      if (p) prevPathCounts.set(p, (prevPathCounts.get(p) || 0) + 1);
    }
    const resolveMigratedSeg = (oldKey) => {
      if (liveKeys.has(oldKey)) return null;
      const parsed = _parseSttKey(oldKey);
      if (!parsed.path) return null;
      if (parsed.batch && parsed.batch !== batchName) return null;
      if ((prevPathCounts.get(parsed.path) || 0) > 1) return null;
      const candidates = nextByPath.get(parsed.path);
      if (!candidates || candidates.length !== 1) return null;
      const nextSeg = candidates[0];
      const nextKey = _segSttKey(nextSeg, batchName);
      return nextKey && nextKey !== oldKey ? { nextSeg, nextKey } : null;
    };
    const reconcileMap = (map, { keepOrdKeys = false } = {}) => {
      for (const [key, val] of [...map.entries()]) {
        if (liveKeys.has(key)) continue;
        if (keepOrdKeys) {
          const parsed = _parseSttKey(key);
          if (!parsed.path && parsed.ordinal !== null && (!parsed.batch || parsed.batch === batchName)) {
            continue;
          }
        }
        const migrated = resolveMigratedSeg(key);
        map.delete(key);
        if (migrated && !map.has(migrated.nextKey)) {
          map.set(migrated.nextKey, val);
        }
      }
    };
    reconcileMap(state.autoSttPending);
    reconcileMap(state.autoSttRequestDraftSeq);
    reconcileMap(state.sttStartPending, { keepOrdKeys: true });
    reconcileMap(state.sttTerminalSeqBySeg, { keepOrdKeys: true });
    reconcileMap(state.manualEditSeqBySeg);
    for (const [key, job] of [...state.pendingAutoSttJobs.entries()]) {
      if (liveKeys.has(key)) continue;
      const migrated = resolveMigratedSeg(key);
      const timer = state.autoSttTimers.get(key);
      state.pendingAutoSttJobs.delete(key);
      state.autoSttTimers.delete(key);
      if (migrated && !state.pendingAutoSttJobs.has(migrated.nextKey)) {
        job.segKey = migrated.nextKey;
        job.fallbackOrd = Number(migrated.nextSeg.ordinal);
        job.expectedFilename = migrated.nextSeg.filename || job.expectedFilename;
        state.pendingAutoSttJobs.set(migrated.nextKey, job);
        if (timer != null) state.autoSttTimers.set(migrated.nextKey, timer);
      } else if (timer != null) {
        window.clearTimeout(timer);
      }
    }
  }

  function _hasSavedManualEditText(rev) {
    if (!rev || typeof rev !== "object") return false;
    if (rev.label === "partial") {
      return Boolean(String(rev.partial_text ?? "").trim()) && !rev.partial_stt_auto;
    }
    return Boolean(String(rev.revised_text ?? "").trim()) && !rev.boundary_stt_auto;
  }

  function _cancelAutoEditStt(segOrKey) {
    const key = _resolveSegSttKey(segOrKey);
    if (!key) return;
    const timer = state.autoSttTimers.get(key);
    if (timer != null) {
      window.clearTimeout(timer);
      state.autoSttTimers.delete(key);
    }
    state.pendingAutoSttJobs.delete(key);
  }

  function _clearPendingEditSttState(seg) {
    if (!seg) return;
    const key = _segSttKey(seg);
    if (!key) return;
    if (state.autoSttPending.has(key)) {
      state.autoSttPending.delete(key);
      seg.stt_pending = false;
    }
    state.autoSttRequestDraftSeq.delete(key);
  }

  function _clearAllAutoEditSttTimers({ clearTracking = false, clearPendingJobs = clearTracking } = {}) {
    for (const timer of state.autoSttTimers.values()) {
      window.clearTimeout(timer);
    }
    state.autoSttTimers.clear();
    if (clearPendingJobs) {
      state.pendingAutoSttJobs.clear();
    }
    if (clearTracking) {
      state.autoSttRequestDraftSeq.clear();
      state.autoSttPending.clear();
      state.sttStartPending.clear();
      state.sttTerminalSeqBySeg.clear();
      state.manualEditSeqBySeg.clear();
    }
  }

  function _isInlineEditDirtyForOrd(ordNum) {
    if (!Number.isFinite(ordNum) || state.inlineEditOrd === null) return false;
    if (Number(state.inlineEditOrd) !== ordNum) return false;
    const inlineEl = _getActiveInlineEditEl();
    const liveVal = inlineEl ? inlineEl.value : state.inlineEditDraftVal;
    return liveVal !== state.inlineEditInitialVal;
  }

  async function _runAutoEditSttJob(job, { switchingBatch = false } = {}) {
    if (!job || state.currentBatch !== job.batchName || !state.detail) return false;
    const {
      mode = "edit",
      batchName,
      segKey,
      fallbackOrd,
      expectedFilename,
      manualVersion,
      manualEditSeq,
      allowPathMigration = true,
    } = job;
    const isRaw = mode === "raw";
    const locateOpts = { allowPathMigration };
    const liveBefore = _locateLiveSegByKey(segKey, fallbackOrd, expectedFilename, locateOpts);
    if (!liveBefore) {
      state.pendingAutoSttJobs.delete(segKey);
      return false;
    }
    const beforeOrd = Number(liveBefore.ordinal);
    const beforeKey = _segSttKey(liveBefore, batchName) || segKey;
    const beforeManualVersion = Number.isFinite(beforeOrd)
      ? state.manualTextVersions.get(beforeOrd) || 0
      : 0;
    const beforeManualEditSeq = state.manualEditSeqBySeg.get(beforeKey) || 0;
    if (
      beforeManualVersion > manualVersion ||
      beforeManualEditSeq > manualEditSeq ||
      (isRaw && _isInlineEditDirtyForOrd(beforeOrd))
    ) {
      state.pendingAutoSttJobs.delete(segKey);
      return false;
    }
    const revBefore = _rev(liveBefore);
    if (isRaw) {
      if (liveBefore.stt_pending || _sttEditSignature(revBefore) || !_isSegTranscriptEmpty(liveBefore)) {
        state.pendingAutoSttJobs.delete(segKey);
        return false;
      }
    } else if (!_sttEditSignature(revBefore) || _hasSavedManualEditText(revBefore)) {
      state.pendingAutoSttJobs.delete(segKey);
      return false;
    }

    const saved = await flushPendingSave({ commitInline: Boolean(switchingBatch) });
    if (!saved) return false;
    if (state.currentBatch !== batchName || !state.detail) return false;
    if (state.autoSttTimers.has(segKey)) return false;

    const liveSeg = _locateLiveSegByKey(segKey, fallbackOrd, expectedFilename, locateOpts);
    if (!liveSeg) {
      state.pendingAutoSttJobs.delete(segKey);
      return false;
    }
    const liveOrd = Number(liveSeg.ordinal);
    if (!Number.isFinite(liveOrd)) {
      state.pendingAutoSttJobs.delete(segKey);
      return false;
    }
    const activeKey = _segSttKey(liveSeg, batchName) || segKey;
    const liveOrdKey = _sttOrdKey(liveOrd, batchName);
    const latestManualVersion = state.manualTextVersions.get(liveOrd) || 0;
    const latestManualEditSeq = state.manualEditSeqBySeg.get(activeKey) || 0;
    if (
      latestManualVersion > manualVersion ||
      latestManualEditSeq > manualEditSeq ||
      (isRaw && _isInlineEditDirtyForOrd(liveOrd))
    ) {
      state.pendingAutoSttJobs.delete(segKey);
      return false;
    }
    const liveRev = _rev(liveSeg);
    const sig = _sttEditSignature(liveRev);
    if (isRaw) {
      if (liveSeg.stt_pending || sig || !_isSegTranscriptEmpty(liveSeg)) {
        state.pendingAutoSttJobs.delete(segKey);
        return false;
      }
    } else if (!sig || _hasSavedManualEditText(liveRev)) {
      state.pendingAutoSttJobs.delete(segKey);
      return false;
    }

    state.pendingAutoSttJobs.delete(segKey);
    const reqToken = ++autoSttSeq;
    const startTerminalSeq = Math.max(
      state.sttTerminalSeqBySeg.get(activeKey) || 0,
      liveOrdKey ? state.sttTerminalSeqBySeg.get(liveOrdKey) || 0 : 0
    );
    state.sttStartPending.set(activeKey, reqToken);
    if (isRaw) {
      if (liveOrdKey) state.sttStartPending.set(liveOrdKey, reqToken);
    } else {
      state.autoSttRequestDraftSeq.set(activeKey, state.transcriptDraftSeq);
      state.autoSttPending.set(activeKey, { sig, token: reqToken, manual: false });
    }

    try {
      const postBody = isRaw
        ? {
            scope: "current",
            ordinal: liveOrd,
          }
        : {
            scope: "current",
            ordinal: liveOrd,
            auto: true,
          };
      const res = await api.post(`/api/batches/${encodeURIComponent(batchName)}/stt`, postBody);
      const pending = isRaw ? null : state.autoSttPending.get(activeKey);
      const curTermSeq = Math.max(
        state.sttTerminalSeqBySeg.get(activeKey) || 0,
        liveOrdKey ? state.sttTerminalSeqBySeg.get(liveOrdKey) || 0 : 0
      );
      const settledEarly =
        curTermSeq > startTerminalSeq ||
        state.sttStartPending.get(activeKey) !== reqToken ||
        (isRaw && liveOrdKey && state.sttStartPending.get(liveOrdKey) !== reqToken);
      if (state.sttStartPending.get(activeKey) === reqToken) {
        state.sttStartPending.delete(activeKey);
      }
      if (isRaw && liveOrdKey && state.sttStartPending.get(liveOrdKey) === reqToken) {
        state.sttStartPending.delete(liveOrdKey);
      }
      if (res?.needs_install) {
        return false;
      }
      if (settledEarly || switchingBatch) {
        return true;
      }
      if (Number(res?.queued || 0) > 0) {
        if (state.currentBatch !== batchName || !state.detail) return false;
        const postSeg = _locateLiveSegByKey(activeKey, liveOrd, liveSeg.filename || expectedFilename, locateOpts);
        if (!postSeg) return false;
        if (isRaw) {
          if (!_sttEditSignature(_rev(postSeg)) && _isSegTranscriptEmpty(postSeg)) {
            postSeg.stt_pending = true;
            _renderVirtualRows();
            if (_segSttKey(_seg(), batchName) === activeKey) {
              _setSaveIndicator("stt", "STT 识别中…");
            }
            _syncSttButton();
          }
        } else if (
          pending &&
          pending.token === reqToken &&
          _sttEditSigMatches(_sttEditSignature(_rev(postSeg)), sig)
        ) {
          postSeg.stt_pending = true;
          _renderVirtualRows();
          if (_segSttKey(_seg(), batchName) === activeKey) {
            _setSaveIndicator("stt", "STT 识别中…");
          }
          _syncSttButton();
        }
      } else if (!isRaw && pending && pending.token === reqToken) {
        state.autoSttPending.delete(activeKey);
        state.autoSttRequestDraftSeq.delete(activeKey);
      }
      return true;
    } catch (err) {
      if (state.sttStartPending.get(activeKey) === reqToken) {
        state.sttStartPending.delete(activeKey);
      }
      if (isRaw && liveOrdKey && state.sttStartPending.get(liveOrdKey) === reqToken) {
        state.sttStartPending.delete(liveOrdKey);
      }
      if (!isRaw) {
        const pending = state.autoSttPending.get(activeKey);
        if (pending && pending.token === reqToken) {
          state.autoSttPending.delete(activeKey);
          state.autoSttRequestDraftSeq.delete(activeKey);
        }
      }
      console.debug("[review] auto edit STT skipped:", err);
      return false;
    }
  }

  async function _flushPendingAutoEditStt({ switchingBatch = false } = {}) {
    if (!state.currentBatch || !state.detail || _isRegroupPending()) return [];
    if (state.pendingAutoSttJobs.size === 0) return [];
    _clearAllAutoEditSttTimers({ clearTracking: false, clearPendingJobs: false });
    const batchName = state.currentBatch;
    const jobs = [...state.pendingAutoSttJobs.values()];
    const runs = [];
    for (const job of jobs) {
      if (job && job.batchName === batchName) {
        runs.push(_runAutoEditSttJob(job, { switchingBatch }));
      } else if (job?.segKey) {
        state.pendingAutoSttJobs.delete(job.segKey);
      }
    }
    if (!runs.length) return [];
    return await Promise.allSettled(runs);
  }

  function _scheduleAutoEditStt(seg, { delayMs = 450 } = {}) {
    if (!seg || !state.currentBatch || _isRegroupPending()) return;
    if (_hasSavedManualEditText(_rev(seg))) {
      _cancelAutoEditStt(seg);
      return;
    }
    const batchName = state.currentBatch;
    const segKey = _segSttKey(seg, batchName);
    if (!segKey) return;
    const fallbackOrd = Number(seg.ordinal);
    const expectedFilename = seg.filename || "";
    const allowPathMigration = _isUniqueSegPath(seg);
    const manualVersion = Number.isFinite(fallbackOrd)
      ? state.manualTextVersions.get(fallbackOrd) || 0
      : 0;
    const manualEditSeq = state.manualEditSeqBySeg.get(segKey) || 0;
    _cancelAutoEditStt(segKey);

    const job = {
      mode: "edit",
      batchName,
      segKey,
      fallbackOrd,
      expectedFilename,
      allowPathMigration,
      manualVersion,
      manualEditSeq,
    };
    state.pendingAutoSttJobs.set(segKey, job);

    const timerId = window.setTimeout(async () => {
      if (state.autoSttTimers.get(job.segKey) === timerId) {
        state.autoSttTimers.delete(job.segKey);
      }
      if (state.pendingAutoSttJobs.get(job.segKey) !== job) return;
      await _runAutoEditSttJob(job);
    }, Math.max(0, Number(delayMs) || 0));

    state.autoSttTimers.set(segKey, timerId);
  }

  function _scheduleAutoRawSttIfEmpty(seg, { delayMs = 450 } = {}) {
    if (!seg || !state.currentBatch || _isRegroupPending()) return;
    if (seg.stt_pending || _sttEditSignature(_rev(seg)) || !_isSegTranscriptEmpty(seg)) {
      return;
    }
    const fallbackOrd = Number(seg.ordinal);
    if (_isInlineEditDirtyForOrd(fallbackOrd)) return;
    const batchName = state.currentBatch;
    const segKey = _segSttKey(seg, batchName);
    if (!segKey) return;
    const expectedFilename = seg.filename || "";
    const allowPathMigration = _isUniqueSegPath(seg);
    const manualVersion = Number.isFinite(fallbackOrd)
      ? state.manualTextVersions.get(fallbackOrd) || 0
      : 0;
    const manualEditSeq = state.manualEditSeqBySeg.get(segKey) || 0;
    _cancelAutoEditStt(segKey);

    const job = {
      mode: "raw",
      batchName,
      segKey,
      fallbackOrd,
      expectedFilename,
      allowPathMigration,
      manualVersion,
      manualEditSeq,
    };
    state.pendingAutoSttJobs.set(segKey, job);

    const timerId = window.setTimeout(async () => {
      if (state.autoSttTimers.get(job.segKey) === timerId) {
        state.autoSttTimers.delete(job.segKey);
      }
      if (state.pendingAutoSttJobs.get(job.segKey) !== job) return;
      await _runAutoEditSttJob(job);
    }, Math.max(0, Number(delayMs) || 0));

    state.autoSttTimers.set(segKey, timerId);
  }

  function _isSegTranscriptEmpty(seg) {
    if (!seg) return false;
    const rev = _rev(seg);
    if (rev?.label === "partial") {
      return !String(rev.partial_text ?? "").trim();
    }
    if (_sttEditSignature(rev)) {
      return !String(rev?.revised_text ?? "").trim();
    }
    if (rev && rev.revised_text !== undefined && rev.revised_text !== null) {
      return !String(rev.revised_text).trim();
    }
    const text = seg.text != null ? String(seg.text).trim() : "";
    const whisperVal = seg.whisper_text ?? seg.row?.whisper_text;
    const whisper = whisperVal != null ? String(whisperVal).trim() : "";
    return !text && !whisper;
  }

  function _isSegCurrentSttEligible(seg) {
    return Boolean(seg && !seg.stt_pending && _isSegTranscriptEmpty(seg));
  }

  function _computeSttNeed() {
    const segs = state.detail?.segments || [];
    const missingOrdinals = [];
    const allEligibleOrdinals = [];
    let viewSegCount = 0;
    for (const s of segs) {
      if (!_segMatchesActiveSpeaker(s)) continue;
      viewSegCount += 1;
      const lbl = _rev(s)?.label || "";
      if (REJECT_LABELS.has(lbl)) continue;
      if (s.stt_pending) continue;
      const ord = Number(s.ordinal);
      if (!Number.isFinite(ord)) continue;
      allEligibleOrdinals.push(ord);
      if (_isSegTranscriptEmpty(s)) {
        missingOrdinals.push(ord);
      }
    }
    const curSeg = _seg();
    const curEmpty = Boolean(curSeg && _isSegCurrentSttEligible(curSeg));
    const curHasEditSig = Boolean(curSeg && _sttEditSignature(_rev(curSeg)));
    return {
      missingCount: missingOrdinals.length,
      missingOrdinals,
      allEligibleOrdinals,
      viewSegCount,
      curEmpty,
      curHasEditSig,
      curSeg,
    };
  }

  function _syncSttButton() {
    const btn = container.querySelector("#rev-run-stt-btn");
    if (!btn) return;
    if (!state.currentBatch || !state.detail) {
      btn.classList.add("is-hidden");
      btn.disabled = true;
      return;
    }
    const { missingCount, viewSegCount, curSeg } = _computeSttNeed();
    if (viewSegCount === 0 && !curSeg) {
      btn.classList.add("is-hidden");
      btn.disabled = true;
      return;
    }
    btn.classList.remove("is-hidden");
    const regroupPending = _isRegroupPending();
    btn.disabled = sttTriggerBusy || _isInteractionLocked() || regroupPending;
    btn.textContent = "识别字幕";
    btn.title = regroupPending
      ? REGROUP_PENDING_HINT
      : "单击：识别当前句（无论有无字幕）｜Alt+单击：遍历当前视图全部句，仅识别无字幕句｜Alt+Shift+单击：强制重新识别当前视图全部非拒收句";
  }

  async function triggerBatchStt(scope = "missing_target", ordinal = null, explicitOrdinals = null, options = {}) {
    if (!state.currentBatch || sttTriggerBusy || _isInteractionLocked()) return;
    if (_isRegroupPending()) {
      toast.warn(REGROUP_PENDING_HINT);
      return;
    }
    const { force = false } = options && typeof options === "object" ? options : {};
    const isForce = force === true;
    const batchName = state.currentBatch;
    const isRemainingView = _isRemainingSpeakerActive();
    const activeSpeakerName = _activeSpeakerName().trim();
    const effectiveScope =
      (scope === "missing_target" || scope === "missing_unassigned") && isRemainingView
        ? "missing_unassigned"
        : scope;
    const targetOrd = effectiveScope === "current" && ordinal != null ? Number(ordinal) : null;
    const body = { scope: effectiveScope };
    if (isForce) {
      body.force = true;
    }
    const normalizeOrdinals = (list) =>
      list.map(Number).filter((n) => Number.isInteger(n) && n >= 1);
    if (effectiveScope === "missing_unassigned") {
      const targetOrds = Array.isArray(explicitOrdinals)
        ? normalizeOrdinals(explicitOrdinals)
        : isForce
        ? _computeSttNeed().allEligibleOrdinals
        : _computeSttNeed().missingOrdinals;
      body.speaker_label_filter = REMAINING_SPEAKER_KEY;
      body.ordinals = targetOrds;
    } else if (effectiveScope === "missing_target") {
      if (activeSpeakerName) {
        body.speaker = activeSpeakerName;
      }
      if (Array.isArray(explicitOrdinals)) {
        body.ordinals = normalizeOrdinals(explicitOrdinals);
      }
    } else if (effectiveScope === "all_missing" && Array.isArray(explicitOrdinals)) {
      body.ordinals = normalizeOrdinals(explicitOrdinals);
    }
    const initialTargetSeg =
      targetOrd != null ? (state.detail?.segments || []).find((s) => Number(s.ordinal) === targetOrd) : null;
    let targetKey = initialTargetSeg ? _segSttKey(initialTargetSeg, batchName) : "";
    const targetFilename = initialTargetSeg?.filename || "";
    const targetAllowPathMigration = initialTargetSeg ? _isUniqueSegPath(initialTargetSeg) : true;
    let activeOrd = targetOrd;
    if (targetOrd != null) {
      body.ordinal = targetOrd;
      _cancelAutoEditStt(targetKey || targetOrd);
    }
    sttTriggerBusy = true;
    const btn = container.querySelector("#rev-run-stt-btn");
    if (btn) btn.disabled = true;
    let manualEditToken = 0;
    let manualEditSig = "";
    let currentReqToken = 0;
    let startTerminalSeq = 0;
    const clearManualPending = () => {
      if (targetKey && manualEditToken && state.autoSttPending.get(targetKey)?.token === manualEditToken) {
        state.autoSttPending.delete(targetKey);
        state.autoSttRequestDraftSeq.delete(targetKey);
      }
      if (targetKey && currentReqToken && state.sttStartPending.get(targetKey) === currentReqToken) {
        state.sttStartPending.delete(targetKey);
      }
      for (const ordCandidate of [targetOrd, activeOrd]) {
        const ordTrackKey = _sttOrdKey(ordCandidate, batchName);
        if (ordTrackKey && currentReqToken && state.sttStartPending.get(ordTrackKey) === currentReqToken) {
          state.sttStartPending.delete(ordTrackKey);
        }
      }
    };
    try {
      const saved = await flushPendingSave();
      if (!saved) return;
      const requestDraftSeq = state.transcriptDraftSeq;
      const batchStartTerminalSeq = sttTerminalEventSeq;
      if (targetOrd != null && state.currentBatch === batchName && state.detail) {
        const targetSeg = targetKey
          ? _locateLiveSegByKey(targetKey, targetOrd, targetFilename, {
              allowPathMigration: targetAllowPathMigration,
            })
          : (state.detail.segments || []).find((s) => Number(s.ordinal) === targetOrd) || null;
        if (!targetSeg) {
          clearManualPending();
          return;
        }
        targetKey = _segSttKey(targetSeg, batchName);
        activeOrd = Number(targetSeg.ordinal);
        body.ordinal = activeOrd;
        const editSig = _sttEditSignature(_rev(targetSeg));
        const activeOrdTrackKey = _sttOrdKey(activeOrd, batchName);
        currentReqToken = ++autoSttSeq;
        startTerminalSeq = Math.max(
          targetKey ? state.sttTerminalSeqBySeg.get(targetKey) || 0 : 0,
          activeOrdTrackKey ? state.sttTerminalSeqBySeg.get(activeOrdTrackKey) || 0 : 0
        );
        if (targetKey) {
          state.sttStartPending.set(targetKey, currentReqToken);
          state.autoSttRequestDraftSeq.set(targetKey, requestDraftSeq);
          if (editSig) {
            manualEditToken = currentReqToken;
            manualEditSig = editSig;
            state.autoSttPending.set(targetKey, { sig: editSig, token: manualEditToken, manual: true });
          }
        }
        if (activeOrdTrackKey) {
          state.sttStartPending.set(activeOrdTrackKey, currentReqToken);
        }
      } else if (effectiveScope !== "current" && state.currentBatch === batchName && state.detail) {
        const candidateSet = Array.isArray(body.ordinals) ? new Set(body.ordinals.map(Number)) : null;
        for (const s of state.detail.segments || []) {
          if (candidateSet && !candidateSet.has(Number(s.ordinal))) continue;
          if (!candidateSet && effectiveScope !== "all_missing" && !_segMatchesActiveSpeaker(s)) continue;
          if (!isForce && !_isSegTranscriptEmpty(s)) continue;
          const editSig = _sttEditSignature(_rev(s));
          const sKey = _segSttKey(s, batchName);
          if (editSig && sKey) {
            if (isForce) {
              _cancelAutoEditStt(sKey);
              state.autoSttRequestDraftSeq.set(sKey, requestDraftSeq);
            } else if (!state.autoSttRequestDraftSeq.has(sKey)) {
              state.autoSttRequestDraftSeq.set(sKey, requestDraftSeq);
            }
          }
        }
      }
      const res = await api.post(`/api/batches/${encodeURIComponent(batchName)}/stt`, body);
      if (res && res.needs_install) {
        clearManualPending();
        openInstallModal?.(res, {
          onInstalled: () => triggerBatchStt(effectiveScope, ordinal, explicitOrdinals, { force: isForce }),
        });
        return;
      }
      if (res && res.started) {
        const ordSet = new Set(Array.isArray(res.ordinals) ? res.ordinals.map(Number) : []);
        const queued = Number(res.queued ?? ordSet.size);
        if (body.ordinal != null && queued > 0 && ordSet.size === 0) {
          ordSet.add(Number(body.ordinal));
        }
        if (state.currentBatch === batchName && Array.isArray(state.detail?.segments)) {
          for (const s of state.detail.segments) {
            const sOrd = Number(s.ordinal);
            if (!ordSet.has(sOrd)) continue;
            const sKey = _segSttKey(s, batchName);
            const sOrdTrackKey = _sttOrdKey(sOrd, batchName);
            const curTermSeq = Math.max(
              sKey ? state.sttTerminalSeqBySeg.get(sKey) || 0 : 0,
              sOrdTrackKey ? state.sttTerminalSeqBySeg.get(sOrdTrackKey) || 0 : 0
            );
            if (effectiveScope === "current") {
              const tokenSettled =
                currentReqToken > 0 &&
                ((targetKey && state.sttStartPending.get(targetKey) !== currentReqToken) ||
                  (sOrdTrackKey && state.sttStartPending.get(sOrdTrackKey) !== currentReqToken));
              if (curTermSeq > startTerminalSeq || tokenSettled) {
                continue;
              }
              if (manualEditToken) {
                const pending = sKey ? state.autoSttPending.get(sKey) : null;
                if (
                  sKey === targetKey &&
                  pending &&
                  pending.token === manualEditToken &&
                  _sttEditSigMatches(_sttEditSignature(_rev(s)), manualEditSig)
                ) {
                  s.stt_pending = true;
                }
              } else {
                s.stt_pending = true;
              }
            } else {
              if (curTermSeq > batchStartTerminalSeq) {
                continue;
              }
              if (isForce || _isSegTranscriptEmpty(s)) {
                const editSig = _sttEditSignature(_rev(s));
                if (editSig && sKey) {
                  const existingPending = state.autoSttPending.get(sKey);
                  if (
                    !state.autoSttTimers.has(sKey) &&
                    (!existingPending || _sttEditSigMatches(existingPending.sig, editSig))
                  ) {
                    state.autoSttRequestDraftSeq.set(sKey, requestDraftSeq);
                    state.autoSttPending.set(sKey, {
                      sig: editSig,
                      token: existingPending?.token || ++autoSttSeq,
                      manual: isForce ? true : existingPending ? Boolean(existingPending.manual) : true,
                    });
                    s.stt_pending = true;
                  }
                } else {
                  s.stt_pending = true;
                }
              }
            }
          }
          if (targetKey && currentReqToken && state.sttStartPending.get(targetKey) === currentReqToken) {
            state.sttStartPending.delete(targetKey);
          }
          const bodyOrdTrackKey = _sttOrdKey(body.ordinal, batchName);
          if (bodyOrdTrackKey && currentReqToken && state.sttStartPending.get(bodyOrdTrackKey) === currentReqToken) {
            state.sttStartPending.delete(bodyOrdTrackKey);
          }
          _renderVirtualRows();
          const curSeg = _seg();
          if (curSeg && ordSet.has(Number(curSeg.ordinal)) && curSeg.stt_pending) {
            _setSaveIndicator("stt", "STT 识别中…");
          }
        }
        if (queued > 0) {
          const msg = isForce
            ? `已提交 ${queued} 句后台强制重识`
            : effectiveScope === "current"
            ? "已提交当前句后台台词识别"
            : `已提交 ${queued} 句后台台词识别`;
          toast.info(msg, 2400);
        } else {
          clearManualPending();
          const emptyMsg = isForce
            ? "当前视图没有可强制识别的片段"
            : effectiveScope === "current"
            ? "当前句无需或暂无法识别"
            : "没有需要补跑识别的片段";
          toast.info(emptyMsg, 2200);
        }
      } else {
        clearManualPending();
      }
    } catch (err) {
      clearManualPending();
      toast.error(`启动台词识别失败：${err.message}`);
    } finally {
      sttTriggerBusy = false;
      _syncSttButton();
    }
  }

  function _syncBatchSelectValue() {
    const sel = container.querySelector("#rev-batch-sel");
    if (!sel) return;
    const cur = state.currentBatch || "";
    if (sel.value !== cur) {
      sel.value = cur;
    }
  }

  async function loadBatchDetail(batchName, options = {}) {
    if (!batchName) return false;
    const opts = options && typeof options === "object" ? options : {};
    const {
      keepSpeaker = false,
      keepOrdinal = null,
      preserveContextPad = null,
      autoPlay = false,
      preserveUndo = false,
      preserveSelection = false,
      ensureVisible = false,
    } = opts;
    const staleRetry = Number.isFinite(Number(opts._staleRetry)) ? Number(opts._staleRetry) : 0;
    const ownedLock = staleRetry === 0;
    if (ownedLock && _isInteractionLocked()) {
      _syncBatchSelectValue();
      return false;
    }

    const isBatchSwitch = Boolean(state.currentBatch && batchName !== state.currentBatch);
    if (ownedLock) {
      state.batchSwitching = true;
      state.loadingBatch = batchName;
      _closeWaveCtxMenu();
      deck.cancelDrag?.();
      deck.pause();
      _syncSegmentOpButtons();
    }

    let reqId = 0;
    try {
      const saved = await flushPendingSave();
      if (!saved) {
        _syncBatchSelectValue();
        toast.error(
          isBatchSwitch
            ? "当前批次标注尚未保存成功，已阻止切换批次，请先重试保存"
            : "当前批次标注保存失败，已取消刷新以免丢失修改",
          5200
        );
        return false;
      }
      if (!(await flushSeedSaves())) {
        _syncBatchSelectValue();
        toast.error(
          isBatchSwitch
            ? "选种状态保存存在失败，已阻止切换批次，请确认后重试"
            : "选种状态保存存在失败，已取消刷新，请确认后重试",
          5200
        );
        return false;
      }
      if (batchName !== state.currentBatch) {
        _closeActiveReviewModal();
        if (state.currentBatch) {
          await _flushPendingAutoEditStt({ switchingBatch: true });
        }
        _clearAllAutoEditSttTimers({ clearTracking: true });
      }
      deck.stop();
      reqId = ++state.detailReqSeq;
      const saveSeqAtStart = state.reviewSaveSeq;
      const detail = await api.get(`/api/batches/${encodeURIComponent(batchName)}`);
      if (reqId !== state.detailReqSeq) return false;
      if (batchName === state.currentBatch && state.reviewSaveSeq !== saveSeqAtStart) {
        if (staleRetry < 2) {
          return await loadBatchDetail(batchName, { ...opts, _staleRetry: staleRetry + 1 });
        }
        return false;
      }
      _applyBatchDetail(detail, {
        keepSpeaker,
        keepOrdinal,
        preserveContextPad,
        autoPlay,
        preserveUndo,
        preserveSelection,
        ensureVisible,
        _fromLoadDetail: true,
      });
      _syncBatchSelectValue();
      return true;
    } catch (err) {
      if (reqId && reqId !== state.detailReqSeq) return false;
      _syncBatchSelectValue();
      toast.error(`加载批次「${batchName}」失败：${err.message}`);
      return false;
    } finally {
      if (ownedLock) {
        if (state.loadingBatch === batchName) {
          state.loadingBatch = null;
        }
        state.batchSwitching = false;
        _syncBatchSelectValue();
        _syncSegmentOpButtons();
      }
    }
  }

  function _applyBatchDetail(
    detail,
    {
      keepSpeaker = false,
      keepOrdinal = null,
      preserveContextPad = null,
      autoPlay = false,
      preserveUndo = false,
      preserveSelection = false,
      ensureVisible = false,
      discardLocalDraft = false,
      _fromLoadDetail = false,
      requestSaveSeq = null,
      prevSpeaker = state.activeSpeaker,
    } = {}
  ) {
    _closeWaveCtxMenu();
    if (!_fromLoadDetail) {
      state.detailReqSeq += 1;
    }
    const batchChanged = state.currentBatch !== detail.name;
    if (batchChanged) {
      _closeActiveReviewModal();
      _resetSeedSaveTracking();
      _clearAllAutoEditSttTimers({ clearTracking: true });
      state.exportSpeakerManual = false;
      state.exportLangManual = false;
    }
    const prevSegs = state.detail?.segments || [];
    const prevSelectedOrdinals = new Set();
    let prevAnchorOrdinal = null;
    if (!batchChanged && preserveSelection) {
      for (const idx of state.selectedSegIndices) {
        const s = prevSegs[idx];
        if (s && s.ordinal != null) prevSelectedOrdinals.add(Number(s.ordinal));
      }
      if (state.lastAnchorSegIdx >= 0 && prevSegs[state.lastAnchorSegIdx]?.ordinal != null) {
        prevAnchorOrdinal = Number(prevSegs[state.lastAnchorSegIdx].ordinal);
      }
    }

    // Protect any unsaved local transcript draft that arrived while detail fetch was in flight
    let pendingDraft = null;
    const hasUnsavedTranscript = state.transcriptDraftSeq > state.transcriptSavedSeq;
    if (!batchChanged && !discardLocalDraft && hasUnsavedTranscript) {
      const dirtyOrd = state.transcriptDraftOrd ?? state.transcriptDirtyOrd;
      if (dirtyOrd !== null && dirtyOrd !== undefined) {
        const dirtyKey = String(dirtyOrd);
        const localRev = state.reviews[dirtyKey];
        if (localRev && typeof localRev === "object") {
          const prevSeg = prevSegs.find((s) => Number(s.ordinal) === Number(dirtyOrd));
          const draftEntry = JSON.parse(JSON.stringify(localRev));
          if (!draftEntry.filename && prevSeg?.filename) {
            draftEntry.filename = prevSeg.filename;
          }
          pendingDraft = {
            ordinal: Number(dirtyOrd),
            key: dirtyKey,
            entry: draftEntry,
            hadTimer: state.saveTimer !== null,
            hasUnsavedTranscript,
            draftSeq: state.transcriptDraftSeq,
          };
        }
      }
    }

    state.currentBatch = detail.name;
    const summaryRow = state.batches.find((b) => b.name === detail.name);
    if (summaryRow) {
      state.loadedBatchSummarySig = _batchSummarySignature(summaryRow);
    } else if (batchChanged) {
      state.loadedBatchSummarySig = "";
    }
    state.detail = detail;
    state.reviews = detail.reviews ? JSON.parse(JSON.stringify(detail.reviews)) : {};
    if (Object.prototype.hasOwnProperty.call(detail, "review_revision")) {
      state.reviewRevision = _normalizeReviewRevision(detail.review_revision);
    } else if (batchChanged) {
      state.reviewRevision = null;
    }
    state.seedOverrides =
      detail.seed_overrides && typeof detail.seed_overrides === "object"
        ? JSON.parse(JSON.stringify(detail.seed_overrides))
        : {};
    if (batchChanged || !preserveUndo) {
      state.undoStack = [];
      if (Array.isArray(detail.structure_undo_ids)) {
        const ids = detail.structure_undo_ids
          .filter((id) => id !== null && id !== undefined && String(id).trim() !== "")
          .slice(-MAX_UNDO);
        for (const opId of ids) {
          state.undoStack.push({
            kind: "batch_edit",
            label: "片段修改",
            opId: String(opId),
            prevOrdinal: null,
            prevSpeaker: undefined,
            affectedPaths: [],
          });
        }
      } else {
        const rawUndoDepth = Number(detail.undo_depth || 0);
        const serverUndoDepth = Number.isFinite(rawUndoDepth)
          ? Math.min(MAX_UNDO, Math.max(0, Math.floor(rawUndoDepth)))
          : 0;
        for (let i = 0; i < serverUndoDepth; i++) {
          state.undoStack.push({
            kind: "batch_edit",
            label: "片段修改",
            opId: null,
            prevOrdinal: null,
            prevSpeaker: undefined,
            affectedPaths: [],
          });
        }
      }
    } else {
      _syncStructureUndoStack(detail);
    }

    state.selectedSegIndices.clear();
    state.lastAnchorSegIdx = -1;

    state.hoveredNeighborSegIdx = -1;
    state.transcriptDirtyOrd = null;
    if (batchChanged || discardLocalDraft) {
      _clearInlineEditState();
      state.transcriptDraftOrd = null;
      state.transcriptSavedSeq = state.transcriptDraftSeq;
      state.reviewSavedSeq = state.reviewDirtySeq;
      _clearAllDirtyReviewOrds();
      state.recentSavedTranscripts.clear();
      state.manualTextVersions.clear();
    }
    if (!batchChanged) {
      _reconcileSttTrackingOnDetail(prevSegs, detail.segments || [], detail.name);
    }
    const recentSavedAppliedKeys = new Set();
    let mergedPendingDraftKey = "";
    if (
      !batchChanged &&
      !discardLocalDraft &&
      requestSaveSeq !== null &&
      requestSaveSeq !== undefined &&
      state.reviewSaveSeq > requestSaveSeq &&
      state.recentSavedTranscripts.size > 0
    ) {
      const segByKey = new Map();
      for (const s of detail.segments || []) {
        if (s && s.ordinal != null) {
          segByKey.set(`${Number(s.ordinal)}\0${String(s.filename || "")}`, s);
        }
      }
      for (const entry of state.recentSavedTranscripts.values()) {
        if (!entry || entry.saveSeq <= requestSaveSeq) continue;
        const matchKey = `${Number(entry.ordinal)}\0${String(entry.filename || "")}`;
        const targetSeg = segByKey.get(matchKey);
        if (!targetSeg) continue;
        const sKey = _segSttKey(targetSeg);
        if (sKey) recentSavedAppliedKeys.add(sKey);
        const key = String(targetSeg.ordinal);
        const srvRev =
          state.reviews[key] && typeof state.reviews[key] === "object"
            ? state.reviews[key]
            : {
                ordinal: targetSeg.ordinal,
                filename: targetSeg.filename,
              };
        if (entry.value !== undefined && srvRev[entry.field] !== entry.value) {
          const mergedRev = { ...srvRev, [entry.field]: entry.value };
          if (entry.field === "partial_text") {
            delete mergedRev.partial_texts;
            delete mergedRev.partial_stt_auto;
          } else if (entry.field === "revised_text") {
            delete mergedRev.boundary_stt_auto;
          }
          state.reviews[key] = mergedRev;
        }
      }
    }
    if (pendingDraft) {
      const targetSeg = (detail.segments || []).find(
        (s) =>
          Number(s.ordinal) === pendingDraft.ordinal &&
          (!pendingDraft.entry.filename || s.filename === pendingDraft.entry.filename)
      );
      if (targetSeg) {
        const srvRev = state.reviews[pendingDraft.key] || {
          ordinal: targetSeg.ordinal,
          filename: targetSeg.filename,
        };
        const isPartial = srvRev.label === "partial" || pendingDraft.entry.label === "partial";
        const field = isPartial ? "partial_text" : "revised_text";
        const localVal = pendingDraft.entry[field];
        const srvVal = srvRev[field];
        if (localVal !== undefined) {
          mergedPendingDraftKey = _segSttKey(targetSeg);
        }
        if (localVal !== undefined && localVal !== srvVal) {
          const mergedRev = { ...srvRev, [field]: localVal };
          if (isPartial) {
            delete mergedRev.partial_texts;
            delete mergedRev.partial_stt_auto;
          } else {
            delete mergedRev.boundary_stt_auto;
          }
          state.reviews[pendingDraft.key] = mergedRev;
          state.transcriptDirtyOrd = pendingDraft.ordinal;
          state.transcriptDraftOrd = pendingDraft.ordinal;
          const draftDirtySeq = _markReviewDirty(pendingDraft.ordinal);
          _markManualTextDirty(pendingDraft.ordinal, draftDirtySeq);
          scheduleSaveReviews(350);
        } else if (pendingDraft.hasUnsavedTranscript) {
          state.transcriptSavedSeq = Math.max(state.transcriptSavedSeq, pendingDraft.draftSeq);
          if (state.transcriptDraftSeq === state.transcriptSavedSeq) {
            state.transcriptDraftOrd = null;
          }
        }
      } else {
        if (pendingDraft.hasUnsavedTranscript || pendingDraft.hadTimer) {
          const sameOrdSeg = (detail.segments || []).find((s) => Number(s.ordinal) === pendingDraft.ordinal);
          toast.warn(
            sameOrdSeg
              ? `#${_padOrd(pendingDraft.ordinal)} 已变更为其他音频文件，未保存的台词草稿未覆盖到新片段`
              : `#${_padOrd(pendingDraft.ordinal)} 已被更新或移除，未保存的台词草稿未覆盖到新片段`,
            4200
          );
        }
        state.transcriptSavedSeq = Math.max(state.transcriptSavedSeq, pendingDraft.draftSeq);
        if (state.transcriptDraftSeq === state.transcriptSavedSeq) {
          state.transcriptDraftOrd = null;
        }
      }
    }

    if (batchChanged || !(detail.segments || []).length || detail.regroup_pending === true) {
      state.seedMode = false;
      if (state.filter === "seeds") state.filter = "all";
    }
    if (detail.regroup_pending === true && state.markMode) {
      _setToolMode(null);
    }
    if (state.recentSttByFile.size > 0) {
      const now = Date.now();
      for (const [k, rec] of [...state.recentSttByFile.entries()]) {
        if (now - rec.ts > 15000 || (rec.batch || rec.ev?.batch) !== detail.name) {
          state.recentSttByFile.delete(k);
          continue;
        }
        const matchedIdx = _findSegmentIndexForSttEvent(rec.ev);
        if (matchedIdx >= 0) {
          const s = detail.segments[matchedIdx];
          const sOrd = Number(s.ordinal);
          const sKey = _segSttKey(s);
          const recTarget = rec.ev.target_field || "text";
          const manualSeq = (sKey && state.manualEditSeqBySeg.get(sKey)) || 0;
          const editedAfterEvent = rec.draftSeq != null && manualSeq > rec.draftSeq;
          const hasPendingManualText = Number.isFinite(sOrd) && state.manualTextVersions.has(sOrd);
          const blockedByLocalManual =
            Boolean(rec.blockedManual) ||
            hasPendingManualText ||
            (mergedPendingDraftKey && sKey === mergedPendingDraftKey) ||
            (sKey && recentSavedAppliedKeys.has(sKey)) ||
            editedAfterEvent;
          if (recTarget === "revised_text" || recTarget === "partial_text") {
            const ordStr = String(s.ordinal);
            const localSig = _sttEditSignature(_rev(s));
            const recEventSig =
              rec.ev.edit_sig !== undefined && rec.ev.edit_sig !== null ? rec.ev.edit_sig : rec.ev.audio_sig;
            const sigMatches = _sttEditSigMatches(localSig, recEventSig);
            const pendingInfo = sKey ? state.autoSttPending.get(sKey) : undefined;
            const hasNewerPending = Boolean(
              pendingInfo &&
                pendingInfo.sig &&
                recEventSig != null &&
                recEventSig !== "" &&
                !_sttEditSigMatches(pendingInfo.sig, recEventSig)
            );
            if (rec.ev.status === "running" && sigMatches) {
              s.stt_pending = true;
            } else if (rec.ev.status === "done" && !hasNewerPending) {
              if (sKey && pendingInfo && (!recEventSig || _sttEditSigMatches(pendingInfo.sig, recEventSig))) {
                state.autoSttPending.delete(sKey);
                state.autoSttRequestDraftSeq.delete(sKey);
              }
              if (sigMatches) {
                const srvRev = state.reviews[ordStr];
                const isManualCached = Boolean(rec.manualTrigger) || rec.ev.auto === false;
                const hasSavedManualOnTarget =
                  !isManualCached &&
                  (recTarget === "partial_text"
                    ? Boolean(String(srvRev?.partial_text ?? "").trim()) && !srvRev?.partial_stt_auto
                    : Boolean(String(srvRev?.revised_text ?? "").trim()) && !srvRev?.boundary_stt_auto);
                if (!blockedByLocalManual && !hasSavedManualOnTarget) {
                  const nextText = String(rec.ev.text || "");
                  const nextLang = rec.ev.language ? String(rec.ev.language).trim() : "";
                  const nextLangSig = rec.ev.language_sig || recEventSig || localSig;
                  const nextSttEditSig = rec.ev.stt_edit_sig || recEventSig || localSig;
                  const samePartialTexts =
                    recTarget !== "partial_text" ||
                    (!Array.isArray(rec.ev.partial_texts)
                      ? !Array.isArray(srvRev?.partial_texts)
                      : JSON.stringify(srvRev?.partial_texts || null) === JSON.stringify(rec.ev.partial_texts));
                  const sameLang =
                    !nextLang ||
                    (srvRev?.language === nextLang && _sttEditSigMatches(srvRev?.language_sig, nextLangSig));
                  const sameSttSig =
                    !nextSttEditSig || _sttEditSigMatches(srvRev?.stt_edit_sig, nextSttEditSig);
                  const alreadyApplied = Boolean(
                    srvRev &&
                      (recTarget === "revised_text"
                        ? srvRev.revised_text === nextText && Boolean(srvRev.boundary_stt_auto)
                        : srvRev.partial_text === nextText && Boolean(srvRev.partial_stt_auto) && samePartialTexts) &&
                      sameLang &&
                      sameSttSig
                  );
                  if (!alreadyApplied) {
                    const rev =
                      srvRev && typeof srvRev === "object"
                        ? srvRev
                        : { ordinal: s.ordinal, filename: s.filename };
                    if (!rev.filename && s.filename) rev.filename = s.filename;
                    if (recTarget === "revised_text") {
                      rev.revised_text = nextText;
                      rev.boundary_stt_auto = true;
                    } else {
                      rev.partial_text = nextText;
                      rev.partial_stt_auto = true;
                      if (Array.isArray(rec.ev.partial_texts)) {
                        rev.partial_texts = rec.ev.partial_texts;
                      } else {
                        delete rev.partial_texts;
                      }
                    }
                    if (nextSttEditSig) {
                      rev.stt_edit_sig = nextSttEditSig;
                    }
                    if (nextLang) {
                      rev.language = nextLang;
                      if (nextLangSig) rev.language_sig = nextLangSig;
                    }
                    state.reviews[ordStr] = rev;
                    if (state.detail?.reviews && typeof state.detail.reviews === "object") {
                      state.detail.reviews[ordStr] = JSON.parse(JSON.stringify(rev));
                    }
                  }
                  if (Object.prototype.hasOwnProperty.call(rec.ev, "review_revision")) {
                    const evRev = _normalizeReviewRevision(rec.ev.review_revision);
                    if (evRev !== null && (state.reviewRevision === null || evRev > state.reviewRevision)) {
                      state.reviewRevision = evRev;
                    }
                  }
                }
                s.stt_pending = false;
              } else if (!localSig) {
                s.stt_pending = false;
              }
            } else if ((rec.ev.status === "cancelled" || rec.ev.status === "error") && !hasNewerPending) {
              if (sKey && pendingInfo && (!recEventSig || _sttEditSigMatches(pendingInfo.sig, recEventSig))) {
                state.autoSttPending.delete(sKey);
                state.autoSttRequestDraftSeq.delete(sKey);
              }
              s.stt_pending = false;
            }
          } else if (rec.ev.status === "running" && !s.text) {
            s.stt_pending = true;
          } else if (rec.ev.status === "done") {
            s.stt_pending = false;
            if (!blockedByLocalManual) {
              const ordStr = String(s.ordinal);
              const nextText = String(rec.ev.text || "");
              s.text = nextText;
              s.raw_text = nextText;
              s.whisper_text = nextText;
              if (s.row && typeof s.row === "object") {
                s.row.text = nextText;
                s.row.whisper_text = nextText;
              }
              if (rec.ev.language) {
                s.language = rec.ev.language;
                if (s.row && typeof s.row === "object") s.row.language = rec.ev.language;
              }
              if (rec.ev.cleared_revised_override === true || rec.ev.cleared_auto_override === true) {
                _clearUneditedRevisedOverride(ordStr, sOrd, s.filename, {
                  clearAny: rec.ev.cleared_revised_override === true,
                });
              }
              const rev = state.reviews[ordStr];
              const hasNoEditSig = !_sttEditSignature(rev);
              const hasEmptyRevisedOverride = Boolean(
                rev &&
                  rev.revised_text !== undefined &&
                  rev.revised_text !== null &&
                  String(rev.revised_text).trim() === ""
              );
              if (rec.ev.cleared_empty_override === true || (hasNoEditSig && hasEmptyRevisedOverride)) {
                if (rev && hasEmptyRevisedOverride) {
                  delete rev.revised_text;
                  delete rev.boundary_stt_auto;
                  if (!_hasDraftPayload(rev)) {
                    delete state.reviews[ordStr];
                  }
                }
                if (state.detail?.reviews && typeof state.detail.reviews === "object") {
                  const detailRev = state.detail.reviews[ordStr];
                  if (
                    detailRev &&
                    detailRev.revised_text !== undefined &&
                    detailRev.revised_text !== null &&
                    String(detailRev.revised_text).trim() === ""
                  ) {
                    delete detailRev.revised_text;
                    delete detailRev.boundary_stt_auto;
                    if (!_hasDraftPayload(detailRev)) {
                      delete state.detail.reviews[ordStr];
                    }
                  }
                }
              }
              if (Object.prototype.hasOwnProperty.call(rec.ev, "review_revision")) {
                const evRev = _normalizeReviewRevision(rec.ev.review_revision);
                if (evRev !== null && (state.reviewRevision === null || evRev > state.reviewRevision)) {
                  state.reviewRevision = evRev;
                }
              }
            }
          } else if (rec.ev.status === "error" || rec.ev.status === "cancelled") {
            s.stt_pending = false;
          }
          state.recentSttByFile.delete(k);
        }
      }
    }
    _syncUndoButton();

    const prevSpeakerBeforeApply = prevSpeaker;
    const spkNames = new Set((detail.speakers || []).map((s) => s.speaker_label).filter(Boolean));
    const hasRemainingPool = spkNames.size > 0 && _remainingSegments(detail.segments).length > 0;
    if (
      !keepSpeaker ||
      (state.activeSpeaker &&
        !(
          state.speakerFilterMode === "unassigned"
            ? hasRemainingPool
            : spkNames.has(state.selectedSpeakerName)
        ))
    ) {
      _setSpeakerFilter("all", "");
    }
    if (state.seedMode && spkNames.size > 0 && _isNonSeedableSpeaker(state.activeSpeaker)) {
      state.seedMode = false;
      if (state.filter === "seeds") state.filter = "all";
    }
    if (ensureVisible && keepOrdinal !== null && keepOrdinal !== undefined) {
      const targetSeg = (detail.segments || []).find((s) => Number(s.ordinal) === Number(keepOrdinal));
      if (targetSeg) {
        if (state.activeSpeaker && !_segMatchesActiveSpeaker(targetSeg)) {
          if (spkNames.has(targetSeg.speaker_label)) {
            _setSpeakerFilter("speaker", targetSeg.speaker_label);
          } else if (hasRemainingPool && _isRemainingSegment(targetSeg)) {
            _setSpeakerFilter("unassigned", "");
          } else {
            _setSpeakerFilter("all", "");
          }
        }
        if (state.seedMode && (_isNonSeedableSpeaker(state.activeSpeaker) || !targetSeg.is_seed)) {
          state.seedMode = false;
          if (state.filter === "seeds") state.filter = "all";
        }
        if (state.filter !== "all" && !_matchesFilter(targetSeg, state.filter)) {
          state.filter = "all";
        }
        const q = state.search.trim().toLowerCase();
        if (q) {
          const hay = `${targetSeg.ordinal} #${targetSeg.ordinal} ${targetSeg.speaker_label || ""} ${targetSeg.filename || ""} ${_displayText(targetSeg)}`.toLowerCase();
          if (!hay.includes(q)) {
            state.search = "";
            const searchInput = container.querySelector("#rev-search-input");
            if (searchInput) searchInput.value = "";
          }
        }
      }
    }

    // Auto-select language hint from batch ONLY when switching to a new batch (or unset),
    // preserving user's manual export language selection on same-batch refresh/reconnect.
    const expLangSel = container.querySelector("#exp-lang");
    if (expLangSel && (batchChanged || (!state.exportLangManual && !String(expLangSel.value || "").trim()))) {
      const sovitsLangMap = { ja: "JA", zh: "ZH", en: "EN", ko: "KO", yue: "YUE" };
      const uniqueLangs = [
        ...new Set(
          (Array.isArray(detail.languages) ? detail.languages : [])
            .map((x) => String(x || "").trim().toLowerCase())
            .filter((x) => x && x !== "auto")
        ),
      ];
      if (uniqueLangs.length === 1) {
        const mapped = sovitsLangMap[uniqueLangs[0]];
        if (mapped) {
          expLangSel.value = mapped;
          expLangSel.title = `已按批次语种自动选择 ${mapped}`;
        } else {
          expLangSel.value = "auto";
          const info = _formatLanguageDisplay(uniqueLangs[0]);
          expLangSel.title = `检测到语种 ${info ? info.label : uniqueLangs[0].toUpperCase()}（非 GPT-SoVITS 5 语种，导出自动设为 auto 保留原语种）`;
        }
      } else if (uniqueLangs.length > 1) {
        expLangSel.value = "auto";
        expLangSel.title = `检测到多语种（${uniqueLangs.map((c) => c.toUpperCase()).join(" / ")}），导出自动设为 auto`;
      } else {
        expLangSel.value = "auto";
        expLangSel.title = "导出语种标记（选 auto 时保留各句检测语种）";
      }
    }

    const speakerUnchanged = prevSpeakerBeforeApply === state.activeSpeaker;
    _syncExportSpeakerState({
      preserveManual: !batchChanged && (speakerUnchanged || state.exportSpeakerManual),
      resetForNewBatch: batchChanged,
    });
    _syncExportVideoState({ resetChecked: batchChanged });
    if (batchChanged || !speakerUnchanged) {
      if (state.seedMode) {
        _syncSeedExportName();
      } else {
        const seedNameEl = container.querySelector("#seed-exp-name");
        if (seedNameEl) seedNameEl.value = "";
      }
    }
    if (!batchChanged && preserveSelection && speakerUnchanged && prevSelectedOrdinals.size > 0) {
      const nextSegs = detail.segments || [];
      const ordToIdx = new Map();
      for (let i = 0; i < nextSegs.length; i++) {
        if (nextSegs[i]?.ordinal != null) ordToIdx.set(Number(nextSegs[i].ordinal), i);
      }
      for (const ord of prevSelectedOrdinals) {
        const mapped = ordToIdx.get(ord);
        if (mapped !== undefined && (!state.activeSpeaker || _segMatchesActiveSpeaker(nextSegs[mapped]))) {
          state.selectedSegIndices.add(mapped);
        }
      }
      if (state.selectedSegIndices.size > 0 && prevAnchorOrdinal !== null && ordToIdx.has(prevAnchorOrdinal)) {
        const mappedAnchor = ordToIdx.get(prevAnchorOrdinal);
        if (!state.activeSpeaker || _segMatchesActiveSpeaker(nextSegs[mappedAnchor])) {
          state.lastAnchorSegIdx = mappedAnchor;
        }
      }
    }
    _renderSpeakerStrip();
    _renderFilterChips();
    _renderDecisionGrid();
    _renderExportFooter();
    _renderMultiSelectBar();
    _rebuildFiltered(false);

    let nextIdx = -1;
    if (keepOrdinal !== null && keepOrdinal !== undefined) {
      nextIdx = (detail.segments || []).findIndex((s) => Number(s.ordinal) === Number(keepOrdinal));
    }
    if (
      nextIdx >= 0 &&
      ((_isRemainingSpeakerActive() && !state.filteredIndices.includes(nextIdx)) ||
        (state.activeSpeaker && !_segMatchesActiveSpeaker(detail.segments[nextIdx])))
    ) {
      nextIdx = -1;
    }
    if (nextIdx < 0 && state.filteredIndices.length > 0) {
      nextIdx = state.filteredIndices[0];
    }
    state.currentSegIndex = nextIdx;
    _renderAll();
    if (nextIdx >= 0) {
      selectSegment(nextIdx, autoPlay, { overridePad: preserveContextPad, force: true });
    } else {
      deck.setNeighbors([]);
      deck.load({ path: "" });
      _syncVideoSource(null);
    }
  }

  // ============================================================================
  // Review Mutations (Decisions, Boundaries, Partial Intervals, Transcript)
  // ============================================================================

  function _handleBoundaryChange(leftDelta, rightDelta) {
    const seg = _seg();
    if (!seg || _isInteractionLocked()) return;
    if (_isRegroupPending()) {
      const adj = _rev(seg)?.boundary_adjust;
      deck.setBoundaryDeltas(Number(adj?.left_delta || 0), Number(adj?.right_delta || 0));
      toast.warn(REGROUP_PENDING_HINT);
      return;
    }
    const ordStr = String(seg.ordinal);
    _pushUndo([ordStr]);
    const prev = state.reviews[ordStr];
    const prevSig = _sttEditSignature(prev);
    const entry = prev
      ? { ...prev }
      : {
          ordinal: seg.ordinal,
          filename: seg.filename,
        };
    const cleanL = Math.abs(Number(leftDelta) || 0) <= 1e-4 ? 0 : Number(Number(leftDelta).toFixed(4));
    const cleanR = Math.abs(Number(rightDelta) || 0) <= 1e-4 ? 0 : Number(Number(rightDelta).toFixed(4));
    const isZero = cleanL === 0 && cleanR === 0;
    if (isZero) {
      _cancelAutoEditStt(seg);
      delete entry.boundary_adjust;
    } else {
      entry.boundary_adjust = {
        left_delta: cleanL,
        right_delta: cleanR,
      };
    }
    const nextSig = _sttEditSignature(entry);
    if (prevSig !== nextSig) {
      _invalidateEditTextForSigChange(entry, seg);
    }
    if (isZero && !_hasDraftPayload(entry)) {
      delete state.reviews[ordStr];
    } else {
      state.reviews[ordStr] = entry;
    }
    if (isZero && state.reviews[ordStr]?.label !== "partial") {
      _clearPendingEditSttState(seg);
    }
    _markReviewDirty(seg.ordinal);
    _rebuildFiltered(true);
    _renderDeck();
    if (!(state.detail?.speakers || []).some((s) => s.speaker_label)) {
      _renderSpeakerStrip();
    }
    if (!seg.video_is_clip && state.videoPreviewEnabled) {
      _syncVideoSource(seg);
    }
    scheduleSaveReviews(200);
    if (!isZero || state.reviews[ordStr]?.label === "partial") {
      _scheduleAutoEditStt(seg);
    } else if (prevSig && !nextSig) {
      _scheduleAutoRawSttIfEmpty(seg);
    }
    if (prevSig !== nextSig && state.reviews[ordStr]?.label === "partial") {
      const segPath = seg.path || seg.file || seg.audio_file || "";
      const dur = segPath && deck.path === segPath && deck.duration > 0 ? deck.duration : Math.max(0, Number(seg.duration || 0));
      _warnIfPartialTextCountMismatch(
        state.reviews[ordStr],
        dur,
        _getIntervals(state.reviews[ordStr]),
        cleanL,
        dur + cleanR
      );
    }
  }

  async function _resetBoundaryAdjust() {
    const seg = _seg();
    if (!seg || _isInteractionLocked()) return;
    if (_isRegroupPending()) {
      toast.warn(REGROUP_PENDING_HINT);
      return;
    }
    const ordStr = String(seg.ordinal);
    const prev = state.reviews[ordStr];
    const adj = prev?.boundary_adjust && typeof prev.boundary_adjust === "object" ? prev.boundary_adjust : null;
    const hasStored = Boolean(
      adj && (Math.abs(Number(adj.left_delta || 0)) > 1e-4 || Math.abs(Number(adj.right_delta || 0)) > 1e-4)
    );
    const hasDeck = Math.abs(deck.leftDelta || 0) > 1e-4 || Math.abs(deck.rightDelta || 0) > 1e-4;
    if (!hasStored && !hasDeck && !adj) {
      toast.info("当前已是原始边界", 1500);
      return;
    }
    const dur = deck.duration || seg.duration || 0;
    if (prev?.label === "partial" && !hasValidKeepSegment(dur, _getIntervals(prev), 0, dur)) {
      toast.warn("重置回原始边界后与混入区间重叠，剩余有效保留段不足 0.35 秒");
      return;
    }

    const batchAtStart = state.currentBatch;
    _cancelAutoEditStt(seg);
    _pushUndo([ordStr]);
    let prevSig = "";
    let boundarySigChanged = false;
    if (prev) {
      prevSig = _sttEditSignature(prev);
      if (prev.boundary_adjust) {
        delete prev.boundary_adjust;
      }
      const nextSig = _sttEditSignature(prev);
      if (prevSig !== nextSig) {
        boundarySigChanged = true;
        _invalidateEditTextForSigChange(prev, seg);
      }
      if (!_hasDraftPayload(prev)) {
        delete state.reviews[ordStr];
      }
    }
    _markReviewDirty(seg.ordinal);
    const stillPartial = Boolean(state.reviews[ordStr]?.label === "partial");
    if (!stillPartial) {
      _clearPendingEditSttState(seg);
    }
    deck.setBoundaryDeltas(0, 0);
    _rebuildFiltered(true);
    _renderDeck();
    if (!(state.detail?.speakers || []).some((s) => s.speaker_label)) {
      _renderSpeakerStrip();
    }
    if (!seg.video_is_clip && state.videoPreviewEnabled) {
      _syncVideoSource(seg);
    }
    const saved = await saveReviewsNow(true);
    toast.success("已重置回原始边界", 2000);
    if (stillPartial && boundarySigChanged && state.reviews[ordStr]?.label === "partial") {
      _warnIfPartialTextCountMismatch(state.reviews[ordStr], dur, _getIntervals(state.reviews[ordStr]), 0, dur);
    }
    deck.play(0, false, { previewToEdge: false });
    if (stillPartial) {
      _scheduleAutoEditStt(seg);
    } else if (saved && state.currentBatch === batchAtStart && prevSig && !_sttEditSignature(state.reviews[ordStr])) {
      const liveSeg = _locateLiveSegByKey(_segSttKey(seg, batchAtStart), seg.ordinal, seg.filename) || seg;
      _scheduleAutoRawSttIfEmpty(liveSeg, { delayMs: 150 });
    }
  }

  function _handleIntervalsChange(intervals) {
    const seg = _seg();
    if (!seg || _isInteractionLocked()) return;
    const ordStr = String(seg.ordinal);
    if (_isRegroupPending()) {
      deck.setIntervals(_getIntervals(state.reviews[ordStr]));
      toast.warn(REGROUP_PENDING_HINT);
      return;
    }
    if (!intervals || !intervals.length) {
      _clearPartialIntervals();
      return;
    }
    if (_isSpeakerAttributionView() && !_hasConcreteSpeakerAttribution(seg, _rev(seg))) {
      deck.setIntervals(_getIntervals(state.reviews[ordStr]));
      toast.warn("请先选择归属人物，再标记部分混入");
      return;
    }
    const prev = state.reviews[ordStr] || {};
    const { dur, effStart, effEnd } = _segEffectiveBounds(seg, prev);
    const merged = mergeIntervals(intervals, dur);
    if (!merged.length) {
      toast.warn("污染区间过短（单段需至少 0.01 秒），未应用标记");
      deck.setIntervals(_getIntervals(state.reviews[ordStr]));
      return;
    }
    if (!hasValidKeepSegment(dur, merged, effStart, effEnd)) {
      toast.warn(
        _isSpeakerAttributionView()
          ? "保留段不足 0.35 秒或污染区间覆盖了整句，请改标重叠或跳过"
          : "保留段不足 0.35 秒或污染区间覆盖了整句，请改选 [2] 非目标"
      );
      deck.setIntervals(_getIntervals(state.reviews[ordStr]));
      return;
    }
    const wasSeedBlocked = _isSeedBlockedLabel(prev.label);
    _pushUndo([ordStr], { includeSeedState: wasSeedBlocked });
    const prevSig = _sttEditSignature(prev);
    const keepManualRevisedText = prev.revised_text !== undefined && !prev.boundary_stt_auto;
    const nextEntry = {
      ...(keepManualRevisedText ? { revised_text: prev.revised_text } : {}),
      ...(prev.boundary_adjust ? { boundary_adjust: prev.boundary_adjust } : {}),
      ...(prev.notes !== undefined && prev.notes !== null ? { notes: prev.notes } : {}),
      partial_text: "",
      ordinal: seg.ordinal,
      filename: seg.filename,
      label: "partial",
      partial_intervals: merged,
      partial_start: merged[0][0],
      partial_end: merged[0][1],
    };
    const nextSig = _sttEditSignature(nextEntry);
    if (prevSig !== nextSig) {
      _invalidateEditTextForSigChange(nextEntry, seg, { keepRevisedText: true });
    } else {
      nextEntry.partial_text = prev.partial_text || "";
      if (Array.isArray(prev.partial_texts)) {
        nextEntry.partial_texts = JSON.parse(JSON.stringify(prev.partial_texts));
      }
      if (prev.partial_stt_auto) nextEntry.partial_stt_auto = true;
      if (prev.stt_edit_sig !== undefined) nextEntry.stt_edit_sig = prev.stt_edit_sig;
      if (prev.language) nextEntry.language = prev.language;
      if (prev.language_sig !== undefined) nextEntry.language_sig = prev.language_sig;
    }
    state.reviews[ordStr] = nextEntry;
    if (wasSeedBlocked) {
      _restoreAutoSeedIfNeeded(seg, ordStr);
    }
    _markReviewDirty(seg.ordinal);
    deck.setIntervals(merged);
    _rebuildFiltered(true);
    _renderDeck();
    if (wasSeedBlocked) _updateSeedStats();
    scheduleSaveReviews(150);
    if (prevSig !== nextSig || !String(nextEntry.partial_text ?? "").trim()) {
      _scheduleAutoEditStt(seg);
    }
    toast.success(`已标记污染区间：${merged.map(([a, b]) => `${a.toFixed(2)}–${b.toFixed(2)}s`).join("; ")}`);
    _warnIfPartialTextCountMismatch(state.reviews[ordStr], dur, merged, effStart, effEnd);
  }

  function _clearPartialIntervals() {
    const seg = _seg();
    if (!seg || _isInteractionLocked()) return;
    if (_isRegroupPending()) {
      toast.warn(REGROUP_PENDING_HINT);
      return;
    }
    const ordStr = String(seg.ordinal);
    const prev = state.reviews[ordStr];
    const prevSig = _sttEditSignature(prev);
    _cancelAutoEditStt(seg);
    let hasNonZeroBoundary = false;
    if (prev && prev.label === "partial") {
      _pushUndo([ordStr]);
      const next = { ...prev };
      delete next.label;
      delete next.partial_intervals;
      delete next.partial_start;
      delete next.partial_end;
      delete next.partial_text;
      delete next.partial_texts;
      delete next.partial_stt_auto;
      delete next.stt_edit_sig;
      const nextSig = _sttEditSignature(next);
      if (next.language_sig && !_sttEditSigMatches(nextSig, next.language_sig)) {
        delete next.language;
        delete next.language_sig;
      }
      hasNonZeroBoundary = Boolean(nextSig);
      if (!_hasDraftPayload(next)) {
        delete state.reviews[ordStr];
      } else {
        state.reviews[ordStr] = next;
      }
      _markReviewDirty(seg.ordinal);
      _clearPendingEditSttState(seg);
      scheduleSaveReviews(150);
    } else if (!_sttEditSignature(prev)) {
      _clearPendingEditSttState(seg);
    }
    deck.setIntervals([]);
    _rebuildFiltered(true);
    _renderDeck();
    if (hasNonZeroBoundary) {
      _scheduleAutoEditStt(seg);
    } else if (prevSig && !_sttEditSignature(state.reviews[ordStr])) {
      _scheduleAutoRawSttIfEmpty(seg);
    }
    toast.info("已清除当前片段的污染区间");
  }

  async function applyDecision(label) {
    const seg = _seg();
    if (!seg || _isInteractionLocked()) return;
    if (_isRegroupPending()) {
      toast.warn(REGROUP_PENDING_HINT);
      return;
    }
    const ordStr = String(seg.ordinal);
    const prev = state.reviews[ordStr] || {};

    if (label === "partial") {
      if (_isSpeakerAttributionView() && !_hasConcreteSpeakerAttribution(seg, prev)) {
        toast.warn("请先选择归属人物，再标记部分混入");
        return;
      }
      await _openPartialModal(seg, prev);
      return;
    }

    const posBefore = state.filteredIndices.indexOf(state.currentSegIndex);
    const nextCandidate =
      posBefore >= 0 && posBefore + 1 < state.filteredIndices.length
        ? state.filteredIndices[posBefore + 1]
        : posBefore > 0
        ? state.filteredIndices[posBefore - 1]
        : -1;

    const nextSeedBlocked = _isSeedBlockedLabel(label);
    const prevSeedBlocked = _isSeedBlockedLabel(prev.label);
    const affectsSeedState = nextSeedBlocked || prevSeedBlocked;
    _pushUndo([ordStr], { includeSeedState: affectsSeedState });
    const entry = {
      ordinal: seg.ordinal,
      filename: seg.filename,
      label,
    };
    if (prev.revised_text !== undefined && prev.revised_text !== null) entry.revised_text = prev.revised_text;
    if (prev.boundary_stt_auto) entry.boundary_stt_auto = true;
    if (prev.boundary_adjust) entry.boundary_adjust = prev.boundary_adjust;
    if (prev.notes !== undefined && prev.notes !== null) entry.notes = prev.notes;
    const entrySig = _sttEditSignature(entry);
    if (entrySig) {
      if (prev.stt_edit_sig && _sttEditSigMatches(entrySig, prev.stt_edit_sig)) {
        entry.stt_edit_sig = prev.stt_edit_sig;
      }
      if (prev.language && prev.language_sig && _sttEditSigMatches(entrySig, prev.language_sig)) {
        entry.language = prev.language;
        entry.language_sig = prev.language_sig;
      }
    }
    state.reviews[ordStr] = entry;
    if (nextSeedBlocked) {
      if (seg.seed_auto === true) {
        seg._seedAutoBeforeWrong = true;
      }
      if (Object.prototype.hasOwnProperty.call(seg, "seed_auto")) {
        seg.seed_auto = false;
      }
      if (state.seedOverrides[ordStr] !== true) {
        seg.is_seed = false;
      }
    } else if (prevSeedBlocked) {
      _restoreAutoSeedIfNeeded(seg, ordStr);
    }
    _markReviewDirty(seg.ordinal);
    const prevSig = _sttEditSignature(prev);
    const shouldRetranscribeBoundary = Boolean(
      prev.label === "partial" && !REJECT_LABELS.has(label) && entrySig
    );
    if (prev.label === "partial" || REJECT_LABELS.has(label)) {
      _cancelAutoEditStt(seg);
      if (REJECT_LABELS.has(label) || !entrySig || shouldRetranscribeBoundary) {
        _clearPendingEditSttState(seg);
      }
    }

    deck.setIntervals([]);
    _rebuildFiltered(true);
    _renderDeck();
    _updateSeedStats();
    scheduleSaveReviews(200);
    if (shouldRetranscribeBoundary) {
      _scheduleAutoEditStt(seg);
    } else if (prevSig && !entrySig && !REJECT_LABELS.has(label)) {
      _scheduleAutoRawSttIfEmpty(seg);
    }

    if (store.settings.auto_next_on_rate) {
      if (state.filteredIndices.includes(state.currentSegIndex)) {
        stepSegment(1);
      } else if (nextCandidate >= 0 && state.filteredIndices.includes(nextCandidate)) {
        selectSegment(nextCandidate, true);
      } else if (state.filteredIndices.length > 0) {
        selectSegment(state.filteredIndices[0], true);
      } else {
        _clearCurrentSelection();
      }
    }
  }

  function clearCurrentDecisionLabel() {
    const seg = _seg();
    if (!seg || _isInteractionLocked()) return;
    if (_isRegroupPending()) {
      toast.warn(REGROUP_PENDING_HINT);
      return;
    }
    const ordStr = String(seg.ordinal);
    const prev = state.reviews[ordStr];
    if (!prev?.label) return;

    const wasPartial = prev.label === "partial";
    const wasSeedBlocked = _isSeedBlockedLabel(prev.label);
    const prevSig = _sttEditSignature(prev);
    _pushUndo([ordStr], { includeSeedState: wasSeedBlocked });
    const next = { ...prev };
    delete next.label;
    delete next.partial_intervals;
    delete next.partial_start;
    delete next.partial_end;
    delete next.partial_text;
    delete next.partial_texts;
    delete next.partial_stt_auto;
    const nextSig = _sttEditSignature(next);
    if (prevSig !== nextSig) {
      _cancelAutoEditStt(seg);
    }
    if (next.stt_edit_sig && !_sttEditSigMatches(nextSig, next.stt_edit_sig)) {
      delete next.stt_edit_sig;
    }
    if (next.language_sig && !_sttEditSigMatches(nextSig, next.language_sig)) {
      delete next.language;
      delete next.language_sig;
    }
    const hasNonZeroBoundary = Boolean(nextSig);
    if (!_hasDraftPayload(next)) {
      delete state.reviews[ordStr];
    } else {
      state.reviews[ordStr] = next;
    }
    if (wasSeedBlocked) {
      _restoreAutoSeedIfNeeded(seg, ordStr);
    }
    _markReviewDirty(seg.ordinal);
    if (prevSig !== nextSig) {
      _clearPendingEditSttState(seg);
    }

    deck.setIntervals([]);
    _rebuildFiltered(true);
    _renderDeck();
    _updateSeedStats();
    scheduleSaveReviews(200);
    if (wasPartial && hasNonZeroBoundary) {
      _scheduleAutoEditStt(seg);
    } else if (prevSig && !hasNonZeroBoundary) {
      _scheduleAutoRawSttIfEmpty(seg);
    }
  }

  async function assignOrConfirmSpeakerInAllView(targetSpeaker) {
    const seg = _seg();
    const target = String(targetSpeaker || "").trim();
    if (!state.currentBatch || _isInteractionLocked() || !seg || !target) {
      _syncDecisionGridState();
      return;
    }
    const rev = _rev(seg);
    const isPartial = rev?.label === "partial";
    const isSameConcreteSpeaker =
      !_isMinorSpeakerLabel(seg.speaker_label, seg.speaker_kind) &&
      String(seg.speaker_label || "").trim() === target;

    if (isPartial && isSameConcreteSpeaker) {
      toast.info(`当前已归属「${target}」并含混入区，如需去掉混入请点「清除混入」`, 2400);
      _syncDecisionGridState(seg);
      return;
    }
    if (!isPartial && _confirmedSpeakerInAllView(seg, rev) === target) {
      clearCurrentDecisionLabel();
      return;
    }
    if (!isPartial && isSameConcreteSpeaker) {
      await applyDecision("correct");
      return;
    }
    if (!_isBatchStructureEditable()) {
      toast.warn(_structEditLockHint());
      _syncDecisionGridState();
      return;
    }

    const opSnap = {
      batchId: state.currentBatch,
      ordinal: seg.ordinal,
      target,
      affectedPath: seg.path || seg.file || seg.audio_file || "",
      prevOrd: seg.ordinal,
      prevSpeaker: state.activeSpeaker,
      prevFilter: state.filter,
      prevSearch: state.search,
      prevSeedMode: state.seedMode,
      savedPad: state.activeContextPad,
      savedCust: state.contextPadCustomized,
      isPartial,
    };

    const isRemainingView = _isRemainingSpeakerActive();
    const posBefore = state.filteredIndices.indexOf(state.currentSegIndex);
    const nextSegIdx =
      posBefore >= 0 && posBefore + 1 < state.filteredIndices.length
        ? state.filteredIndices[posBefore + 1]
        : isRemainingView && posBefore > 0
        ? state.filteredIndices[posBefore - 1]
        : -1;
    const shouldAdvance = (!isPartial && store.settings.auto_next_on_rate) || isRemainingView;
    const nextKeepOrd =
      shouldAdvance && nextSegIdx >= 0 && state.detail?.segments?.[nextSegIdx]
        ? state.detail.segments[nextSegIdx].ordinal
        : opSnap.ordinal;

    deck.cancelDrag?.();
    state.segmentOpBusy = true;
    _syncSegmentOpButtons();
    try {
      const saved = await flushPendingSave();
      if (!saved) {
        _syncDecisionGridState();
        return;
      }
      if (!(await flushSeedSaves())) {
        toast.error("选种状态保存存在失败，已取消改归人物，请确认后重试");
        _syncDecisionGridState();
        return;
      }
      const requestSaveSeq = state.reviewSaveSeq;
      const res = await api.post(`/api/batches/${encodeURIComponent(opSnap.batchId)}/segments/reassign`, {
        ordinals: [opSnap.ordinal],
        target_speaker: opSnap.target,
      });
      const updated = res?.detail || res;
      if (updated) {
        _applyBatchDetail(updated, {
          keepSpeaker: true,
          keepOrdinal: nextKeepOrd,
          preserveUndo: true,
          autoPlay: Boolean(!opSnap.isPartial && store.settings.auto_next_on_rate && nextKeepOrd !== opSnap.ordinal),
          requestSaveSeq,
        });
      }
      _pushBatchEditUndo({
        label: opSnap.isPartial ? `改归 ${opSnap.target}（保留混入）` : `归入 ${opSnap.target}`,
        opId: res?.op_id ?? res?.undo_op_id ?? null,
        syncDetail: updated || null,
        prevOrdinal: opSnap.prevOrd,
        prevSpeaker: opSnap.prevSpeaker,
        prevFilter: opSnap.prevFilter,
        prevSearch: opSnap.prevSearch,
        prevSeedMode: opSnap.prevSeedMode,
        prevContextPad: opSnap.savedPad,
        prevContextPadCustomized: opSnap.savedCust,
        affectedPaths: [opSnap.affectedPath].filter(Boolean),
      });
      toast.success(
        opSnap.isPartial ? `已改归「${opSnap.target}」（保留部分混入）` : `已确认为「${opSnap.target}」`,
        1800
      );
    } catch (err) {
      toast.error(`确认人物失败：${err.message}`);
      _syncDecisionGridState();
    } finally {
      state.segmentOpBusy = false;
      _syncSegmentOpButtons();
    }
  }

  function stepSegment(delta) {
    if (_isInteractionLocked() || !state.filteredIndices.length) return;
    const pos = state.filteredIndices.indexOf(state.currentSegIndex);
    if (pos < 0) {
      selectSegment(state.filteredIndices[0], true);
      return;
    }
    const nextPos = pos + delta;
    if (nextPos >= 0 && nextPos < state.filteredIndices.length) {
      selectSegment(state.filteredIndices[nextPos], true);
    }
  }

  // ============================================================================
  // Segment STT Events
  // ============================================================================

  function _findSegmentIndexForSttEvent(ev) {
    const segs = state.detail?.segments;
    if (!Array.isArray(segs) || !ev) return -1;
    const evFile = _normSttPath(ev.audio_file);
    const evOrd = ev.ordinal != null && String(ev.ordinal).trim() !== "" ? Number(ev.ordinal) : NaN;
    const hasOrd = Number.isFinite(evOrd);
    const matchOrd = (s) => s?.ordinal != null && String(s.ordinal).trim() !== "" && Number(s.ordinal) === evOrd;
    if (evFile) {
      const matchAll = (pred) => {
        const indices = [];
        for (let i = 0; i < segs.length; i += 1) {
          if (segs[i] && pred(segs[i])) indices.push(i);
        }
        return indices;
      };
      const byExact = matchAll(
        (s) =>
          _normSttPath(s.relative) === evFile ||
          _normSttPath(s.audio_file) === evFile ||
          _normSttPath(s.file) === evFile ||
          _normSttPath(s.path) === evFile
      );
      if (hasOrd && byExact.length) {
        const hit = byExact.find((i) => matchOrd(segs[i]));
        if (hit !== undefined) return hit;
      }

      const suffix = evFile.startsWith("/") ? evFile : `/${evFile}`;
      const bySuffix = matchAll(
        (s) => _normSttPath(s.path).endsWith(suffix) || _normSttPath(s.relative).endsWith(suffix)
      );
      if (hasOrd && bySuffix.length) {
        const hit = bySuffix.find((i) => matchOrd(segs[i]));
        if (hit !== undefined) return hit;
      }

      const evBase = !evFile.includes("/") ? basename(evFile) : "";
      const byBase = evBase
        ? matchAll((s) => (s.filename || basename(s.relative || s.path || s.audio_file || "")) === evBase)
        : [];
      if (hasOrd && byBase.length) {
        const hit = byBase.find((i) => matchOrd(segs[i]));
        if (hit !== undefined) return hit;
      }

      // Path-only fallback (e.g. after structural edit or ordinal-less event): ONLY when unique in batch
      if (byExact.length === 1) return byExact[0];
      if (byExact.length > 1) return -1;
      if (bySuffix.length === 1) return bySuffix[0];
      if (bySuffix.length > 1) return -1;
      if (evFile.includes("/")) return -1;
      if (byBase.length === 1) return byBase[0];
      return -1;
    }
    return hasOrd ? segs.findIndex(matchOrd) : -1;
  }

  function _recordSttTerminalEvent(seg, ev, eventKey) {
    const termSeq = ++sttTerminalEventSeq;
    const batchName = ev?.batch || state.currentBatch;
    const sKey = seg ? _segSttKey(seg, batchName) : "";
    if (sKey) {
      state.sttTerminalSeqBySeg.set(sKey, termSeq);
      state.sttStartPending.delete(sKey);
    }
    if (eventKey && eventKey !== sKey) {
      state.sttTerminalSeqBySeg.set(eventKey, termSeq);
      state.sttStartPending.delete(eventKey);
    }
    const ordVal = seg?.ordinal ?? ev?.ordinal;
    const ordKey = _sttOrdKey(ordVal, batchName);
    if (ordKey) {
      state.sttTerminalSeqBySeg.set(ordKey, termSeq);
      state.sttStartPending.delete(ordKey);
    }
  }

  function _handleSegmentSttEvent(ev) {
    if (!ev) return;
    const isTerminalStatus = ev.status === "done" || ev.status === "error" || ev.status === "cancelled";
    const batchMatches = Boolean(
      state.detail &&
        (ev.batch === state.currentBatch ||
          (ev.batch_path && state.detail.path && String(ev.batch_path) === String(state.detail.path)))
    );
    if (!batchMatches) {
      if (isTerminalStatus && ev.batch && ev.batch === state.loadingBatch) {
        _cacheRecentSttEvent(ev);
      }
      return;
    }
    const eventKey = _eventSttKey(ev);
    const segIdx = _findSegmentIndexForSttEvent(ev);
    if (segIdx < 0) {
      if (isTerminalStatus) _recordSttTerminalEvent(null, ev, eventKey);
      _cacheRecentSttEvent(ev);
      return;
    }

    const seg = state.detail.segments[segIdx];
    const segKey = _segSttKey(seg);
    if (isTerminalStatus) {
      _recordSttTerminalEvent(seg, ev, eventKey);
    }
    const isCurrent = segIdx === state.currentSegIndex;
    const targetField = ev.target_field || "text";
    const isEditField = targetField === "revised_text" || targetField === "partial_text";
    const eventSig = ev.edit_sig !== undefined && ev.edit_sig !== null ? ev.edit_sig : ev.audio_sig;

    if (isEditField) {
      const segOrd = Number(seg.ordinal);
      const ordStr = String(seg.ordinal);
      const curRev = state.reviews[ordStr];
      const localSig = _sttEditSignature(curRev);
      const sigMatches = _sttEditSigMatches(localSig, eventSig);
      const pendingInfo = segKey ? state.autoSttPending.get(segKey) : undefined;
      const hasNewerPending = Boolean(
        pendingInfo &&
          pendingInfo.sig &&
          eventSig != null &&
          eventSig !== "" &&
          !_sttEditSigMatches(pendingInfo.sig, eventSig)
      );

      if (ev.status === "running") {
        if (!sigMatches) return;
        _deleteRecentSttForSeg(seg, seg.ordinal, eventKey);
        seg.stt_pending = true;
        if (segKey && (!pendingInfo || !_sttEditSigMatches(pendingInfo.sig, eventSig))) {
          state.autoSttPending.set(segKey, {
            sig: localSig,
            token: pendingInfo?.token ?? 0,
            manual: ev.auto === false,
          });
        } else if (segKey && pendingInfo && ev.auto === false && !pendingInfo.manual) {
          pendingInfo.manual = true;
        }
        _renderVirtualRows();
        if (isCurrent) {
          _setSaveIndicator("stt", "STT 识别中…");
        }
        _syncSttButton();
        return;
      }

      if (ev.status === "cancelled") {
        if (hasNewerPending) return;
        _deleteRecentSttForSeg(seg, seg.ordinal, eventKey);
        seg.stt_pending = false;
        if (segKey && pendingInfo && (!eventSig || _sttEditSigMatches(pendingInfo.sig, eventSig))) {
          state.autoSttPending.delete(segKey);
        }
        if (segKey && (sigMatches || !localSig)) {
          state.autoSttRequestDraftSeq.delete(segKey);
        }
        if (Object.prototype.hasOwnProperty.call(ev, "review_revision")) {
          const evRev = _normalizeReviewRevision(ev.review_revision);
          if (evRev !== null) state.reviewRevision = evRev;
        }
        _renderVirtualRows();
        if (isCurrent && !state.saveTimer) {
          _setSaveIndicator("", "就绪");
        }
        _syncSttButton();
        return;
      }

      if (ev.status === "done") {
        if (hasNewerPending) return;
        seg.stt_pending = false;
        if (segKey && pendingInfo && (!eventSig || _sttEditSigMatches(pendingInfo.sig, eventSig))) {
          state.autoSttPending.delete(segKey);
        }
        if (!sigMatches) {
          _renderVirtualRows();
          if (isCurrent && !state.saveTimer) {
            _setSaveIndicator("", "就绪");
          }
          _syncSttButton();
          return;
        }

        const reqDraftSeq = segKey ? state.autoSttRequestDraftSeq.get(segKey) : undefined;
        if (segKey) state.autoSttRequestDraftSeq.delete(segKey);
        const segManualSeq = (segKey && state.manualEditSeqBySeg.get(segKey)) || 0;
        const hasPendingManualText = Number.isFinite(segOrd) && state.manualTextVersions.has(segOrd);
        const isInlineDirtyOnSeg = Boolean(
          state.inlineEditOrd !== null &&
            Number(state.inlineEditOrd) === segOrd &&
            state.inlineEditDraftVal !== state.inlineEditInitialVal
        );
        const hasUnsavedDraftOnSeg =
          hasPendingManualText ||
          isInlineDirtyOnSeg ||
          (state.transcriptDirtyOrd != null && Number(state.transcriptDirtyOrd) === segOrd) ||
          (state.transcriptDraftSeq > state.transcriptSavedSeq &&
            state.transcriptDraftOrd != null &&
            Number(state.transcriptDraftOrd) === segOrd);
        const editedByDraftSeq =
          reqDraftSeq !== undefined
            ? (state.transcriptDraftSeq !== reqDraftSeq &&
                state.transcriptDraftOrd != null &&
                Number(state.transcriptDraftOrd) === segOrd) ||
              segManualSeq > reqDraftSeq
            : segManualSeq > 0;
        const userEditedSinceRequest = hasUnsavedDraftOnSeg || editedByDraftSeq;
        const isManualTrigger = Boolean(pendingInfo?.manual) || ev.auto === false;
        const hasSavedManualText =
          !isManualTrigger &&
          (targetField === "partial_text"
            ? Boolean(String(curRev?.partial_text ?? "").trim()) && !curRev?.partial_stt_auto
            : Boolean(String(curRev?.revised_text ?? "").trim()) && !curRev?.boundary_stt_auto);

        if (userEditedSinceRequest || hasSavedManualText) {
          _cacheRecentSttEvent(ev, { blockedManual: true });
          _renderVirtualRows();
          if (userEditedSinceRequest && !state.saveTimer) {
            scheduleSaveReviews(150);
          } else if (isCurrent && !state.saveTimer && !_isReviewDirty()) {
            _setSaveIndicator("", "就绪");
          }
          _syncSttButton();
          return;
        }

        _cacheRecentSttEvent(ev, { manualTrigger: isManualTrigger });
        const nextText = String(ev.text || "");
        let rev = state.reviews[ordStr];
        if (!rev || typeof rev !== "object") {
          rev = { ordinal: seg.ordinal, filename: seg.filename };
          state.reviews[ordStr] = rev;
        } else if (!rev.filename && seg.filename) {
          rev.filename = seg.filename;
        }
        if (targetField === "revised_text") {
          rev.revised_text = nextText;
          rev.boundary_stt_auto = true;
        } else if (targetField === "partial_text") {
          rev.partial_text = nextText;
          rev.partial_stt_auto = true;
          if (Array.isArray(ev.partial_texts)) {
            rev.partial_texts = ev.partial_texts;
          } else {
            delete rev.partial_texts;
          }
        }
        const resolvedSttEditSig = ev.stt_edit_sig || eventSig || localSig;
        if (resolvedSttEditSig) {
          rev.stt_edit_sig = resolvedSttEditSig;
        }
        if (ev.language) {
          const langCode = String(ev.language).trim();
          if (langCode) {
            rev.language = langCode;
            const resolvedLangSig = ev.language_sig || eventSig || localSig;
            if (resolvedLangSig) {
              rev.language_sig = resolvedLangSig;
            }
          }
        }
        if (Object.prototype.hasOwnProperty.call(ev, "review_revision")) {
          const evRev = _normalizeReviewRevision(ev.review_revision);
          if (evRev !== null) state.reviewRevision = evRev;
        }
        if (state.detail?.reviews && typeof state.detail.reviews === "object") {
          state.detail.reviews[ordStr] = JSON.parse(JSON.stringify(rev));
        }
        const recentSttKey = `${segOrd}\0${String(seg.filename || "")}`;
        const existingRecent = state.recentSavedTranscripts.get(recentSttKey);
        if (existingRecent && existingRecent.field === targetField) {
          state.recentSavedTranscripts.delete(recentSttKey);
        }

        _syncCleanInlineEditFromSeg(seg, rev);
        _renderVirtualRows();
        const curSeg = _seg();
        if (curSeg && !isCurrent) {
          const curPath = curSeg.path || curSeg.file || curSeg.audio_file || "";
          if (curPath && deck.path === curPath) {
            deck.setNeighbors(_computeDeckNeighbors(curSeg));
          }
        }
        if (isCurrent) {
          _renderSegmentLangPill(seg, rev);
          _setSaveIndicator("saved", "后台 STT 已更新");
        }
        _syncSttButton();
        return;
      }

      if (ev.status === "error") {
        if (hasNewerPending) return;
        _deleteRecentSttForSeg(seg, seg.ordinal, eventKey);
        if (sigMatches) {
          seg.stt_pending = false;
          if (segKey && pendingInfo && (!eventSig || _sttEditSigMatches(pendingInfo.sig, eventSig))) {
            state.autoSttPending.delete(segKey);
          }
          if (segKey) state.autoSttRequestDraftSeq.delete(segKey);
          _renderVirtualRows();
          if (isCurrent) {
            _setSaveIndicator("error", "STT 失败");
          }
          _syncSttButton();
        } else if (segKey && pendingInfo && (!eventSig || _sttEditSigMatches(pendingInfo.sig, eventSig))) {
          seg.stt_pending = false;
          state.autoSttPending.delete(segKey);
          _renderVirtualRows();
          _syncSttButton();
        }
        return;
      }
      return;
    }

    if (ev.status === "running") {
      _deleteRecentSttForSeg(seg, seg.ordinal, eventKey);
      seg.stt_pending = true;
      _renderVirtualRows();
      if (isCurrent) {
        _setSaveIndicator("stt", "STT 识别中…");
      }
      _syncSttButton();
      return;
    }

    if (ev.status === "cancelled") {
      const pendingInfo = segKey ? state.autoSttPending.get(segKey) : undefined;
      const localSig = _sttEditSignature(_rev(seg));
      const hasNewerPending = Boolean(
        pendingInfo &&
          pendingInfo.sig &&
          eventSig != null &&
          eventSig !== "" &&
          !_sttEditSigMatches(pendingInfo.sig, eventSig)
      );
      if (hasNewerPending) return;
      _deleteRecentSttForSeg(seg, seg.ordinal, eventKey);
      seg.stt_pending = false;
      if (segKey && pendingInfo && (!eventSig || _sttEditSigMatches(pendingInfo.sig, eventSig))) {
        state.autoSttPending.delete(segKey);
      }
      if (segKey && (!eventSig || _sttEditSigMatches(localSig, eventSig) || !localSig)) {
        state.autoSttRequestDraftSeq.delete(segKey);
      }
      if (Object.prototype.hasOwnProperty.call(ev, "review_revision")) {
        const evRev = _normalizeReviewRevision(ev.review_revision);
        if (evRev !== null) state.reviewRevision = evRev;
      }
      _renderVirtualRows();
      if (isCurrent && !state.saveTimer) {
        _setSaveIndicator("", "就绪");
      }
      _syncSttButton();
      return;
    }

    if (ev.status === "done") {
      const segOrd = Number(seg.ordinal);
      const ordStr = String(seg.ordinal);
      const hasPendingManualText = Number.isFinite(segOrd) && state.manualTextVersions.has(segOrd);
      _cacheRecentSttEvent(ev, { blockedManual: hasPendingManualText });
      seg.stt_pending = false;
      const nextText = String(ev.text || "");
      seg.text = nextText;
      seg.raw_text = nextText;
      seg.whisper_text = nextText;
      if (seg.row && typeof seg.row === "object") {
        seg.row.text = nextText;
        seg.row.whisper_text = nextText;
      }
      if (ev.language) {
        seg.language = ev.language;
        if (seg.row && typeof seg.row === "object") {
          seg.row.language = ev.language;
        }
      }
      if (!hasPendingManualText && (ev.cleared_revised_override === true || ev.cleared_auto_override === true)) {
        _clearUneditedRevisedOverride(ordStr, segOrd, seg.filename, {
          clearAny: ev.cleared_revised_override === true,
        });
      }
      const rev = state.reviews[ordStr];
      const hasNoEditSig = !_sttEditSignature(rev);
      const hasEmptyRevisedOverride = Boolean(
        rev &&
          rev.revised_text !== undefined &&
          rev.revised_text !== null &&
          String(rev.revised_text).trim() === ""
      );
      if (!hasPendingManualText && (ev.cleared_empty_override === true || (hasNoEditSig && hasEmptyRevisedOverride))) {
        if (rev && hasEmptyRevisedOverride) {
          delete rev.revised_text;
          delete rev.boundary_stt_auto;
          if (!_hasDraftPayload(rev)) {
            delete state.reviews[ordStr];
          }
        }
        if (state.detail?.reviews && typeof state.detail.reviews === "object") {
          const detailRev = state.detail.reviews[ordStr];
          if (
            detailRev &&
            detailRev.revised_text !== undefined &&
            detailRev.revised_text !== null &&
            String(detailRev.revised_text).trim() === ""
          ) {
            delete detailRev.revised_text;
            delete detailRev.boundary_stt_auto;
            if (!_hasDraftPayload(detailRev)) {
              delete state.detail.reviews[ordStr];
            }
          }
        }
        const recentSttKey = `${segOrd}\0${String(seg.filename || "")}`;
        const existingRecent = state.recentSavedTranscripts.get(recentSttKey);
        if (existingRecent && existingRecent.field === "revised_text" && String(existingRecent.value ?? "").trim() === "") {
          state.recentSavedTranscripts.delete(recentSttKey);
        }
      }
      if (Object.prototype.hasOwnProperty.call(ev, "review_revision")) {
        const evRev = _normalizeReviewRevision(ev.review_revision);
        if (evRev !== null) state.reviewRevision = evRev;
      }
      const latestRev = _rev(seg);
      _syncCleanInlineEditFromSeg(seg, latestRev);
      _renderVirtualRows();
      const curSeg = _seg();
      if (curSeg && !isCurrent) {
        const curPath = curSeg.path || curSeg.file || curSeg.audio_file || "";
        if (curPath && deck.path === curPath) {
          deck.setNeighbors(_computeDeckNeighbors(curSeg));
        }
      }

      if (isCurrent) {
        const isPartial = latestRev?.label === "partial";
        const hasManualRevision = Boolean(
          hasPendingManualText ||
            (latestRev &&
              (isPartial ? Boolean(latestRev.partial_text) : Boolean(String(latestRev.revised_text ?? "").trim())))
        );
        const isInlineEditingCur = Boolean(
          state.inlineEditOrd !== null && Number(state.inlineEditOrd) === Number(seg.ordinal)
        );
        const isDirty =
          hasPendingManualText ||
          isInlineEditingCur ||
          state.transcriptDirtyOrd === seg.ordinal ||
          (state.transcriptDraftSeq > state.transcriptSavedSeq && state.transcriptDraftOrd === seg.ordinal);
        if (!hasManualRevision && !isDirty) {
          _setSaveIndicator("saved", "后台 STT 已更新");
        }
        _renderSegmentLangPill(seg, latestRev);
      }
      _syncSttButton();
      return;
    }

    if (ev.status === "error") {
      _deleteRecentSttForSeg(seg, seg.ordinal, eventKey);
      seg.stt_pending = false;
      _renderVirtualRows();
      if (isCurrent) {
        _setSaveIndicator("error", "STT 失败");
      }
      _syncSttButton();
    }
  }

  // ============================================================================
  // DOM Event Bindings & Keyboard Shortcuts
  // ============================================================================

  container.querySelector("#rev-batch-sel").addEventListener("change", (ev) => {
    const val = ev.target.value;
    if (_isInteractionLocked()) {
      ev.target.value = state.currentBatch || "";
      return;
    }
    if (val === "__import__") {
      ev.target.value = state.currentBatch || "";
      pickAndImportFolder();
      return;
    }
    if (val) loadBatchDetail(val);
  });

  container.querySelector("#rev-empty-import-btn").addEventListener("click", () => pickAndImportFolder());

  container.querySelector("#rev-run-stt-btn").addEventListener("click", (ev) => {
    if (sttTriggerBusy || _isInteractionLocked()) return;
    if (_isRegroupPending()) {
      toast.warn(REGROUP_PENDING_HINT);
      return;
    }
    const { missingOrdinals, allEligibleOrdinals, curSeg } = _computeSttNeed();
    const batchScope = !state.activeSpeaker
      ? "all_missing"
      : _isRemainingSpeakerActive()
      ? "missing_unassigned"
      : "missing_target";
    if (ev.altKey && ev.shiftKey) {
      if (allEligibleOrdinals.length === 0) {
        toast.info("当前视图没有可识别的片段", 2200);
        return;
      }
      triggerBatchStt(batchScope, null, allEligibleOrdinals, { force: true });
      return;
    }
    if (ev.altKey) {
      if (missingOrdinals.length === 0) {
        toast.info("当前视图全部片段已有台词", 2200);
        return;
      }
      triggerBatchStt(batchScope, null, missingOrdinals);
      return;
    }
    if (curSeg && !curSeg.stt_pending) {
      triggerBatchStt("current", curSeg.ordinal);
    }
  });

  container.querySelector("#rev-refresh-btn").addEventListener("click", () =>
    loadBatches(state.currentBatch, null, { forceReload: true, preserveCurrentState: true })
  );
  container.querySelector("#rev-merge-corpus-btn").addEventListener("click", openCorpusMergeModal);
  container.querySelector("#rev-trust-main-btn").addEventListener("click", trustMainOutput);
  container.querySelector("#rev-llm-correct-btn").addEventListener("click", openLlmCorrectionModal);
  container.querySelector("#rev-undo-btn").addEventListener("click", undoLast);

  container.querySelector("#rev-blind-chk").addEventListener("change", (ev) => {
    updateSettings({ blind_mode: ev.target.checked }, { silent: true }).catch(() => {});
    _renderVirtualRows();
    _renderDeck();
  });

  container.querySelector("#rev-autonext-chk").addEventListener("change", (ev) => {
    updateSettings({ auto_next_on_rate: ev.target.checked }, { silent: true }).catch(() => {});
  });

  // Speaker strip clicks & horizontal mouse-wheel glide
  const spkCapsEl = container.querySelector("#rev-speaker-capsules");
  spkCapsEl.addEventListener("click", (ev) => {
    if (_isInteractionLocked()) return;
    const cap = ev.target.closest("[data-spk]");
    if (!cap) return;
    const spkMode = cap.dataset.spkMode || "";
    const rawSpk = cap.dataset.spk || "";
    const nextMode =
      spkMode === "unassigned"
        ? "unassigned"
        : spkMode === "all"
        ? "all"
        : spkMode === "speaker"
        ? "speaker"
        : rawSpk
        ? "speaker"
        : "all";
    const nextName = nextMode === "speaker" ? rawSpk : "";
    if (nextMode === state.speakerFilterMode && nextName === state.selectedSpeakerName) return;
    if (state.inlineEditOrd !== null) _commitInlineEdit();
    _setSpeakerFilter(nextMode, nextName);
    if (state.seedMode && _isNonSeedableSpeaker(state.activeSpeaker)) {
      state.seedMode = false;
      if (state.filter === "seeds") state.filter = "all";
    }
    _closeWaveCtxMenu();
    _clearMultiSelection({ render: false });
    _syncExportSpeakerState();
    if (state.seedMode) _syncSeedExportName();
    _renderSpeakerStrip();
    _renderFilterChips();
    _renderDecisionGrid();
    _renderExportFooter();
    _rebuildFiltered(false);
    _syncSelectionToFiltered({ autoPlay: false });
  });
  spkCapsEl.addEventListener(
    "wheel",
    (ev) => {
      if (spkCapsEl.scrollWidth <= spkCapsEl.clientWidth) return;
      if (!ev.deltaY || Math.abs(ev.deltaX) > Math.abs(ev.deltaY)) return;
      ev.preventDefault();
      const unit = ev.deltaMode === 1 ? 24 : ev.deltaMode === 2 ? spkCapsEl.clientWidth : 1;
      spkCapsEl.scrollLeft += ev.deltaY * unit;
      _syncSpeakerStripFade();
    },
    { passive: false }
  );
  spkCapsEl.addEventListener("scroll", _syncSpeakerStripFade, { passive: true });
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(_syncSpeakerStripFade).observe(spkCapsEl);
  }

  container.querySelector("#spk-rename-btn").addEventListener("click", renameActiveSpeaker);
  container.querySelector("#spk-merge-btn").addEventListener("click", mergeActiveSpeaker);
  container.querySelector("#spk-seeds-btn").addEventListener("click", toggleSeedMode);

  // Filter chips
  container.querySelector("#rev-filter-chips").addEventListener("click", (ev) => {
    if (_isInteractionLocked()) return;
    const chip = ev.target.closest("[data-filter]");
    if (!chip) return;
    if (state.inlineEditOrd !== null) _commitInlineEdit();
    state.filter = chip.dataset.filter;
    container.querySelectorAll(".filter-chip").forEach((c) => c.classList.toggle("is-active", c === chip));
    _rebuildFiltered(false);
    _syncSelectionToFiltered({ autoPlay: false });
  });

  // Instant search & sort
  container.querySelector("#rev-search-input").addEventListener("input", (ev) => {
    if (_isInteractionLocked()) return;
    if (state.inlineEditOrd !== null) _commitInlineEdit();
    state.search = ev.target.value;
    _rebuildFiltered(false);
    _syncSelectionToFiltered({ autoPlay: false });
  });

  container.querySelector("#rev-sort-sel").addEventListener("change", (ev) => {
    if (_isInteractionLocked()) return;
    if (state.inlineEditOrd !== null) _commitInlineEdit();
    state.sort = ev.target.value || "ordinal";
    _rebuildFiltered(false);
  });

  // Virtual scroller
  const vViewport = container.querySelector("#rev-vlist-viewport");
  vViewport.addEventListener(
    "scroll",
    () => {
      if (_isWaveCtxMenuOpen()) _closeWaveCtxMenu();
      if (state.vScrollRaf) return;
      state.vScrollRaf = window.requestAnimationFrame(() => {
        state.vScrollRaf = 0;
        _renderVirtualRows();
      });
    },
    { passive: true }
  );

  container.querySelector("#rev-deck-main")?.addEventListener(
    "scroll",
    () => {
      if (_isWaveCtxMenuOpen()) _closeWaveCtxMenu();
    },
    { passive: true }
  );

  document.addEventListener("pointerdown", _handleWaveCtxPointerDown);

  window.addEventListener("resize", _closeWaveCtxMenu);
  window.addEventListener("blur", _closeWaveCtxMenu);

  vViewport.addEventListener("mousedown", (ev) => {
    if (ev.target.closest(".seg-inline-edit")) {
      ev.stopPropagation();
    }
  });

  vViewport.addEventListener("click", (ev) => {
    if (ev.target.closest(".seg-inline-edit")) {
      ev.stopPropagation();
      return;
    }
    if (_isInteractionLocked()) return;
    const row = ev.target.closest("[data-seg-idx]");
    if (!row) return;
    const segIdx = Number(row.dataset.segIdx);
    if (!Number.isInteger(segIdx) || segIdx < 0) return;

    if (ev.ctrlKey || ev.metaKey) {
      ev.preventDefault();
      if (state.inlineEditOrd !== null) _commitInlineEdit();
      if (
        state.selectedSegIndices.size === 0 &&
        state.currentSegIndex >= 0 &&
        state.currentSegIndex !== segIdx
      ) {
        state.selectedSegIndices.add(state.currentSegIndex);
      }
      if (state.selectedSegIndices.has(segIdx)) {
        state.selectedSegIndices.delete(segIdx);
      } else {
        state.selectedSegIndices.add(segIdx);
      }
      state.lastAnchorSegIdx = segIdx;
      _renderMultiSelectBar();
      _renderVirtualRows();
      return;
    }

    if (ev.shiftKey) {
      ev.preventDefault();
      if (state.inlineEditOrd !== null) _commitInlineEdit();
      const anchor = state.lastAnchorSegIdx >= 0 ? state.lastAnchorSegIdx : state.currentSegIndex;
      const posA = state.filteredIndices.indexOf(anchor);
      const posB = state.filteredIndices.indexOf(segIdx);
      if (posA >= 0 && posB >= 0) {
        const lo = Math.min(posA, posB);
        const hi = Math.max(posA, posB);
        for (let p = lo; p <= hi; p++) {
          state.selectedSegIndices.add(state.filteredIndices[p]);
        }
      } else {
        state.selectedSegIndices.add(segIdx);
      }
      if (state.lastAnchorSegIdx < 0) state.lastAnchorSegIdx = anchor >= 0 ? anchor : segIdx;
      _renderMultiSelectBar();
      _renderVirtualRows();
      return;
    }

    // Avoid re-triggering audio reload on the 2nd click of a double-click on the active row
    if (ev.detail >= 2 && segIdx === state.currentSegIndex) {
      return;
    }

    _clearMultiSelection({ render: false });
    state.lastAnchorSegIdx = segIdx;
    selectSegment(segIdx, true);
  });

  segmentList.bindInlineEditEvents(vViewport);

  // Multi-select merge action bar
  container.querySelector("#rev-merge-segs-btn").addEventListener("click", mergeSelectedSegments);
  container.querySelector("#rev-clear-sel-btn").addEventListener("click", () => _clearMultiSelection());

  // Inline video preview toggle & click-to-play/pause
  const videoEl = _getVideoEl();
  if (videoEl) {
    videoEl.muted = true;
    videoEl.addEventListener("loadedmetadata", () => {
      if (!state.loadedVideoSrc || !state.videoPreviewEnabled) return;
      videoEl.muted = true;
      videoEl.playbackRate = state.speed;
      const rawCur = _videoTargetTime(deck.currentTime);
      const hasDur = Number.isFinite(videoEl.duration) && videoEl.duration > 0;
      const clamped = Math.max(0, hasDur ? Math.min(videoEl.duration, rawCur) : rawCur);
      try {
        videoEl.currentTime = clamped;
      } catch {
        // ignore transient seek errors
      }
      if (deck.isPlaying() && state.videoPreviewEnabled && rawCur >= -0.02 && (!hasDur || rawCur <= videoEl.duration + 0.02)) {
        videoEl.play().catch(() => {});
      }
    });
  }

  container.querySelector("#deck-video-toggle").addEventListener("change", (ev) => {
    const seg = _seg();
    if (!seg || seg.has_video_source !== true) {
      ev.target.checked = false;
      return;
    }
    state.videoPreviewEnabled = Boolean(ev.target.checked);
    ev.target.blur();
    _syncVideoSource(seg);
  });

  container.querySelector("#exp-video-clips").addEventListener("change", (ev) => {
    ev.target.blur();
  });

  container.querySelector("#deck-video-stage").addEventListener("click", () => {
    deck.togglePlay();
  });

  // Interval pill delete buttons
  container.querySelector("#wave-interval-tags").addEventListener("click", (ev) => {
    if (_isInteractionLocked()) return;
    if (_isRegroupPending()) {
      toast.warn(REGROUP_PENDING_HINT);
      return;
    }
    const btn = ev.target.closest("[data-del-interval]");
    if (!btn) return;
    const idx = Number(btn.dataset.delInterval);
    const seg = _seg();
    if (!seg) return;
    const intervals = _getIntervals(_rev(seg)).filter((_, i) => i !== idx);
    _handleIntervalsChange(intervals);
  });

  // Context window stepper, direct numeric input & quick presets
  container.querySelector("#wave-pad-dec").addEventListener("click", (ev) => {
    const step = ev.shiftKey ? 2.0 : 0.5;
    _setContextPad(Math.max(0, state.activeContextPad - step));
    ev.currentTarget.blur();
  });

  container.querySelector("#wave-pad-inc").addEventListener("click", (ev) => {
    const step = ev.shiftKey ? 2.0 : 0.5;
    _setContextPad(state.activeContextPad + step);
    ev.currentTarget.blur();
  });

  const padInputEl = container.querySelector("#wave-pad-input");
  padInputEl.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      _setContextPad(ev.target.value);
      ev.target.blur();
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      ev.target.value = _formatPadValue(state.activeContextPad);
      ev.target.blur();
    }
  });
  padInputEl.addEventListener("change", (ev) => {
    _setContextPad(ev.target.value);
  });
  padInputEl.addEventListener("blur", (ev) => {
    _setContextPad(ev.target.value);
  });

  container.querySelector("#wave-context-presets").addEventListener("click", (ev) => {
    const pill = ev.target.closest("[data-pad]");
    if (!pill || pill.disabled) return;
    _setContextPad(Number(pill.dataset.pad));
    pill.blur();
  });

  // Span selection bar controls
  container.querySelector("#btn-span-play").addEventListener("click", () => {
    if (Array.isArray(deck.spanSelect) && deck.spanSelect.length >= 2) {
      deck.playRange(deck.spanSelect[0], deck.spanSelect[1]);
    }
  });
  container.querySelector("#btn-span-create").addEventListener("click", createSegmentFromSpan);
  container.querySelector("#btn-span-excise").addEventListener("click", exciseSelectedSpan);
  container.querySelector("#btn-span-cancel").addEventListener("click", () => deck.clearSpanSelect(true));

  // Transport controls
  container.querySelector("#tp-prev").addEventListener("click", () => stepSegment(-1));
  container.querySelector("#tp-next").addEventListener("click", () => stepSegment(1));
  container.querySelector("#tp-play").addEventListener("click", () => deck.togglePlay());
  container.querySelector("#tp-replay").addEventListener("click", () => deck.replay());
  container.querySelector("#tp-keep-play").addEventListener("click", () => deck.playKeepOnly());
  container.querySelector("#tp-reset-bounds").addEventListener("click", () => _resetBoundaryAdjust());
  container.querySelector("#tp-clear-partial").addEventListener("click", _clearPartialIntervals);

  container.querySelector("#tp-speed-pills").addEventListener("click", (ev) => {
    const pill = ev.target.closest("[data-speed]");
    if (!pill) return;
    state.speed = Number(pill.dataset.speed);
    deck.setSpeed(state.speed);
    const v = _getVideoEl();
    if (v) v.playbackRate = state.speed;
    container.querySelectorAll(".speed-pill").forEach((p) => p.classList.toggle("is-active", p === pill));
  });

  // Decision / Seed Hotkey Cards
  const decisionGridEl = container.querySelector("#rev-decision-grid");
  decisionGridEl.addEventListener("click", (ev) => {
    if (_isInteractionLocked()) return;
    if (ev.target.closest("#rev-allspk-select")) {
      ev.stopPropagation();
      return;
    }
    if (state.seedMode) {
      const seedPad = ev.target.closest("[data-seed-action]");
      if (!seedPad) return;
      setCurrentSeed(seedPad.dataset.seedAction === "keep");
      return;
    }
    const pickBtn = ev.target.closest("[data-allspk-pick]");
    if (pickBtn) {
      ev.preventDefault();
      _openAllSpkSelectPicker();
      return;
    }
    const confirmBtn = ev.target.closest("[data-allspk-confirm]");
    if (confirmBtn) {
      if (ev.detail > 0) confirmBtn.blur();
      _handleAllSpkConfirmAction();
      return;
    }
    const pad = ev.target.closest("[data-label]");
    if (!pad) return;
    if (_isSpeakerAttributionView() && pad.dataset.label !== "partial" && _rev(_seg())?.label === pad.dataset.label) {
      clearCurrentDecisionLabel();
      return;
    }
    applyDecision(pad.dataset.label);
  });
  decisionGridEl.addEventListener("change", (ev) => {
    if (_isInteractionLocked()) {
      _syncDecisionGridState();
      return;
    }
    const sel = ev.target.closest("#rev-allspk-select");
    if (!sel) return;
    const targetSpeaker = String(sel.value || "").trim();
    _clearAllSpkSelectBlur();
    sel.blur();
    if (!targetSpeaker) return;
    assignOrConfirmSpeakerInAllView(targetSpeaker);
  });
  decisionGridEl.addEventListener("keydown", (ev) => {
    const sel = ev.target.closest("#rev-allspk-select");
    if (!sel) return;
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      _releaseAllSpkSelectFocus(sel);
      return;
    }
    if (
      ev.key === "Enter" &&
      !ev.isComposing &&
      !ev.ctrlKey &&
      !ev.metaKey &&
      !ev.altKey &&
      !ev.shiftKey
    ) {
      // Allow native <select> Enter commit/close to finish first so changed selections
      // still emit `change`, then immediately blur if focus remains trapped on unchanged commits.
      _scheduleAllSpkSelectBlur(sel);
    }
  });
  decisionGridEl.addEventListener("keyup", (ev) => {
    const sel = ev.target.closest("#rev-allspk-select");
    if (!sel) return;
    if (
      ev.key === "Escape" ||
      (ev.key === "Enter" && !ev.isComposing && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey)
    ) {
      _releaseAllSpkSelectFocus(sel);
    }
  });
  decisionGridEl.addEventListener("focusin", (ev) => {
    if (ev.target.closest("#rev-allspk-select")) {
      _clearAllSpkSelectBlur();
    }
  });
  decisionGridEl.addEventListener("focusout", (ev) => {
    if (ev.target.closest("#rev-allspk-select")) {
      _clearAllSpkSelectBlur();
    }
  });

  // Seed mode footer actions
  container.querySelector("#seed-reset-auto-btn").addEventListener("click", resetScopedSeedsToAuto);
  container.querySelector("#seed-cancel-btn").addEventListener("click", exitSeedMode);
  container.querySelector("#seed-run-export-btn").addEventListener("click", exportSelectedSeeds);

  // Export speaker / language manual override tracking (cleared on batch switch)
  container.querySelector("#exp-speaker")?.addEventListener("input", () => {
    state.exportSpeakerManual = true;
  });
  container.querySelector("#exp-lang")?.addEventListener("change", () => {
    state.exportLangManual = true;
  });

  // Export fade/pad settings sync
  container.querySelector("#exp-fade-ms").addEventListener("change", (ev) => {
    updateSettings({ export_fade_ms: Number(ev.target.value) }).catch(() => {});
  });
  container.querySelector("#exp-pad-ms").addEventListener("change", (ev) => {
    updateSettings({ export_pad_ms: Number(ev.target.value) }).catch(() => {});
  });

  // Export footer actions
  container
    .querySelector("#exp-save-review-btn")
    .addEventListener("click", () => saveReviewsNow(false, { commitInline: true }));
  container.querySelector("#exp-open-dir-btn").addEventListener("click", async () => {
    const reviewPath = state.detail?.review_path;
    const targetDir = reviewPath ? dirname(reviewPath) : state.detail?.path || store.bootstrap?.directories?.output;
    if (!targetDir) {
      toast.warn("暂无可打开的标注目录");
      return;
    }
    try {
      await api.post("/api/open-path", { path: targetDir });
    } catch (err) {
      toast.error(err.message);
    }
  });
  container.querySelector("#exp-run-btn").addEventListener("click", runExportDataset);

  // Strict Keyboard Workflow Handler
  window.addEventListener("keydown", (ev) => {
    if (store.activeView !== "review" || modal.isOpen()) return;
    if (ev.key === "Escape" && _isWaveCtxMenuOpen()) {
      ev.preventDefault();
      _closeWaveCtxMenu();
      return;
    }
    const activeEl = document.activeElement;
    const tag = activeEl?.tagName;
    const isTextEditing = Boolean(
      tag === "TEXTAREA" ||
        activeEl?.isContentEditable ||
        (tag === "INPUT" &&
          !["checkbox", "radio", "button", "submit", "reset", "range", "file"].includes(
            String(activeEl.type || "").toLowerCase()
          ))
    );

    const key = ev.key.toLowerCase();

    if (_isInteractionLocked()) {
      const isReviewShortcut =
        ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && key === "z") ||
        (!ev.ctrlKey &&
          !ev.metaKey &&
          !ev.altKey &&
          (["1", "2", "3", "4", "5", "6", "0", "w", "s", "r", " ", "arrowup", "arrowdown", "backspace"].includes(
            key
          ) ||
            ev.code === "Space"));
      if (isReviewShortcut && !isTextEditing && tag !== "SELECT") {
        ev.preventDefault();
      }
      return;
    }

    // Ctrl+Z / Cmd+Z Undo
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && key === "z") {
      if (!isTextEditing) {
        ev.preventDefault();
        undoLast();
        return;
      }
      return;
    }

    if (isTextEditing || tag === "SELECT") {
      return;
    }

    if (ev.key === "Escape") {
      if (Array.isArray(deck.spanSelect)) {
        ev.preventDefault();
        deck.clearSpanSelect(true);
        return;
      }
      if (state.spanMode || state.markMode) {
        ev.preventDefault();
        _setToolMode(null);
        return;
      }
      if (state.selectedSegIndices.size > 0) {
        ev.preventDefault();
        _clearMultiSelection();
        return;
      }
    }

    // Ignore other modified combos
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;

    if (ev.key === "Backspace" && !state.seedMode && _isSpeakerAttributionView()) {
      const curLabel = _rev(_seg())?.label || "";
      if (curLabel && curLabel !== "partial") {
        ev.preventDefault();
        clearCurrentDecisionLabel();
      }
      return;
    }

    const numMap = { "1": "correct", "2": "wrong", "3": "partial", "4": "singing", "5": "overlap", "6": "skip" };
    if (numMap[key]) {
      ev.preventDefault();
      if (state.seedMode) {
        if (key === "1") setCurrentSeed(true);
        else if (key === "2") setCurrentSeed(false);
        return;
      }
      if (_isSpeakerAttributionView()) {
        if (key === "1") {
          _handleAllSpkConfirmAction();
          return;
        }
        if (key === "2") {
          _openAllSpkSelectPicker();
          return;
        }
      }
      applyDecision(numMap[key]);
      return;
    }

    if (ev.code === "Space" || key === " ") {
      ev.preventDefault();
      deck.togglePlay();
    } else if (key === "0") {
      ev.preventDefault();
      _resetBoundaryAdjust();
    } else if (key === "w" || ev.key === "ArrowUp") {
      ev.preventDefault();
      stepSegment(-1);
    } else if (key === "s" || ev.key === "ArrowDown") {
      ev.preventDefault();
      stepSegment(1);
    } else if (key === "r") {
      ev.preventDefault();
      deck.replay();
    } else if (key === "b") {
      ev.preventDefault();
      const nextBlind = !store.settings.blind_mode;
      container.querySelector("#rev-blind-chk").checked = nextBlind;
      updateSettings({ blind_mode: nextBlind }, { silent: true }).catch(() => {});
      _renderVirtualRows();
      _renderDeck();
      toast.info(nextBlind ? "已开启盲听模式" : "已关闭盲听模式", 1800);
    }
  });

  // ============================================================================
  // SSE & Theme Subscriptions
  // ============================================================================

  bus.on("theme:change", () => deck.render());

  bus.on("settings:change", (prefs) => {
    container.querySelector("#rev-blind-chk").checked = Boolean(prefs.blind_mode);
    container.querySelector("#rev-autonext-chk").checked = Boolean(prefs.auto_next_on_rate);
    _syncExportEdgeControls();
    _renderMultiSelectBar();
    _renderVirtualRows();
    _renderDeck();
    _renderSpanBar();
  });

  bus.on("sse:open", async (ev) => {
    if (ev?.reconnect !== true) return;
    const hasPendingStt =
      state.autoSttPending.size > 0 || (state.detail?.segments || []).some((s) => s.stt_pending);
    if (!state.exportBusy && !llm.isBusy() && !hasPendingStt) return;
    const batchAtReconnect = state.currentBatch;
    const prevDetail = state.detail;
    const pendingTokensBefore = new Map(
      [...state.autoSttPending.entries()].map(([k, v]) => [k, v?.token])
    );
    let reloadedDetail = false;
    if (state.exportBusy || llm.isBusy()) {
      try {
        const data = await api.get("/api/jobs/state");
        const activity = data?.activity ?? null;
        const exportActivity =
          data && Object.prototype.hasOwnProperty.call(data, "export_activity")
            ? data.export_activity ?? null
            : activity;

        if (state.exportBusy && exportActivity !== "export" && exportActivity !== "merge") {
          state.exportBusy = false;
          _setExportProgress(false, 0, "");
          _syncSegmentOpButtons();
          toast.info("连接已恢复，导出/合并任务已结束，请检查导出结果", 5200);
        }

        if (llm.handleLlmCorrectionReconnect(activity)) {
          if (state.currentBatch && !state.batchSwitching && !state.segmentOpBusy) {
            const targetBatch = state.currentBatch;
            if (state.saveTimer) {
              clearTimeout(state.saveTimer);
              state.saveTimer = null;
            }
            const latestDetail = await api.get(`/api/batches/${encodeURIComponent(targetBatch)}`);
            if (state.currentBatch === targetBatch) {
              const mergeInfo = _mergeServerDetailWithLocalDirty(latestDetail, {
                keepSpeaker: true,
                keepOrdinal: _seg()?.ordinal ?? null,
                preserveUndo: true,
                preserveSelection: true,
              });
              reloadedDetail = true;
              if (mergeInfo.droppedCount > 0) {
                toast.warn(`有 ${mergeInfo.droppedCount} 句的序号已在后台变更，已保留服务端最新片段`, 4200);
              }
              if (mergeInfo.hasLocalDirty && !_isRegroupPending()) {
                await saveReviewsNow(true);
              }
            }
          }
          toast.info("连接已恢复，LLM 字幕纠偏已结束并已刷新当前批次", 4800);
        }
      } catch {
        // ignore transient reconnect probe error
      }
    }

    if (hasPendingStt && state.currentBatch) {
      const targetBatch = state.currentBatch;
      if (!reloadedDetail && !state.batchSwitching && !state.segmentOpBusy) {
        try {
          if (state.saveTimer) {
            clearTimeout(state.saveTimer);
            state.saveTimer = null;
          }
          const latestDetail = await api.get(`/api/batches/${encodeURIComponent(targetBatch)}`);
          if (state.currentBatch === targetBatch) {
            const mergeInfo = _mergeServerDetailWithLocalDirty(latestDetail, {
              keepSpeaker: true,
              keepOrdinal: _seg()?.ordinal ?? null,
              preserveUndo: true,
              preserveSelection: true,
            });
            if (mergeInfo.droppedCount > 0) {
              toast.warn(`有 ${mergeInfo.droppedCount} 句的序号已在后台变更，已保留服务端最新片段`, 4200);
            }
            if (mergeInfo.hasLocalDirty && !_isRegroupPending()) {
              await saveReviewsNow(true);
            }
          }
        } catch {
          // ignore transient reconnect refresh error
        }
      }
      if (state.currentBatch === batchAtReconnect && state.detail && state.detail !== prevDetail) {
        const serverPendingKeys = new Set(
          (state.detail.segments || []).filter((s) => s.stt_pending).map((s) => _segSttKey(s))
        );
        for (const [key, prevToken] of pendingTokensBefore.entries()) {
          if (!serverPendingKeys.has(key) && state.autoSttPending.get(key)?.token === prevToken) {
            state.autoSttPending.delete(key);
            state.autoSttRequestDraftSeq.delete(key);
          }
        }
        _syncSttButton();
      }
    }
  });

  bus.on("segment_stt", _handleSegmentSttEvent);
  bus.on("llm_correction_progress", llm.handleLlmCorrectionProgress);

  bus.on("export_progress", (ev) => {
    if (ev.status === "running") {
      state.exportBusy = true;
      _setExportProgress(true, ev.progress ?? 0.2, ev.message || "正在导出…");
      _syncSegmentOpButtons();
    } else if (ev.status === "complete") {
      state.exportBusy = false;
      _setExportProgress(false, 1, "");
      _syncSegmentOpButtons();
      const cnt = ev.result?.count ?? ev.result?.total_sentences ?? ev.result?.valid_count;
      const label = ev.operation === "merge" ? "多批次数据集已合并完成" : "复核数据集导出完成";
      toast.success(cnt != null ? `${label}（共 ${cnt} 句）` : label, 5000);
    } else if (ev.status === "error") {
      state.exportBusy = false;
      _setExportProgress(false, 0, "");
      _syncSegmentOpButtons();
      toast.error(`导出失败：${ev.error || ev.message || "未知错误"}`, 6000);
    }
  });

  _syncExportEdgeControls();
  _syncTrustMainButton();
  llm.syncLlmCorrectButton();

  return {
    saveReview: () => {
      if (_isInteractionLocked()) return;
      if (_isRegroupPending()) {
        toast.warn(REGROUP_PENDING_HINT);
        return;
      }
      saveReviewsNow(false, { commitInline: true });
    },
    flushBeforeClose: async () => {
      const rOk = await flushPendingSave();
      const sOk = await flushSeedSaves();
      return Boolean(rOk && sOk);
    },
    handleNativeDrop,
    onActivate: (options = {}) => {
      loadBatches(options.batchName || "", null, {
        forceReload: Boolean(options.batchName),
        preserveCurrentState: true,
      }).finally(() => {
        _flushPendingAutoEditStt();
      });
      _clearActivateSync();
      activateSyncRaf = window.requestAnimationFrame(() => {
        activateSyncRaf = 0;
        deck.syncSize({ forceRender: true });
      });
      activateSyncTimer = window.setTimeout(() => {
        activateSyncTimer = null;
        deck.syncSize({ forceRender: true });
      }, 30);
    },
    onDeactivate: () => {
      if (state.inlineEditOrd !== null) {
        _commitInlineEdit({ scheduleSave: false });
      }
      _clearActivateSync();
      _clearAllSpkSelectBlur();
      _closeWaveCtxMenu();
      deck.cancelDrag?.();
      deck.pause();
      const v = _getVideoEl();
      if (v) v.pause();
      if (state.saveTimer || _isReviewDirty()) saveReviewsNow(true, { commitInline: true });
      _flushPendingAutoEditStt();
    },
  };
}
