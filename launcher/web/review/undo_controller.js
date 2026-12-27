/**
 * 每个审核视图创建一个撤销控制器。createUndoController(deps) 沿用 initReviewView 的同名绑定。
 *
 * 视图、服务与常量
 *   container: HTMLElement，提供 querySelector(selector)
 *   state: 审核视图共享的可写状态对象
 *     undoStack, currentBatch, detail (segments, speakers), reviews, currentSegIndex,
 *     activeSpeaker, filter, search, seedMode, contextPadCustomized, segmentOpBusy,
 *     mediaVersions, seedOverrides, filteredIndices, inlineEditOrd, saveTimer,
 *     transcriptDirtyOrd, transcriptDraftOrd, transcriptDraftSeq, transcriptSavedSeq,
 *     manualTextVersions, autoSttPending, autoSttRequestDraftSeq, manualEditSeqBySeg,
 *     recentSavedTranscripts
 *   deck: WaveformDeck，使用 path、cancelDrag?.()、pause()、invalidateCache(path)
 *   api: get(path) -> Promise<detail>，post(path, { op_id? }) -> Promise<{ detail? }>
 *   toast: info(message)、warn(message, durationMs?)、error(message)
 *   REGROUP_PENDING_HINT: string
 *   MAX_UNDO: number
 *
 * 交互与片段定位
 *   _isInteractionLocked() -> boolean
 *   _isRegroupPending() -> boolean
 *   _isBatchStructureEditable() -> boolean
 *   _structEditLockHint() -> string
 *   _syncSegmentOpButtons()
 *   _seg(idx?) -> segment | null
 *   _restoreSpeakerFilterValue(prevSpeaker, detail?)
 *   _isNonSeedableSpeaker(speaker?) -> boolean
 *   _isValidActiveSpeaker(speaker, detail?) -> boolean
 *   _setSpeakerFilter(mode, name?)
 *   _clearMultiSelection({ render }?)
 *   _syncExportSpeakerState({ preserveManual, resetForNewBatch }?)
 *   _syncSeedExportName()
 *   _renderSpeakerStrip()
 *   _renderFilterChips()
 *   _renderDecisionGrid()
 *   _renderExportFooter()
 *   _rebuildFiltered(keepScroll?)
 *   selectSegment(segIdx, autoPlay?, { overridePad, force }?)
 *   _syncSelectionToFiltered({ autoPlay }?)
 *   _updateSeedStats()
 *
 * 保存与批次恢复
 *   flushPendingSave({ commitInline }?) -> Promise<boolean>
 *   flushSeedSaves() -> Promise<boolean>
 *   _enqueueSeedSave({ batchName, overrides, nextStates, baselineSnapshots, segByOrd,
 *     errorPrefix?, onRollbackUndo? }) -> Promise<boolean>
 *   _applyBatchDetail(detail, { keepSpeaker, keepOrdinal, preserveContextPad, autoPlay,
 *     preserveUndo, preserveSelection, ensureVisible, discardLocalDraft, _fromLoadDetail,
 *     requestSaveSeq, prevSpeaker }?)
 *   _cancelInlineEdit({ rerender }?)
 *   _markReviewDirty(ords?) -> number
 *   _markManualTextDirty(ord, dirtySeq?)
 *   saveReviewsNow(silent?, { commitInline }?) -> Promise<boolean>
 *
 * 自动转写
 *   _clearAllAutoEditSttTimers({ clearTracking, clearPendingJobs }?)
 *   _segSttKey(seg, batchId?) -> string
 *   _resolveSegSttKey(segOrKey, batchId?) -> string
 *   _cancelAutoEditStt(segOrKey)
 *   _clearPendingEditSttState(seg)
 *   _deleteRecentSttForSeg(seg, fallbackOrd?, eventKey?)
 *   _sttEditSignature(rev) -> string
 *   _sttEditSigMatches(localSig, eventSig) -> boolean
 *   _hasSavedManualEditText(rev) -> boolean
 *   _scheduleAutoEditStt(seg, { delayMs }?)
 */

// 与 app.js 的 basename 保持一致，避免纯函数依赖应用入口。
function basename(pathStr) {
  const s = String(pathStr || "").replace(/\\/g, "/");
  const idx = s.lastIndexOf("/");
  return idx >= 0 ? s.slice(idx + 1) : s;
}

