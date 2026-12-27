/**
 * 每个审听视图创建一个控制器，跨批次复用，选种保存队列仍挂在 state.seedSaveChain 上。
 * deps 沿用 initReviewView 的同名绑定，以下签名列出控制器使用的参数和选项。
 *
 * 视图、服务与常量
 *   state: 共享的审听状态原对象，包含 currentBatch, detail, detailReqSeq, activeSpeaker,
 *       currentSegIndex, filteredIndices, filter, reviews, dirtyReviewOrds, reviewRevision,
 *       reviewSaveSeq, undoStack, segmentOpBusy, seedMode, seedExportBusy, seedOverrides,
 *       seedSaveChain (Promise<boolean>)
 *   container: 视图根元素，提供 querySelector(selector)
 *   api.post(path, payload) -> Promise<object>
 *   toast.info / toast.warn / toast.success / toast.error(message, durationMs?)
 *   modal.confirm({ title, message, confirmText }) -> Promise<boolean>
 *   modal.prompt({ title, label, hint, value, confirmText }) -> Promise<string | null>
 *   modal.open({ title, bodyHtml, footerButtons, onClose }) -> { close() } | null
 *     footerButtons[].onClick({ body, close }) 由弹窗调用
 *   modal.isLocked?.() -> boolean，modal.close?.()
 *   deck.cancelDrag?.()
 *   escapeHtml(value) -> string
 *   REGROUP_PENDING_HINT: string
 *   MAX_UNDO: number
 *
 * 交互锁与弹窗
 *   _isInteractionLocked() -> boolean
 *   _isRegroupPending() -> boolean
 *   _isBatchStructureEditable() -> boolean
 *   _structEditLockHint() -> string
 *   _acquireActionLock() -> release()
 *   _trackReviewModal(closeFn) -> untrack()
 *   _isReviewModalStale(modalBatch, modalDetailGen, closeFn?) -> boolean
 *
 * 人物与片段
 *   _batchSpeakers() -> speaker[]
 *   _isAllSpeakersView() -> boolean
 *   _isRemainingSpeakerActive(speaker?) -> boolean
 *   _activeSpeakerName(speaker?) -> string
 *   _isMinorSpeakerLabel(label, kind?) -> boolean
 *   _isNonSeedableSpeaker(speaker?) -> boolean
 *   _segMatchesActiveSpeaker(seg, activeSpeaker?) -> boolean
 *   _setSpeakerFilter(mode, name?)
 *   _seg(idx?) -> segment | null
 *   _rev(seg) -> review | null
 *   _segAudioIdentity(seg) -> { audio_rel, file_name }
 *   _getEffectiveSegmentDuration(seg) -> number
 *
 * 标注保存、批次更新与撤销
 *   _normalizeReviewRevision(raw) -> number | null
 *   _markReviewDirty(ords?) -> number
 *   saveReviewsNow(silent?, { commitInline }?) -> Promise<boolean>
 *   flushPendingSave({ commitInline }?) -> Promise<boolean>
 *   _applyBatchDetail(detail, { keepSpeaker, keepOrdinal, preserveUndo, requestSaveSeq, prevSpeaker }?)
 *   _pushUndo(ordinals, { includeSeedState }?) -> undoEntry
 *   _pushBatchEditUndo({ label, opId, syncDetail, prevOrdinal, prevSpeaker }?)
 *   _syncUndoButton()
 *
 * 筛选、选中与渲染
 *   _rebuildFiltered(keepScroll?)
 *   _syncSelectionToFiltered({ autoPlay }?)
 *   _syncDecisionGridState(seg?, { allowRender }?)
 *   _syncSegmentOpButtons()
 *   _syncExportSpeakerState({ preserveManual, resetForNewBatch }?)
 *   _clearMultiSelection({ render }?)
 *   _clearCurrentSelection()
 *   selectSegment(segIdx, autoPlay?, { overridePad, force }?)
 *   stepSegment(delta)
 *   _renderDeck()
 *   _renderSpeakerStrip()
 *   _renderFilterChips()
 *   _renderDecisionGrid()
 *   _renderExportFooter()
 */
export function createSpeakerSeedController(deps) {
  const {
    state,
    container,
    api,
    toast,
    modal,
    deck,
    escapeHtml,
    REGROUP_PENDING_HINT,
    MAX_UNDO,
    _isInteractionLocked,
    _isRegroupPending,
    _isBatchStructureEditable,
    _structEditLockHint,
    _acquireActionLock,
    _trackReviewModal,
    _isReviewModalStale,
    _batchSpeakers,
    _isAllSpeakersView,
    _isRemainingSpeakerActive,
    _activeSpeakerName,
    _isMinorSpeakerLabel,
    _isNonSeedableSpeaker,
    _segMatchesActiveSpeaker,
    _setSpeakerFilter,
    _seg,
    _rev,
    _segAudioIdentity,
    _getEffectiveSegmentDuration,
    _normalizeReviewRevision,
    _markReviewDirty,
    saveReviewsNow,
    flushPendingSave,
    _applyBatchDetail,
    _pushUndo,
    _pushBatchEditUndo,
    _syncUndoButton,
    _rebuildFiltered,
    _syncSelectionToFiltered,
    _syncDecisionGridState,
    _syncSegmentOpButtons,
    _syncExportSpeakerState,
    _clearMultiSelection,
    _clearCurrentSelection,
    selectSegment,
    stepSegment,
    _renderDeck,
    _renderSpeakerStrip,
    _renderFilterChips,
    _renderDecisionGrid,
    _renderExportFooter,
  } = deps;

  let pendingSeedSaves = 0;
  let seedQueueHadFailure = false;
  let activeSeedFlush = null;
  let seedOpSeq = 0;
  const seedOpTokens = new Map();
  const seedPendingBaseline = new Map();

  function hasPendingSeedSaves() {
    return pendingSeedSaves > 0;
  }

  function _segSeedAudioFile(seg) {
    if (!seg || typeof seg !== "object") return "";
    return String(seg.relative || seg.row?.audio_file || seg.filename || seg.audio_file || "").replace(/\\/g, "/");
  }

  function _resetSeedSaveTracking() {
    seedQueueHadFailure = false;
    activeSeedFlush = null;
    seedOpTokens.clear();
    seedPendingBaseline.clear();
  }

  function flushSeedSaves() {
    if (activeSeedFlush) {
      return activeSeedFlush;
    }
    if (pendingSeedSaves === 0 && !seedQueueHadFailure) {
      return Promise.resolve(true);
    }
    const run = (async () => {
      try {
        if (pendingSeedSaves > 0) {
          while (pendingSeedSaves > 0) {
            await state.seedSaveChain.catch(() => false);
          }
        } else {
          await Promise.resolve();
        }
        const ok = !seedQueueHadFailure;
        seedQueueHadFailure = false;
        return ok;
      } finally {
        if (activeSeedFlush === run) {
          activeSeedFlush = null;
        }
      }
    })();
    activeSeedFlush = run;
    return run;
  }

  function _buildSeedPayload(overrides, segByOrd) {
    const payload = { seed_overrides: overrides };
    const keys = Object.keys(overrides || {});
    if (keys.length === 1) {
      const seg = segByOrd?.get(Number(keys[0]));
      const audioFile = _segSeedAudioFile(seg);
      if (audioFile) payload.audio_file = audioFile;
    }
    return payload;
  }

  function _applyAutoSeedOrdinals(autoOrdinals) {
    if (!Array.isArray(autoOrdinals) || !Array.isArray(state.detail?.segments)) return false;
    const autoSet = new Set(autoOrdinals.map(Number).filter(Number.isFinite));
    let isSeedChanged = false;
    for (const seg of state.detail.segments) {
      if (!seg || seg.ordinal == null) continue;
      const ordNum = Number(seg.ordinal);
      const ordKey = String(seg.ordinal);
      const locallyBlocked = _isSeedBlockedLabel(_rev(seg)?.label);
      const nextAuto = autoSet.has(ordNum) && !locallyBlocked;
      seg.seed_auto = nextAuto;
      if (locallyBlocked && autoSet.has(ordNum)) {
        seg._seedAutoBeforeWrong = true;
      } else if (!state.dirtyReviewOrds.has(ordNum)) {
        delete seg._seedAutoBeforeWrong;
      }
      const hasPendingSeedOp = seedOpTokens.has(ordKey);
      const hasExplicitOverride =
        Object.prototype.hasOwnProperty.call(state.seedOverrides, ordKey) &&
        typeof state.seedOverrides[ordKey] === "boolean";
      if (!hasPendingSeedOp && !hasExplicitOverride) {
        const nextIsSeed = Boolean(nextAuto);
        if (Boolean(seg.is_seed) !== nextIsSeed) {
          seg.is_seed = nextIsSeed;
          isSeedChanged = true;
        }
      }
    }
    if (isSeedChanged) {
      if (state.seedMode) {
        _rebuildFiltered(true);
        if (!state.filteredIndices.includes(state.currentSegIndex)) {
          _syncSelectionToFiltered({ autoPlay: false });
        } else {
          _syncDecisionGridState();
        }
      } else {
        _updateSeedStats();
      }
    } else if (state.seedMode) {
      _updateSeedStats();
    }
    return isSeedChanged;
  }

  function _enqueueSeedSave({
    batchName,
    overrides,
    nextStates,
    baselineSnapshots,
    segByOrd,
    errorPrefix = "保存选种状态失败",
    onRollbackUndo = null,
  }) {
    const opToken = ++seedOpSeq;
    for (const [ordKey, snap] of Object.entries(baselineSnapshots || {})) {
      if (!seedPendingBaseline.has(ordKey)) {
        seedPendingBaseline.set(ordKey, snap);
      }
      seedOpTokens.set(ordKey, opToken);
    }
    const payload = _buildSeedPayload(overrides, segByOrd);
    pendingSeedSaves += 1;
    const next = state.seedSaveChain
      .catch(() => false)
      .then(async () => {
        try {
          const res = await api.post(`/api/batches/${encodeURIComponent(batchName)}/seeds`, payload);
          if (state.currentBatch === batchName) {
            if (
              res &&
              typeof res === "object" &&
              Object.prototype.hasOwnProperty.call(res, "review_revision")
            ) {
              state.reviewRevision = _normalizeReviewRevision(res.review_revision);
            }
            const hasAutoOrdinals = Array.isArray(res?.auto_seed_ordinals);
            const autoSet = hasAutoOrdinals
              ? new Set(res.auto_seed_ordinals.map(Number).filter(Number.isFinite))
              : null;
            for (const [ordKey, nextSt] of Object.entries(nextStates || {})) {
              if (seedOpTokens.get(ordKey) === opToken) {
                seedOpTokens.delete(ordKey);
                seedPendingBaseline.delete(ordKey);
              } else if (seedPendingBaseline.has(ordKey)) {
                if (autoSet && nextSt && !nextSt.hadOverride) {
                  seedPendingBaseline.set(ordKey, {
                    ...nextSt,
                    isSeed: autoSet.has(Number(ordKey)),
                  });
                } else {
                  seedPendingBaseline.set(ordKey, nextSt);
                }
              }
            }
            if (hasAutoOrdinals) {
              _applyAutoSeedOrdinals(res.auto_seed_ordinals);
            }
          }
          return true;
        } catch (err) {
          if (state.currentBatch === batchName && state.detail) {
            const liveByOrd = new Map();
            for (const s of state.detail.segments || []) {
              if (s && s.ordinal != null && !liveByOrd.has(Number(s.ordinal))) {
                liveByOrd.set(Number(s.ordinal), s);
              }
            }
            let rolledBack = false;
            for (const ordKey of Object.keys(baselineSnapshots || {})) {
              if (seedOpTokens.get(ordKey) === opToken) {
                const base = seedPendingBaseline.get(ordKey) || baselineSnapshots[ordKey];
                seedOpTokens.delete(ordKey);
                seedPendingBaseline.delete(ordKey);
                const liveSeg = liveByOrd.get(Number(ordKey));
                if (liveSeg && base) {
                  liveSeg.is_seed = Boolean(base.isSeed);
                }
                if (base && base.hadOverride) {
                  state.seedOverrides[ordKey] = Boolean(base.override);
                } else {
                  delete state.seedOverrides[ordKey];
                }
                rolledBack = true;
              }
            }
            if (rolledBack) {
              onRollbackUndo?.();
              _syncUndoButton();
              _rebuildFiltered(true);
              _syncSelectionToFiltered({ autoPlay: false });
              _updateSeedStats();
            }
          }
          seedQueueHadFailure = true;
          toast.error(`${errorPrefix}：${err.message}`);
          return false;
        } finally {
          pendingSeedSaves = Math.max(0, pendingSeedSaves - 1);
        }
      });
    state.seedSaveChain = next;
    return next;
  }

  function _scopedSegments() {
    const segs = state.detail?.segments || [];
    if (!state.activeSpeaker) return segs;
    return segs.filter((s) => _segMatchesActiveSpeaker(s));
  }

  function _defaultSeedSpeakerName() {
    const spk = !_isNonSeedableSpeaker(state.activeSpeaker) ? state.activeSpeaker : "";
    return (
      spk ||
      (state.detail?.default_speaker_name || "").trim() ||
      container.querySelector("#exp-speaker")?.value?.trim() ||
      "target"
    );
  }

  function _syncSeedExportName() {
    const input = container.querySelector("#seed-exp-name");
    if (input) input.value = _defaultSeedSpeakerName();
  }

  function _isSeedBlockedLabel(label) {
    const lbl = String(label || "").trim();
    return Boolean(lbl) && lbl !== "correct" && lbl !== "partial";
  }

  function _restoreAutoSeedIfNeeded(seg, ordStr) {
    if (!seg || !seg._seedAutoBeforeWrong) return;
    delete seg._seedAutoBeforeWrong;
    if (Object.prototype.hasOwnProperty.call(seg, "seed_auto")) {
      seg.seed_auto = true;
    }
    if (!Object.prototype.hasOwnProperty.call(state.seedOverrides, ordStr)) {
      seg.is_seed = true;
    }
  }

  function _isEffectiveSeed(seg) {
    if (!seg || seg.is_seed !== true) return false;
    const ordKey = String(seg.ordinal);
    if (_isSeedBlockedLabel(_rev(seg)?.label) && state.seedOverrides[ordKey] !== true) {
      return false;
    }
    return true;
  }

  function _updateSeedStats() {
    const statEl = container.querySelector("#seed-exp-stat");
    if (!statEl) return;
    const picked = _scopedSegments().filter(_isEffectiveSeed);
    const totalSec = picked.reduce((sum, s) => sum + _getEffectiveSegmentDuration(s), 0);
    statEl.textContent = `已选 ${picked.length} 句 · ${totalSec.toFixed(1)}s`;
  }

  function _syncTrustMainButton() {
    const btn = container.querySelector("#rev-trust-main-btn");
    if (!btn) return;
    const regroupPending = _isRegroupPending();
    const hasSpeakers = _batchSpeakers().length > 0;
    const isAllView = _isAllSpeakersView();
    const isRemainingSelected = hasSpeakers && _isRemainingSpeakerActive();
    const activeSpkName = _activeSpeakerName();
    const isMinorSelected =
      hasSpeakers && Boolean(activeSpkName) && !isRemainingSelected && _isMinorSpeakerLabel(activeSpkName);
    btn.disabled = _isInteractionLocked() || !state.detail || regroupPending;
    btn.classList.toggle("is-needs-speaker", !regroupPending && (isMinorSelected || isRemainingSelected));
    btn.textContent = "一键信任主输出";
    if (regroupPending) {
      btn.title = REGROUP_PENDING_HINT;
    } else if (isAllView) {
      btn.title = "按程序当前人物分类，将所有具体人物未标注的主输出标为已确认（自动跳过 _minor_speakers）";
    } else if (isRemainingSelected) {
      btn.title = "「剩余未归属」为未归属单句，无法直接信任，请先归入具体人物或切回全部人物";
    } else if (isMinorSelected) {
      btn.title = "「_minor_speakers」为未归属散句，无法直接信任，请先归入具体人物或切回全部人物";
    } else if (hasSpeakers && activeSpkName) {
      btn.title = `仅将「${activeSpkName}」未标注的主输出片段一键标为目标（不影响其他人物）`;
    } else {
      btn.title = "将未标注的主输出片段一键标为目标";
    }
  }

  async function trustMainOutput() {
    if (!state.detail || _isInteractionLocked()) return;
    if (_isRegroupPending()) {
      toast.warn(REGROUP_PENDING_HINT);
      return;
    }
    if (_isAllSpeakersView()) {
      const pending = state.detail.segments.filter(
        (seg) =>
          seg.view === "A" &&
          !_isMinorSpeakerLabel(seg.speaker_label, seg.speaker_kind) &&
          Boolean(String(seg.speaker_label || "").trim()) &&
          !state.reviews[String(seg.ordinal)]?.label
      );
      const minorSkipped = state.detail.segments.filter(
        (seg) =>
          seg.view === "A" &&
          _isMinorSpeakerLabel(seg.speaker_label, seg.speaker_kind) &&
          !state.reviews[String(seg.ordinal)]?.label
      ).length;
      if (!pending.length) {
        toast.info(
          minorSkipped > 0
            ? `没有待标注的具体人物主输出片段（已自动跳过 ${minorSkipped} 段 _minor_speakers）`
            : "没有待标注的具体人物主输出片段"
        );
        return;
      }
      const spkCount = new Set(pending.map((seg) => String(seg.speaker_label).trim())).size;
      const skipHint =
        minorSkipped > 0
          ? `自动跳过 ${minorSkipped} 段 _minor_speakers 未归属散句，`
          : "自动跳过 _minor_speakers，";
      const modalBatch = state.currentBatch;
      const modalDetailGen = state.detailReqSeq;
      const untrackModal = _trackReviewModal(() => {
        if (!modal.isLocked?.()) modal.close?.();
      });
      let ok = false;
      try {
        ok = await modal.confirm({
          title: "按各自人物一键信任主输出",
          message: `将按程序当前人物分类，把 ${spkCount} 位具体人物共 ${pending.length} 段未标注主输出标为「已确认人物」（${skipHint}随时可 Ctrl+Z 撤销）。继续？`,
          confirmText: `确认归属 (${pending.length})`,
        });
      } finally {
        untrackModal();
      }
      if (!ok || _isInteractionLocked() || !state.detail) return;
      if (_isReviewModalStale(modalBatch, modalDetailGen)) return;

      _pushUndo(pending.map((s) => s.ordinal));
      for (const seg of pending) {
        const prev = state.reviews[String(seg.ordinal)];
        state.reviews[String(seg.ordinal)] = {
          ...(prev && typeof prev === "object" ? prev : {}),
          ordinal: seg.ordinal,
          filename: seg.filename,
          label: "correct",
        };
      }
      _markReviewDirty(pending.map((s) => s.ordinal));
      _rebuildFiltered(true);
      _renderDeck();
      const saved = await saveReviewsNow(true, { commitInline: true });
      if (!saved) {
        toast.warn("一键信任主输出尚未保存成功，已保留本地待保存修改，请重试保存", 5200);
        return;
      }
      toast.success(
        minorSkipped > 0
          ? `已按各自人物确认 ${spkCount} 位人物共 ${pending.length} 段主输出（跳过 ${minorSkipped} 段 _minor_speakers）`
          : `已按各自人物确认 ${spkCount} 位人物共 ${pending.length} 段主输出`
      );
      return;
    }

    if (_isRemainingSpeakerActive()) {
      toast.warn("「剩余未归属」为未归属单句，无法直接信任，请先归入具体人物或切回全部人物");
      return;
    }
    const targetSpeaker = _activeSpeakerName();
    if (targetSpeaker && _isMinorSpeakerLabel(targetSpeaker)) {
      toast.warn("「_minor_speakers」为未归属散句，无法直接信任，请先归入具体人物或切回全部人物");
      return;
    }
    const pending = state.detail.segments.filter(
      (seg) =>
        seg.view === "A" &&
        (!targetSpeaker || seg.speaker_label === targetSpeaker) &&
        !state.reviews[String(seg.ordinal)]?.label
    );
    if (!pending.length) {
      toast.info(`${targetSpeaker ? `「${targetSpeaker}」` : "当前范围"}没有待标注的主输出片段`);
      return;
    }
    const modalBatch = state.currentBatch;
    const modalDetailGen = state.detailReqSeq;
    const untrackModal = _trackReviewModal(() => {
      if (!modal.isLocked?.()) modal.close?.();
    });
    let ok = false;
    try {
      ok = await modal.confirm({
        title: "一键信任主输出",
        message: targetSpeaker
          ? `将仅把「${targetSpeaker}」的 ${pending.length} 段未标注主输出全部标为「目标」（不影响其他人物），随时可 Ctrl+Z 撤销。继续？`
          : `将把 ${pending.length} 段未标注的主输出全部标为「目标」，随时可 Ctrl+Z 撤销。继续？`,
        confirmText: `标为目标 (${pending.length})`,
      });
    } finally {
      untrackModal();
    }
    if (!ok || _isInteractionLocked() || !state.detail) return;
    if (_isReviewModalStale(modalBatch, modalDetailGen)) return;

    _pushUndo(pending.map((s) => s.ordinal));
    for (const seg of pending) {
      const prev = state.reviews[String(seg.ordinal)];
      state.reviews[String(seg.ordinal)] = {
        ...(prev && typeof prev === "object" ? prev : {}),
        ordinal: seg.ordinal,
        filename: seg.filename,
        label: "correct",
      };
    }
    _markReviewDirty(pending.map((s) => s.ordinal));
    _rebuildFiltered(true);
    _renderDeck();
    const saved = await saveReviewsNow(true, { commitInline: true });
    if (!saved) {
      toast.warn("一键信任主输出尚未保存成功，已保留本地待保存修改，请重试保存", 5200);
      return;
    }
    toast.success(
      targetSpeaker
        ? `已将「${targetSpeaker}」的 ${pending.length} 段主输出标为「目标」`
        : `已将 ${pending.length} 段主输出标为「目标」`
    );
  }

  async function renameActiveSpeaker() {
    const curSpeakerName = _activeSpeakerName();
    if (
      !state.currentBatch ||
      !curSpeakerName ||
      _isRemainingSpeakerActive() ||
      curSpeakerName === "_minor_speakers" ||
      _isInteractionLocked()
    ) {
      return;
    }
    if (!_isBatchStructureEditable()) {
      toast.warn(_structEditLockHint());
      return;
    }
    const modalBatch = state.currentBatch;
    const modalDetailGen = state.detailReqSeq;
    const untrackModal = _trackReviewModal(() => {
      if (!modal.isLocked?.()) modal.close?.();
    });
    let next = null;
    try {
      next = await modal.prompt({
        title: "重命名人物",
        label: `将「${curSpeakerName}」重命名为：`,
        hint: "不可使用系统保留名或已存在的人物名（如需合并请使用「合并到…」）",
        value: curSpeakerName,
        confirmText: "重命名",
      });
    } finally {
      untrackModal();
    }
    if (!next || !next.trim() || next.trim() === curSpeakerName || _isInteractionLocked()) return;
    if (_isReviewModalStale(modalBatch, modalDetailGen)) return;
    if (!_isBatchStructureEditable()) {
      toast.warn(_structEditLockHint());
      return;
    }
    const batchId = modalBatch;
    const prevSpeaker = curSpeakerName;
    const prevOrd = _seg()?.ordinal ?? null;
    const prevSpeakers = new Set(
      (state.detail?.speakers || []).map((s) => String(s?.speaker_label || "").trim()).filter(Boolean)
    );
    deck.cancelDrag?.();
    state.segmentOpBusy = true;
    _syncSegmentOpButtons();
    try {
      const saved = await flushPendingSave();
      if (!saved) return;
      if (!(await flushSeedSaves())) {
        toast.error("选种状态保存存在失败，已取消重命名人物，请确认后重试");
        return;
      }
      const requestSaveSeq = state.reviewSaveSeq;
      const updated = await api.post(`/api/batches/${encodeURIComponent(batchId)}/speakers/rename`, {
        old_label: prevSpeaker,
        new_label: next.trim(),
      });
      const detailPayload = updated?.detail || updated;
      const nextSpeakers = (detailPayload?.speakers || [])
        .map((s) => String(s?.speaker_label || "").trim())
        .filter(Boolean);
      const apiRenamed = String(updated?.renamed_to || "").trim();
      let resolvedName = apiRenamed;
      if (!resolvedName) {
        const addedSpeakers = nextSpeakers.filter((lbl) => !prevSpeakers.has(lbl));
        if (addedSpeakers.length === 1) {
          resolvedName = addedSpeakers[0];
        } else if (addedSpeakers.length > 1) {
          resolvedName = addedSpeakers.find((lbl) => lbl === next.trim()) || addedSpeakers[0];
        } else if (nextSpeakers.includes(prevSpeaker)) {
          resolvedName = prevSpeaker;
        }
      }
      if (!resolvedName) {
        resolvedName = next.trim();
      }
      const prevActiveSpeaker = state.activeSpeaker;
      _setSpeakerFilter("speaker", resolvedName);
      _applyBatchDetail(detailPayload, {
        keepSpeaker: true,
        keepOrdinal: prevOrd,
        preserveUndo: true,
        requestSaveSeq,
        prevSpeaker: prevActiveSpeaker,
      });
      const finalName = _activeSpeakerName() || resolvedName;
      if (finalName !== prevSpeaker) {
        _pushBatchEditUndo({
          label: "重命名人物",
          opId: updated?.op_id ?? updated?.undo_op_id ?? null,
          syncDetail: detailPayload,
          prevOrdinal: prevOrd,
          prevSpeaker,
        });
        toast.success(`人物已重命名为「${finalName}」`);
      } else {
        toast.info(`人物名仍为「${finalName}」，未发生变更`);
      }
    } catch (err) {
      toast.error(`重命名失败：${err.message}`);
    } finally {
      state.segmentOpBusy = false;
      _syncSegmentOpButtons();
    }
  }

  async function mergeActiveSpeaker() {
    const curSpeakerName = _activeSpeakerName();
    if (!state.currentBatch || !curSpeakerName || _isRemainingSpeakerActive() || !state.detail || _isInteractionLocked()) {
      return;
    }
    if (!_isBatchStructureEditable()) {
      toast.warn(_structEditLockHint());
      return;
    }
    const others = (state.detail.speakers || [])
      .map((s) => s.speaker_label)
      .filter((lbl) => lbl && lbl !== curSpeakerName);
    if (!others.length) {
      toast.info("当前批次没有其他可合并的目标人物");
      return;
    }
    const modalBatch = state.currentBatch;
    const modalDetailGen = state.detailReqSeq;
    let modalHandle = null;
    const untrackModal = _trackReviewModal(() => {
      if (modalHandle?.close) modalHandle.close();
      else if (!modal.isLocked?.()) modal.close?.();
    });
    modalHandle = modal.open({
      title: `合并人物「${curSpeakerName}」`,
      bodyHtml: `
        <div class="muted" style="font-size:12px;">将「${escapeHtml(curSpeakerName)}」的全部切片与标注并入目标人物：</div>
        <select class="select" id="spk-merge-target">
          ${others.map((lbl) => `<option value="${escapeHtml(lbl)}">${escapeHtml(lbl)}</option>`).join("")}
        </select>
      `,
      footerButtons: [
        { label: "取消", className: "btn-ghost" },
        {
          label: "确认合并",
          className: "btn-primary",
          onClick: async ({ body, close }) => {
            if (_isInteractionLocked()) return;
            if (_isReviewModalStale(modalBatch, modalDetailGen, close)) return;
            if (!_isBatchStructureEditable()) {
              toast.warn(_structEditLockHint());
              return;
            }
            const batchId = modalBatch;
            const target = body.querySelector("#spk-merge-target").value;
            const prevSpeaker = curSpeakerName;
            const prevOrd = _seg()?.ordinal ?? null;
            close();
            deck.cancelDrag?.();
            state.segmentOpBusy = true;
            _syncSegmentOpButtons();
            try {
              const saved = await flushPendingSave();
              if (!saved) return;
              if (!(await flushSeedSaves())) {
                toast.error("选种状态保存存在失败，已取消合并人物，请确认后重试");
                return;
              }
              const requestSaveSeq = state.reviewSaveSeq;
              const updated = await api.post(`/api/batches/${encodeURIComponent(batchId)}/speakers/merge`, {
                source_label: prevSpeaker,
                target_label: target,
              });
              const detailPayload = updated?.detail || updated;
              const prevActiveSpeaker = state.activeSpeaker;
              _setSpeakerFilter("speaker", target);
              _applyBatchDetail(detailPayload, {
                keepSpeaker: true,
                keepOrdinal: prevOrd,
                preserveUndo: true,
                requestSaveSeq,
                prevSpeaker: prevActiveSpeaker,
              });
              _pushBatchEditUndo({
                label: "合并人物",
                opId: updated?.op_id ?? updated?.undo_op_id ?? null,
                syncDetail: detailPayload,
                prevOrdinal: prevOrd,
                prevSpeaker,
              });
              toast.success(`已合并至「${target}」`);
            } catch (err) {
              toast.error(`合并失败：${err.message}`);
            } finally {
              state.segmentOpBusy = false;
              _syncSegmentOpButtons();
            }
          },
        },
      ],
      onClose: () => untrackModal(),
    });
    if (modalHandle === null) untrackModal();
  }

  function exitSeedMode() {
    if (!state.seedMode || _isInteractionLocked()) return;
    state.seedMode = false;
    if (state.filter === "seeds") state.filter = "all";
    _renderSpeakerStrip();
    _renderFilterChips();
    _renderDecisionGrid();
    _renderExportFooter();
    _rebuildFiltered(false);
    _syncSelectionToFiltered({ autoPlay: false });
  }

  function toggleSeedMode() {
    if (!state.currentBatch || !state.detail || _isInteractionLocked()) return;
    if (state.seedMode) {
      exitSeedMode();
      return;
    }
    if (_isRegroupPending()) {
      toast.warn(REGROUP_PENDING_HINT);
      return;
    }
    if (_isRemainingSpeakerActive()) {
      return;
    }

    const speakers = (state.detail.speakers || []).filter((s) => s.speaker_label);
    if (speakers.length > 0) {
      if (_isNonSeedableSpeaker(state.activeSpeaker)) {
        const firstValid = speakers.find((s) => s.speaker_label !== "_minor_speakers" && s.kind !== "minor");
        if (!firstValid) {
          toast.warn("当前批次没有可导出种子的有效人物");
          return;
        }
        _setSpeakerFilter("speaker", firstValid.speaker_label);
        _clearMultiSelection({ render: false });
        _syncExportSpeakerState();
      }
    } else if (!(state.detail.segments || []).length) {
      return;
    }

    state.seedMode = true;
    state.filter = "all";
    _syncSeedExportName();
    _renderSpeakerStrip();
    _renderFilterChips();
    _renderDecisionGrid();
    _renderExportFooter();
    _rebuildFiltered(false);
    _syncSelectionToFiltered({ autoPlay: false });
    _updateSeedStats();
  }

  function setCurrentSeed(isSeed) {
    const seg = _seg();
    if (!seg || !state.currentBatch || _isInteractionLocked()) return;
    if (_isRegroupPending()) {
      toast.warn(REGROUP_PENDING_HINT);
      return;
    }

    const posBefore = state.filteredIndices.indexOf(state.currentSegIndex);
    const nextCandidate =
      posBefore >= 0 && posBefore + 1 < state.filteredIndices.length
        ? state.filteredIndices[posBefore + 1]
        : posBefore > 0
        ? state.filteredIndices[posBefore - 1]
        : -1;

    const nextVal = Boolean(isSeed);
    const ordKey = String(seg.ordinal);
    const hadOverride = Object.prototype.hasOwnProperty.call(state.seedOverrides, ordKey);
    const prevOverride = hadOverride
      ? state.seedOverrides[ordKey]
      : Boolean(seg.is_seed) !== Boolean(seg.seed_auto)
      ? Boolean(seg.is_seed)
      : null;
    const prevIsSeed = Boolean(seg.is_seed);
    const baselineSnapshots = {
      [ordKey]: {
        isSeed: prevIsSeed,
        hadOverride,
        override: hadOverride ? Boolean(state.seedOverrides[ordKey]) : undefined,
      },
    };
    const nextStates = {
      [ordKey]: {
        isSeed: nextVal,
        hadOverride: true,
        override: nextVal,
      },
    };
    let pushedUndo = null;
    if (prevIsSeed !== nextVal || prevOverride !== nextVal) {
      pushedUndo = {
        kind: "seeds",
        prevIsSeed: { [ordKey]: prevIsSeed },
        prevOverrides: { [ordKey]: prevOverride },
        audioIdentities: { [ordKey]: _segAudioIdentity(seg) },
        segIndex: state.currentSegIndex,
      };
      state.undoStack.push(pushedUndo);
      if (state.undoStack.length > MAX_UNDO) state.undoStack.shift();
      _syncUndoButton();
    }
    state.seedOverrides[ordKey] = nextVal;

    const batchName = state.currentBatch;
    const segByOrd = new Map([[Number(seg.ordinal), seg]]);
    _enqueueSeedSave({
      batchName,
      overrides: { [ordKey]: nextVal },
      nextStates,
      baselineSnapshots,
      segByOrd,
      errorPrefix: "保存选种状态失败",
      onRollbackUndo: () => {
        if (pushedUndo && state.undoStack[state.undoStack.length - 1] === pushedUndo) {
          state.undoStack.pop();
        }
      },
    });

    seg.is_seed = nextVal;
    _rebuildFiltered(true);
    const stillVisible = state.filteredIndices.includes(state.currentSegIndex);
    const autoNext = Boolean(container.querySelector("#rev-autonext-chk")?.checked);

    if (!state.filteredIndices.length) {
      _clearCurrentSelection();
    } else if (!stillVisible) {
      // Removed from the active filter (e.g., un-seeding under "已选种子"):
      // the next item shifted into posBefore, so select nextCandidate once without double-stepping.
      const targetIdx =
        nextCandidate >= 0 && state.filteredIndices.includes(nextCandidate)
          ? nextCandidate
          : state.filteredIndices[0];
      selectSegment(targetIdx, autoNext);
    } else if (autoNext) {
      _renderDeck();
      stepSegment(1);
    } else {
      _renderDeck();
    }
    _updateSeedStats();
  }

  async function resetScopedSeedsToAuto() {
    if (!state.currentBatch || !state.detail || _isInteractionLocked()) return;
    if (_isRegroupPending()) {
      toast.warn(REGROUP_PENDING_HINT);
      return;
    }
    const batchName = state.currentBatch;
    const releaseActionLock = _acquireActionLock();
    try {
      const saved = await flushPendingSave();
      if (!saved) {
        toast.error("当前标注尚未保存成功，已取消恢复推荐种子，请先重试保存");
        return;
      }
      const seedsSaved = await flushSeedSaves();
      if (!seedsSaved) {
        toast.error("选种状态保存存在失败，已取消恢复推荐种子，请重试");
        return;
      }
      if (state.currentBatch !== batchName || !state.detail) return;
      if (_isRegroupPending()) {
        toast.warn(REGROUP_PENDING_HINT);
        return;
      }
      const scoped = _scopedSegments();
      if (!scoped.length) return;
      const prevIsSeed = {};
      const prevOverrides = {};
      const audioIdentities = {};
      const baselineSnapshots = {};
      const nextStates = {};
      const segByOrd = new Map();
      let hasDiff = false;
      for (const seg of scoped) {
        const ordKey = String(seg.ordinal);
        segByOrd.set(Number(seg.ordinal), seg);
        audioIdentities[ordKey] = _segAudioIdentity(seg);
        const hadOverride = Object.prototype.hasOwnProperty.call(state.seedOverrides, ordKey);
        const curIsSeed = Boolean(seg.is_seed);
        const autoIsSeed = Boolean(seg.seed_auto);
        prevIsSeed[ordKey] = curIsSeed;
        prevOverrides[ordKey] = hadOverride ? state.seedOverrides[ordKey] : curIsSeed !== autoIsSeed ? curIsSeed : null;
        baselineSnapshots[ordKey] = {
          isSeed: curIsSeed,
          hadOverride,
          override: hadOverride ? Boolean(state.seedOverrides[ordKey]) : undefined,
        };
        nextStates[ordKey] = {
          isSeed: autoIsSeed,
          hadOverride: false,
          override: undefined,
        };
        if (hadOverride || curIsSeed !== autoIsSeed) {
          hasDiff = true;
        }
      }
      let pushedUndo = null;
      if (hasDiff) {
        pushedUndo = {
          kind: "seeds",
          prevIsSeed,
          prevOverrides,
          audioIdentities,
          segIndex: state.currentSegIndex,
        };
        state.undoStack.push(pushedUndo);
        if (state.undoStack.length > MAX_UNDO) state.undoStack.shift();
        _syncUndoButton();
      }
      const overrides = {};
      for (const seg of scoped) {
        const ordKey = String(seg.ordinal);
        seg.is_seed = Boolean(seg.seed_auto);
        delete state.seedOverrides[ordKey];
        overrides[ordKey] = null;
      }
      _rebuildFiltered(true);
      _syncSelectionToFiltered({ autoPlay: false });
      _updateSeedStats();

      const ok = await _enqueueSeedSave({
        batchName,
        overrides,
        nextStates,
        baselineSnapshots,
        segByOrd,
        errorPrefix: "恢复推荐种子失败",
        onRollbackUndo: () => {
          if (pushedUndo && state.undoStack[state.undoStack.length - 1] === pushedUndo) {
            state.undoStack.pop();
          }
        },
      });
      if (!ok) {
        if (pendingSeedSaves === 0) seedQueueHadFailure = false;
        return;
      }
      if (state.currentBatch !== batchName || !state.detail) return;
      _rebuildFiltered(true);
      _syncSelectionToFiltered({ autoPlay: false });
      _updateSeedStats();
      toast.info("已恢复推荐种子");
    } finally {
      releaseActionLock();
    }
  }

  async function exportSelectedSeeds() {
    if (!state.currentBatch || !state.detail || state.seedExportBusy || _isInteractionLocked()) return;
    if (_isRegroupPending()) {
      toast.warn(REGROUP_PENDING_HINT);
      return;
    }

    if (_isRemainingSpeakerActive()) {
      return;
    }

    // Capture immutable context snapshot & acquire lock BEFORE the first await
    const activeSpeaker = _activeSpeakerName();
    const speakerLabel = activeSpeaker;
    const nameInput = container.querySelector("#seed-exp-name");
    const speakerName =
      nameInput?.value.trim() ||
      (!_isNonSeedableSpeaker(state.activeSpeaker) ? activeSpeaker : "") ||
      "target";
    const seedSnap = Object.freeze({
      batchId: state.currentBatch,
      activeSpeaker,
      speakerLabel,
      speakerName,
    });

    const btn = container.querySelector("#seed-run-export-btn");
    state.seedExportBusy = true;
    _syncSegmentOpButtons();
    if (btn) {
      btn.disabled = true;
      btn.textContent = "导出中…";
    }
    try {
      const saved = await flushPendingSave();
      if (!saved) {
        toast.error("当前标注尚未保存成功，已取消导出种子，请先重试保存");
        return;
      }
      if (!(await flushSeedSaves())) {
        toast.error("选种状态保存存在失败，已取消导出种子，请确认选中项后重试");
        return;
      }
      if (state.currentBatch !== seedSnap.batchId || !state.detail) {
        return;
      }
      const ordinals = _scopedSegments()
        .filter(_isEffectiveSeed)
        .map((s) => Number(s.ordinal))
        .filter(Number.isFinite)
        .sort((a, b) => a - b);
      if (ordinals.length === 0) {
        toast.warn("请至少保留或选择 1 句种子音频");
        return;
      }
      const res = await api.post(`/api/batches/${encodeURIComponent(seedSnap.batchId)}/speakers/export-seeds`, {
        speaker_label: seedSnap.speakerLabel,
        speaker_name: seedSnap.speakerName,
        ordinals,
      });
      if (state.currentBatch === seedSnap.batchId && res && typeof res === "object") {
        if (Object.prototype.hasOwnProperty.call(res, "review_revision")) {
          const nextRev = _normalizeReviewRevision(res.review_revision);
          if (nextRev !== null) {
            state.reviewRevision = nextRev;
          }
        }
        if (res.seed_overrides && typeof res.seed_overrides === "object" && !Array.isArray(res.seed_overrides)) {
          const serverOverrides = JSON.parse(JSON.stringify(res.seed_overrides));
          if (state.detail) {
            state.detail.seed_overrides = JSON.parse(JSON.stringify(serverOverrides));
          }
          if (pendingSeedSaves === 0 && seedOpTokens.size === 0) {
            state.seedOverrides = serverOverrides;
          } else {
            const mergedOverrides = { ...serverOverrides };
            for (const ordKey of seedOpTokens.keys()) {
              if (Object.prototype.hasOwnProperty.call(state.seedOverrides, ordKey)) {
                mergedOverrides[ordKey] = state.seedOverrides[ordKey];
              } else {
                delete mergedOverrides[ordKey];
              }
            }
            state.seedOverrides = mergedOverrides;
          }
        }
      }
      const count = res?.count || res?.paths?.length || ordinals.length;
      toast.success(`已导出 ${count} 句参考种子至 ${res?.output_dir || ""}`);
      if (res?.output_dir) {
        api.post("/api/open-path", { path: res.output_dir }).catch(() => {});
      }
    } catch (err) {
      toast.error(`导出种子失败：${err.message}`);
    } finally {
      state.seedExportBusy = false;
      if (btn) {
        btn.textContent = "导出种子";
      }
      _syncSegmentOpButtons();
    }
  }

  return {
    hasPendingSeedSaves,
    _segSeedAudioFile,
    _resetSeedSaveTracking,
    flushSeedSaves,
    _buildSeedPayload,
    _applyAutoSeedOrdinals,
    _enqueueSeedSave,
    _scopedSegments,
    _defaultSeedSpeakerName,
    _syncSeedExportName,
    _isSeedBlockedLabel,
    _restoreAutoSeedIfNeeded,
    _isEffectiveSeed,
    _updateSeedStats,
    _syncTrustMainButton,
    trustMainOutput,
    renameActiveSpeaker,
    mergeActiveSpeaker,
    exitSeedMode,
    toggleSeedMode,
    setCurrentSeed,
    resetScopedSeedsToAuto,
    exportSelectedSeeds,
  };
}