export function segAudioIdentity(seg) {
  if (!seg || typeof seg !== "object") return { audio_rel: "", file_name: "" };
  const audio_rel = String(seg.relative || seg.row?.audio_file || "").replace(/\\/g, "/").trim();
  const file_name = String(
    seg.filename || (audio_rel ? basename(audio_rel) : "") || basename(seg.path || seg.file || seg.audio_file || "")
  ).trim();
  return { audio_rel, file_name };
}

export function segMatchesAudioIdentity(seg, identity) {
  if (!identity || typeof identity !== "object") return true;
  const wantRel = String(identity.audio_rel || "").replace(/\\/g, "/").trim();
  const wantName = String(identity.file_name || "").trim();
  if (!wantRel && !wantName) return true;
  if (!seg) return false;
  const cur = segAudioIdentity(seg);
  if (wantRel && cur.audio_rel) {
    return cur.audio_rel === wantRel;
  }
  if (wantName && cur.file_name) {
    return cur.file_name === wantName;
  }
  return false;
}

export function createUndoController(deps) {
  const {
    container,
    state,
    deck,
    api,
    toast,
    REGROUP_PENDING_HINT,
    MAX_UNDO,
    _isInteractionLocked,
    _isRegroupPending,
    _isBatchStructureEditable,
    _structEditLockHint,
    _syncSegmentOpButtons,
    _seg,
    _restoreSpeakerFilterValue,
    _isNonSeedableSpeaker,
    _isValidActiveSpeaker,
    _setSpeakerFilter,
    _clearMultiSelection,
    _syncExportSpeakerState,
    _syncSeedExportName,
    _renderSpeakerStrip,
    _renderFilterChips,
    _renderDecisionGrid,
    _renderExportFooter,
    _rebuildFiltered,
    selectSegment,
    _syncSelectionToFiltered,
    _updateSeedStats,
    flushPendingSave,
    flushSeedSaves,
    _enqueueSeedSave,
    _applyBatchDetail,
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
  } = deps;

  function syncUndoButton() {
    const undoBtn = container.querySelector("#rev-undo-btn");
    if (undoBtn) {
      const top = state.undoStack[state.undoStack.length - 1];
      const blockedByRegroup = Boolean(_isRegroupPending() && top && top.kind !== "jump_back");
      const blockedByIncomplete = Boolean(top?.kind === "batch_edit" && !_isBatchStructureEditable());
      undoBtn.disabled = state.undoStack.length === 0 || _isInteractionLocked() || blockedByRegroup || blockedByIncomplete;
      undoBtn.title = blockedByRegroup
        ? REGROUP_PENDING_HINT
        : blockedByIncomplete
        ? _structEditLockHint()
        : top?.kind === "jump_back"
        ? "退回原句位置 (Ctrl+Z)"
        : top?.label
        ? `撤销${top.label} (Ctrl+Z)`
        : "撤销上一次修改 (Ctrl+Z)";
    }
  }

  function syncStructureUndoStack(detail) {
    if (!detail || typeof detail !== "object") return;
    if (Array.isArray(detail.structure_undo_ids)) {
      const serverIds = detail.structure_undo_ids
        .filter((id) => id !== null && id !== undefined && String(id).trim() !== "")
        .map((id) => String(id));
      const serverIdSet = new Set(serverIds);
      let invalidCutoff = -1;
      for (let i = 0; i < state.undoStack.length; i++) {
        const entry = state.undoStack[i];
        if (entry?.kind !== "batch_edit") continue;
        if (entry.opId && !serverIdSet.has(String(entry.opId))) {
          invalidCutoff = i;
        }
      }
      if (invalidCutoff >= 0) {
        state.undoStack = state.undoStack.slice(invalidCutoff + 1);
      }
      const batchEditIndices = [];
      for (let i = 0; i < state.undoStack.length; i++) {
        if (state.undoStack[i]?.kind === "batch_edit") batchEditIndices.push(i);
      }
      if (batchEditIndices.length > serverIds.length) {
        const cutoffIdx = batchEditIndices[batchEditIndices.length - serverIds.length - 1];
        state.undoStack = state.undoStack.slice(cutoffIdx + 1);
      }
      syncUndoButton();
      return;
    }
    if (Object.prototype.hasOwnProperty.call(detail, "undo_depth")) {
      const rawDepth = Number(detail.undo_depth);
      if (!Number.isFinite(rawDepth)) return;
      const serverDepth = Math.max(0, Math.floor(rawDepth));
      const batchEditIndices = [];
      for (let i = 0; i < state.undoStack.length; i++) {
        if (state.undoStack[i]?.kind === "batch_edit") batchEditIndices.push(i);
      }
      if (batchEditIndices.length > serverDepth) {
        const cutoffIdx = batchEditIndices[batchEditIndices.length - serverDepth - 1];
        state.undoStack = state.undoStack.slice(cutoffIdx + 1);
        syncUndoButton();
      }
    }
  }

  function pushUndo(ordinals, { includeSeedState = false } = {}) {
    const snapshot = {};
    const audioIdentities = {};
    const seedSnapshot = includeSeedState ? {} : null;
    const segByOrd = new Map(
      (state.detail?.segments || [])
        .filter((s) => s && s.ordinal != null)
        .map((s) => [String(s.ordinal), s])
    );
    for (const ord of ordinals) {
      const k = String(ord);
      snapshot[k] = state.reviews[k] ? JSON.parse(JSON.stringify(state.reviews[k])) : undefined;
      const seg = segByOrd.get(k);
      if (seg) {
        audioIdentities[k] = segAudioIdentity(seg);
        if (seedSnapshot) {
          seedSnapshot[k] = {
            is_seed: Boolean(seg.is_seed),
            ...(Object.prototype.hasOwnProperty.call(seg, "seed_auto") ? { seed_auto: Boolean(seg.seed_auto) } : {}),
            ...(Object.prototype.hasOwnProperty.call(seg, "_seedAutoBeforeWrong")
              ? { _seedAutoBeforeWrong: Boolean(seg._seedAutoBeforeWrong) }
              : {}),
          };
        }
      } else if (snapshot[k]?.filename) {
        audioIdentities[k] = { audio_rel: "", file_name: String(snapshot[k].filename) };
      }
    }
    const entry = {
      kind: "review",
      snapshot,
      audioIdentities,
      ...(seedSnapshot ? { seedSnapshot } : {}),
      segIndex: state.currentSegIndex,
    };
    state.undoStack.push(entry);
    if (state.undoStack.length > MAX_UNDO) state.undoStack.shift();
    syncUndoButton();
    return entry;
  }

  function pushBatchEditUndo({
    label,
    opId = null,
    syncDetail = null,
    prevOrdinal = null,
    prevSpeaker = undefined,
    prevFilter = undefined,
    prevSearch = undefined,
    prevSeedMode = undefined,
    prevContextPad = undefined,
    prevContextPadCustomized = undefined,
    affectedPaths = [],
  } = {}) {
    const resolvedOpId =
      opId !== null && opId !== undefined && String(opId).trim() !== ""
        ? String(opId)
        : Array.isArray(syncDetail?.structure_undo_ids) && syncDetail.structure_undo_ids.length > 0
        ? String(syncDetail.structure_undo_ids[syncDetail.structure_undo_ids.length - 1])
        : null;
    state.undoStack.push({
      kind: "batch_edit",
      label: label || "片段修改",
      opId: resolvedOpId,
      prevOrdinal,
      prevSpeaker,
      prevFilter,
      prevSearch,
      prevSeedMode,
      prevContextPad,
      prevContextPadCustomized,
      affectedPaths: Array.isArray(affectedPaths) ? affectedPaths.filter(Boolean) : [],
    });
    if (state.undoStack.length > MAX_UNDO) state.undoStack.shift();
    if (syncDetail) {
      syncStructureUndoStack(syncDetail);
    }
    syncUndoButton();
  }

  function pushJumpBackUndo({
    targetOrdinal,
    prevSpeaker,
    prevFilter,
    prevSearch,
    prevSeedMode,
    prevContextPad,
    prevContextPadCustomized,
  } = {}) {
    state.undoStack.push({
      kind: "jump_back",
      label: "退回原句位置",
      targetOrdinal,
      prevSpeaker,
      prevFilter,
      prevSearch,
      prevSeedMode,
      prevContextPad,
      prevContextPadCustomized,
    });
    if (state.undoStack.length > MAX_UNDO) state.undoStack.shift();
    syncUndoButton();
  }

  async function undoLast() {
    if (!state.undoStack.length || _isInteractionLocked() || !state.currentBatch) return;

    while (state.undoStack.length > 0 && state.undoStack[state.undoStack.length - 1]?.kind === "jump_back") {
      const jumpTop = state.undoStack[state.undoStack.length - 1];
      const segs = state.detail?.segments || [];
      const targetExists =
        jumpTop.targetOrdinal != null &&
        segs.some((s) => Number(s.ordinal) === Number(jumpTop.targetOrdinal));
      const curOrd = _seg()?.ordinal ?? null;
      const sameOrd =
        curOrd !== null &&
        jumpTop.targetOrdinal != null &&
        Number(curOrd) === Number(jumpTop.targetOrdinal);
      const sameSpeaker = jumpTop.prevSpeaker === undefined || state.activeSpeaker === jumpTop.prevSpeaker;
      const sameFilter = jumpTop.prevFilter === undefined || state.filter === jumpTop.prevFilter;
      const sameSearch = jumpTop.prevSearch === undefined || state.search === jumpTop.prevSearch;
      const sameSeedMode =
        jumpTop.prevSeedMode === undefined || Boolean(state.seedMode) === Boolean(jumpTop.prevSeedMode);
      if (!targetExists || (sameOrd && sameSpeaker && sameFilter && sameSearch && sameSeedMode)) {
        state.undoStack.pop();
        syncUndoButton();
        continue;
      }
      break;
    }
    if (!state.undoStack.length) return;

    const top = state.undoStack[state.undoStack.length - 1];

    if (top.kind === "jump_back") {
      deck.cancelDrag?.();
      deck.pause();
      state.segmentOpBusy = true;
      _syncSegmentOpButtons();
      try {
        const saved = await flushPendingSave();
        if (!saved) return;
        if (state.undoStack[state.undoStack.length - 1] !== top) return;
        state.undoStack.pop();
        syncUndoButton();

        if (top.prevSpeaker !== undefined) {
          _restoreSpeakerFilterValue(top.prevSpeaker, state.detail);
        }
        if (top.prevSeedMode !== undefined) {
          state.seedMode = Boolean(top.prevSeedMode && !_isNonSeedableSpeaker(state.activeSpeaker));
        }
        if (top.prevFilter !== undefined) {
          state.filter = top.prevFilter === "seeds" && !state.seedMode ? "all" : top.prevFilter;
        }
        if (top.prevSearch !== undefined) {
          state.search = top.prevSearch;
          const searchInput = container.querySelector("#rev-search-input");
          if (searchInput) searchInput.value = top.prevSearch;
        }

        _clearMultiSelection({ render: false });
        _syncExportSpeakerState();
        if (state.seedMode) _syncSeedExportName();
        _renderSpeakerStrip();
        _renderFilterChips();
        _renderDecisionGrid();
        _renderExportFooter();
        _rebuildFiltered(false);

        const targetIdx = (state.detail?.segments || []).findIndex(
          (s) => Number(s.ordinal) === Number(top.targetOrdinal)
        );
        if (top.prevContextPadCustomized !== undefined) {
          state.contextPadCustomized = top.prevContextPadCustomized;
        }
        if (targetIdx >= 0) {
          selectSegment(targetIdx, false, {
            overridePad: top.prevContextPad !== undefined ? top.prevContextPad : null,
            force: true,
          });
          if (top.prevContextPadCustomized !== undefined) {
            state.contextPadCustomized = top.prevContextPadCustomized;
          }
        }

        const nextTop = state.undoStack[state.undoStack.length - 1];
        if (nextTop?.kind === "batch_edit") {
          toast.info(`已退回原句位置（再按 Ctrl+Z 撤销${nextTop.label || "上一次修改"}）`);
        } else if (nextTop?.kind === "review") {
          toast.info("已退回原句位置（再按 Ctrl+Z 撤销标注修改）");
        } else if (nextTop?.kind === "seeds") {
          toast.info("已退回原句位置（再按 Ctrl+Z 撤销选种修改）");
        } else {
          toast.info("已退回原句位置");
        }
      } finally {
        state.segmentOpBusy = false;
        _syncSegmentOpButtons();
      }
      return;
    }

    if (top.kind === "batch_edit") {
      if (!_isBatchStructureEditable()) {
        toast.warn(_structEditLockHint());
        return;
      }
      const batchId = state.currentBatch;
      const curSeg = _seg();
      const curOrd = curSeg?.ordinal ?? null;
      const curPath = curSeg ? curSeg.path || curSeg.file || curSeg.audio_file || "" : "";
      const activeDeckPath = deck.path || "";

      deck.cancelDrag?.();
      deck.pause();
      state.segmentOpBusy = true;
      _syncSegmentOpButtons();
      try {
        const saved = await flushPendingSave();
        if (!saved) return;
        if (!(await flushSeedSaves())) {
          toast.error("选种状态保存存在失败，已取消撤销结构修改，请确认后重试");
          return;
        }
        if (state.currentBatch !== batchId || state.undoStack[state.undoStack.length - 1] !== top) {
          toast.warn("撤销记录已变化，请确认后重试");
          return;
        }
        _clearAllAutoEditSttTimers({ clearTracking: true });
        const undoPayload =
          top.opId !== null && top.opId !== undefined && String(top.opId).trim() !== ""
            ? { op_id: String(top.opId).trim() }
            : {};
        const res = await api.post(`/api/batches/${encodeURIComponent(batchId)}/undo-edit`, undoPayload);
        if (state.undoStack[state.undoStack.length - 1] === top) {
          state.undoStack.pop();
        }

        const ver = Date.now();
        const bustPaths = new Set();
        if (Array.isArray(top.affectedPaths)) {
          for (const p of top.affectedPaths) {
            if (p) bustPaths.add(p);
          }
        }
        if (curPath) bustPaths.add(curPath);
        if (activeDeckPath) bustPaths.add(activeDeckPath);
        const keepOrd = top.prevOrdinal ?? curOrd;
        if (res?.detail && Array.isArray(res.detail.segments)) {
          const targetOrd = top.prevOrdinal != null ? top.prevOrdinal : keepOrd;
          if (targetOrd != null) {
            const restoredSeg = res.detail.segments.find((s) => Number(s.ordinal) === Number(targetOrd));
            const restoredPath = restoredSeg ? restoredSeg.path || restoredSeg.file || restoredSeg.audio_file || "" : "";
            if (restoredPath) bustPaths.add(restoredPath);
          }
        }
        for (const p of bustPaths) {
          state.mediaVersions.set(p, ver);
          deck.invalidateCache(p);
        }

        const prevActiveSpeaker = state.activeSpeaker;
        if (top.prevSpeaker !== undefined) {
          _restoreSpeakerFilterValue(top.prevSpeaker, res?.detail || null);
        } else if (res?.detail && state.activeSpeaker && !_isValidActiveSpeaker(state.activeSpeaker, res.detail)) {
          _setSpeakerFilter("all", "");
        }
        if (top.prevSeedMode !== undefined) {
          state.seedMode = Boolean(top.prevSeedMode && !_isNonSeedableSpeaker(state.activeSpeaker));
        } else if (state.seedMode && _isNonSeedableSpeaker(state.activeSpeaker)) {
          state.seedMode = false;
        }
        if (top.prevFilter !== undefined) {
          state.filter = top.prevFilter === "seeds" && !state.seedMode ? "all" : top.prevFilter;
        } else if (state.filter === "seeds" && !state.seedMode) {
          state.filter = "all";
        }
        if (top.prevSearch !== undefined) {
          state.search = top.prevSearch;
          const searchInput = container.querySelector("#rev-search-input");
          if (searchInput) searchInput.value = top.prevSearch;
        }
        if (res?.detail) {
          _applyBatchDetail(res.detail, {
            keepSpeaker: true,
            keepOrdinal: keepOrd,
            preserveContextPad: top.prevContextPad !== undefined ? top.prevContextPad : null,
            preserveUndo: true,
            discardLocalDraft: true,
            autoPlay: false,
            prevSpeaker: prevActiveSpeaker,
          });
          if (top.prevContextPadCustomized !== undefined) {
            state.contextPadCustomized = top.prevContextPadCustomized;
          }
        }
        toast.info(`已撤销${top.label || "上一次片段修改"}`);
      } catch (err) {
        const msg = String(err?.message || err || "");
        const errUndoIds =
          (Array.isArray(err?.structure_undo_ids) && err.structure_undo_ids) ||
          (Array.isArray(err?.payload?.structure_undo_ids) && err.payload.structure_undo_ids) ||
          (Array.isArray(err?.data?.structure_undo_ids) && err.data.structure_undo_ids) ||
          null;
        const isUndoConflict = Boolean(
          errUndoIds ||
            msg.includes("没有可撤销") ||
            msg.includes("撤销记录已变化") ||
            Number(err?.status) === 404 ||
            Number(err?.status) === 409 ||
            err?.code === "undo_conflict"
        );
        if (isUndoConflict && state.currentBatch === batchId) {
          let serverUndoIds = errUndoIds;
          let syncedFromServer = false;
          if (serverUndoIds) {
            syncStructureUndoStack({ structure_undo_ids: serverUndoIds });
            syncedFromServer = true;
          } else {
            try {
              const latestDetail = await api.get(`/api/batches/${encodeURIComponent(batchId)}`);
              if (state.currentBatch === batchId && latestDetail && typeof latestDetail === "object") {
                if (Array.isArray(latestDetail.structure_undo_ids)) {
                  serverUndoIds = latestDetail.structure_undo_ids;
                  syncStructureUndoStack(latestDetail);
                  syncedFromServer = true;
                } else if (Object.prototype.hasOwnProperty.call(latestDetail, "undo_depth")) {
                  syncStructureUndoStack(latestDetail);
                  syncedFromServer = true;
                }
              }
            } catch {
              // Fall back to local cutoff pruning below
            }
          }
          // If server history still exists but top.opId is no longer the backend stack tail
          // (e.g. another structural op happened on top of it), prune stale entries through top.
          const topIdx = state.undoStack.lastIndexOf(top);
          if (topIdx >= 0) {
            const normalizedServerIds = Array.isArray(serverUndoIds)
              ? serverUndoIds
                  .filter((id) => id !== null && id !== undefined && String(id).trim() !== "")
                  .map((id) => String(id))
              : null;
            const lastServerId =
              normalizedServerIds && normalizedServerIds.length > 0
                ? normalizedServerIds[normalizedServerIds.length - 1]
                : null;
            const topNoLongerTail = Boolean(
              !syncedFromServer ||
                (normalizedServerIds &&
                  (!top.opId || lastServerId !== String(top.opId)))
            );
            if (topNoLongerTail) {
              state.undoStack = state.undoStack.slice(topIdx + 1);
            }
          }
          syncUndoButton();
        }
        toast.error(`撤销修改失败：${msg}`);
      } finally {
        state.segmentOpBusy = false;
        _syncSegmentOpButtons();
      }
      return;
    }

    if (top.kind === "seeds") {
      if (_isRegroupPending()) {
        toast.warn(REGROUP_PENDING_HINT);
        return;
      }
      const item = state.undoStack.pop();
      const segs = state.detail?.segments || [];
      const segByOrd = new Map();
      for (const s of segs) {
        const ord = Number(s.ordinal);
        if (!segByOrd.has(ord)) segByOrd.set(ord, s);
      }
      const prevOverrides = item.prevOverrides || {};
      const audioIdentities = item.audioIdentities && typeof item.audioIdentities === "object" ? item.audioIdentities : {};
      for (const ordKey of Object.keys(prevOverrides)) {
        const seg = segByOrd.get(Number(ordKey));
        if (!seg || !segMatchesAudioIdentity(seg, audioIdentities[ordKey])) {
          syncUndoButton();
          toast.warn("目标片段音频已变化，已安全取消该条选种撤销以免错写其他音频", 4200);
          return;
        }
      }
      const baselineSnapshots = {};
      const nextStates = {};
      for (const ordKey of Object.keys(prevOverrides)) {
        const seg = segByOrd.get(Number(ordKey));
        const hadOverride = Object.prototype.hasOwnProperty.call(state.seedOverrides, ordKey);
        baselineSnapshots[ordKey] = {
          isSeed: Boolean(seg?.is_seed),
          hadOverride,
          override: hadOverride ? Boolean(state.seedOverrides[ordKey]) : undefined,
        };
      }
      for (const [ordKey, val] of Object.entries(item.prevIsSeed || {})) {
        const seg = segByOrd.get(Number(ordKey));
        if (seg) seg.is_seed = Boolean(val);
      }
      for (const [ordKey, val] of Object.entries(prevOverrides)) {
        const seg = segByOrd.get(Number(ordKey));
        if (val === null || val === undefined) {
          delete state.seedOverrides[ordKey];
          nextStates[ordKey] = {
            isSeed: Boolean(seg?.is_seed),
            hadOverride: false,
            override: undefined,
          };
        } else {
          state.seedOverrides[ordKey] = Boolean(val);
          nextStates[ordKey] = {
            isSeed: Boolean(seg?.is_seed),
            hadOverride: true,
            override: Boolean(val),
          };
        }
      }
      syncUndoButton();
      _rebuildFiltered(false);
      if (
        item.segIndex >= 0 &&
        item.segIndex < segs.length &&
        state.filteredIndices.includes(item.segIndex)
      ) {
        selectSegment(item.segIndex, false);
      } else {
        _syncSelectionToFiltered({ autoPlay: false });
      }
      _updateSeedStats();

      const batchName = state.currentBatch;
      const undoStackLenAfterPop = state.undoStack.length;
      _enqueueSeedSave({
        batchName,
        overrides: prevOverrides,
        nextStates,
        baselineSnapshots,
        segByOrd,
        errorPrefix: "撤销选种状态保存失败",
        onRollbackUndo: () => {
          if (state.undoStack.length === undoStackLenAfterPop) {
            state.undoStack.push(item);
            if (state.undoStack.length > MAX_UNDO) state.undoStack.shift();
          }
        },
      });
      toast.info("已撤销上一次选种修改");
      return;
    }

    if (_isRegroupPending()) {
      toast.warn(REGROUP_PENDING_HINT);
      return;
    }
    const item = state.undoStack.pop();
    const audioIdentities = item.audioIdentities && typeof item.audioIdentities === "object" ? item.audioIdentities : {};
    const liveSegs = state.detail?.segments || [];
    for (const [k, prev] of Object.entries(item.snapshot || {})) {
      const ordNum = Number(k);
      const restoredSeg = liveSegs.find((s) => Number(s.ordinal) === ordNum);
      const expectedIdentity =
        audioIdentities[k] || (prev?.filename ? { audio_rel: "", file_name: String(prev.filename) } : null);
      if (expectedIdentity && (!restoredSeg || !segMatchesAudioIdentity(restoredSeg, expectedIdentity))) {
        syncUndoButton();
        toast.warn("目标片段音频已变化，已安全取消该条标注撤销以免错写其他音频", 4200);
        return;
      }
    }
    if (state.inlineEditOrd !== null) {
      _cancelInlineEdit({ rerender: false });
    }
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = null;
    }
    state.transcriptDirtyOrd = null;
    state.transcriptDraftOrd = null;
    state.transcriptDraftSeq += 1;
    state.transcriptSavedSeq = state.transcriptDraftSeq;
    const restoredOrds = [];
    const restoredManualOrds = [];
    const restoredAutoSttSegs = [];
    for (const [k, prev] of Object.entries(item.snapshot || {})) {
      const ordNum = Number(k);
      const curRev = state.reviews[k];
      const prevIsPartial = prev?.label === "partial";
      const prevField = prevIsPartial ? "partial_text" : "revised_text";
      const prevAutoFlag = prevIsPartial ? "partial_stt_auto" : "boundary_stt_auto";
      const prevIsAuto = Boolean(prev && prev[prevAutoFlag]);
      const prevHasRevised = Boolean(prev && prev.revised_text !== undefined && prev.revised_text !== null);
      const curHasRevised = Boolean(curRev && curRev.revised_text !== undefined && curRev.revised_text !== null);
      const prevHasPartial = Boolean(prev && prev.partial_text !== undefined && prev.partial_text !== null);
      const curHasPartial = Boolean(curRev && curRev.partial_text !== undefined && curRev.partial_text !== null);
      const revisedChanged =
        prevHasRevised !== curHasRevised ||
        (prevHasRevised && String(prev.revised_text) !== String(curRev.revised_text));
      const partialChanged =
        prevHasPartial !== curHasPartial ||
        (prevHasPartial && String(prev.partial_text) !== String(curRev.partial_text));
      const textChanged = revisedChanged || partialChanged;
      const restoredManualText = Boolean(textChanged && !prevIsAuto);
      if (Number.isFinite(ordNum)) {
        restoredOrds.push(ordNum);
        if (restoredManualText) {
          restoredManualOrds.push(ordNum);
        } else if (prev === undefined || prevIsAuto) {
          state.manualTextVersions.delete(ordNum);
        }
      }
      const restoredSeg = (state.detail?.segments || []).find((s) => Number(s.ordinal) === ordNum);
      const segKey = restoredSeg ? _segSttKey(restoredSeg) : _resolveSegSttKey(ordNum);
      _cancelAutoEditStt(segKey);
      if (restoredSeg) {
        _clearPendingEditSttState(restoredSeg);
      } else if (segKey) {
        state.autoSttPending.delete(segKey);
        state.autoSttRequestDraftSeq.delete(segKey);
      }
      if (segKey && restoredManualText) {
        state.manualEditSeqBySeg.set(segKey, state.transcriptDraftSeq);
      }
      _deleteRecentSttForSeg(restoredSeg, ordNum);
      for (const [recentKey, recentEntry] of [...state.recentSavedTranscripts.entries()]) {
        if (recentEntry && Number(recentEntry.ordinal) === ordNum) {
          state.recentSavedTranscripts.delete(recentKey);
        }
      }
      if (prev === undefined) {
        delete state.reviews[k];
      } else {
        const restoredRev = { ...prev };
        const restoredSig = _sttEditSignature(restoredRev);
        if (restoredRev[prevAutoFlag]) {
          if (
            restoredRev.stt_edit_sig === undefined ||
            restoredRev.stt_edit_sig === null ||
            (restoredSig && restoredRev.stt_edit_sig === "")
          ) {
            restoredRev.stt_edit_sig = restoredSig;
          } else if (restoredSig && _sttEditSigMatches(restoredSig, restoredRev.stt_edit_sig)) {
            restoredRev.stt_edit_sig = restoredSig;
          }
        }
        state.reviews[k] = restoredRev;
        if (restoredSeg && restoredSig && !_hasSavedManualEditText(restoredRev)) {
          const hasMatchingAuto =
            Boolean(restoredRev[prevAutoFlag]) &&
            Boolean(String(restoredRev[prevField] ?? "").trim()) &&
            _sttEditSigMatches(restoredSig, restoredRev.stt_edit_sig);
          if (!hasMatchingAuto) {
            restoredAutoSttSegs.push(restoredSeg);
          }
        }
      }
      if (
        restoredSeg &&
        item.seedSnapshot &&
        Object.prototype.hasOwnProperty.call(item.seedSnapshot, k)
      ) {
        const prevSeed = item.seedSnapshot[k];
        if (prevSeed && typeof prevSeed === "object") {
          if (Object.prototype.hasOwnProperty.call(prevSeed, "is_seed")) {
            restoredSeg.is_seed = Boolean(prevSeed.is_seed);
          }
          if (Object.prototype.hasOwnProperty.call(prevSeed, "seed_auto")) {
            restoredSeg.seed_auto = Boolean(prevSeed.seed_auto);
          }
          if (Object.prototype.hasOwnProperty.call(prevSeed, "_seedAutoBeforeWrong")) {
            restoredSeg._seedAutoBeforeWrong = Boolean(prevSeed._seedAutoBeforeWrong);
          } else {
            delete restoredSeg._seedAutoBeforeWrong;
          }
        }
      }
    }
    const undoDirtySeq = _markReviewDirty(restoredOrds);
    for (const ordNum of restoredManualOrds) {
      _markManualTextDirty(ordNum, undoDirtySeq);
    }
    syncUndoButton();
    _rebuildFiltered(false);
    if (
      item.segIndex >= 0 &&
      item.segIndex < (state.detail?.segments.length || 0) &&
      state.filteredIndices.includes(item.segIndex)
    ) {
      selectSegment(item.segIndex, false);
    } else {
      _syncSelectionToFiltered({ autoPlay: false });
    }
    _updateSeedStats();
    if (!(state.detail?.speakers || []).some((s) => s.speaker_label)) {
      _renderSpeakerStrip();
    }
    const undoBatch = state.currentBatch;
    const saved = await saveReviewsNow(true, { commitInline: true });
    if (saved && state.currentBatch === undoBatch && restoredAutoSttSegs.length > 0) {
      for (const segItem of restoredAutoSttSegs) {
        const liveSeg =
          (state.detail?.segments || []).find((s) => Number(s.ordinal) === Number(segItem.ordinal)) || segItem;
        _scheduleAutoEditStt(liveSeg);
      }
    }
    toast.info(item.label ? `已撤销${item.label}` : "已撤销上一次标注修改");
  }

  return {
    syncUndoButton,
    syncStructureUndoStack,
    pushUndo,
    pushBatchEditUndo,
    pushJumpBackUndo,
    undoLast,
  };
}
