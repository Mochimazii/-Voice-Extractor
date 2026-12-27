/**
 * Voice Extractor Studio — LLM Subtitle Text Correction Modal & Reconnect Controller
 */

import { segAudioIdentity } from "./undo_controller.js";
import { applyManualTextToReview } from "./sync_store.js";

function hasSubtitleContext(seg) {
  const sc = seg?.row?.diagnostics?.subtitle_context;
  if (!sc) return false;
  if (typeof sc === "string") return sc.trim().length > 0;
  if (Array.isArray(sc)) return sc.length > 0;
  if (typeof sc === "object") return Object.keys(sc).length > 0;
  return Boolean(sc);
}

export function createLlmCorrectionController(svc) {
  const { container, state, ctx } = svc;
  const { api, store, toast, modal, escapeHtml, switchView } = ctx;

  let llmCorrectBusy = false;
  let llmCorrectSeq = 0;
  let activeLlmCorrectJob = null;

  function syncLlmCorrectButton() {
    const btn = container.querySelector("#rev-llm-correct-btn");
    if (!btn) return;
    const regroupPending = svc.isRegroupPending();
    const hasBatch = Boolean(state.currentBatch && state.detail && (state.detail.segments || []).length > 0);
    btn.disabled = !hasBatch || svc.cmd.isInteractionLocked() || llmCorrectBusy || regroupPending;
    btn.textContent = llmCorrectBusy ? "LLM 纠偏中…" : "LLM 字幕纠偏";
    btn.title = regroupPending ? svc.REGROUP_PENDING_HINT : "使用 LLM 结合对齐字幕批量纠偏台词文本";
  }

  function clearActiveJob() {
    activeLlmCorrectJob = null;
    llmCorrectBusy = false;
    syncLlmCorrectButton();
  }

  function handleLlmCorrectionReconnect(activity) {
    if (!llmCorrectBusy) return false;
    const job = activeLlmCorrectJob;
    if (job && !job.submitted) {
      job.reconnectedBeforeSubmit = true;
      return false;
    }
    if (activity === "llm_correction") return false;

    const refs = job?.modalRefs && !job.modalRefs.closed ? job.modalRefs : null;
    clearActiveJob();
    if (refs) refs.closeModal();
    return true;
  }

  async function refreshAfterLlmReconnect(targetBatch) {
    svc.sync.cancelSaveTimer();
    try {
      const latestDetail = await api.get(`/api/batches/${encodeURIComponent(targetBatch)}`);
      if (state.currentBatch !== targetBatch) return;
      const mergeInfo = svc.sync.mergeServerDetail(latestDetail, {
        keepSpeaker: true,
        keepOrdinal: svc.seg()?.ordinal ?? null,
        preserveUndo: true,
        preserveSelection: true,
      });
      if (mergeInfo.droppedCount > 0) {
        toast.warn(`有 ${mergeInfo.droppedCount} 句的序号已在后台变更，已保留服务端最新片段`, 4200);
      }
      if (mergeInfo.hasLocalDirty && !svc.isRegroupPending()) {
        await svc.sync.saveNow(true);
      }
    } catch (err) {
      if (state.currentBatch !== targetBatch) return;
      if (svc.sync.isDirty() && !svc.sync.hasSaveTimer()) svc.sync.scheduleSave(350);
      toast.warn(`连接已恢复，但刷新当前批次失败：${err.message}`, 4800);
      return;
    }
    toast.info("连接已恢复，LLM 字幕纠偏已结束并已刷新当前批次", 4800);
  }

  function handleLlmCorrectionProgress(ev) {
    if (!ev || typeof ev !== "object") return;
    const job = activeLlmCorrectJob;
    if (!job) return;

    const normPath = (p) => String(p || "").replace(/\\/g, "/").trim();
    const jobBatch = String(job.batch || job.batchName || "").trim();
    const jobBatchPath = normPath(job.batchPath);
    const jobId = job.jobId !== undefined && job.jobId !== null ? String(job.jobId).trim() : "";

    const evBatch = String(ev.batch ?? ev.result?.batch ?? "").trim();
    const evBatchPath = normPath(ev.batch_path ?? ev.result?.batch_path ?? "");
    const rawEvJobId = ev.job_id ?? ev.result?.job_id;
    const evJobId = rawEvJobId !== undefined && rawEvJobId !== null ? String(rawEvJobId).trim() : "";

    if (evBatch && evBatch !== jobBatch) return;
    if (evBatchPath && jobBatchPath && evBatchPath !== jobBatchPath) return;

    if (!job.submitted) {
      if (!Array.isArray(job.earlyEvents)) job.earlyEvents = [];
      job.earlyEvents.push(ev);
      return;
    }

    if (evJobId && jobId && evJobId !== jobId) return;

    const curBatch = String(state.currentBatch || "").trim();
    const curBatchPath = normPath(state.detail?.path);
    const matchesCurrentBatch = Boolean(
      curBatch &&
        curBatch === jobBatch &&
        (!evBatch || evBatch === curBatch) &&
        (!evBatchPath || !curBatchPath || evBatchPath === curBatchPath)
    );
    if (!matchesCurrentBatch && ev.status !== "complete" && ev.status !== "error") return;

    const modalRefsActive = job.modalRefs && !job.modalRefs.closed ? job.modalRefs : null;
    const refs = matchesCurrentBatch ? modalRefsActive : null;

    if (refs) {
      refs.progWrap?.classList.remove("is-hidden", "is-error", "is-complete");
      const pct = Math.max(0, Math.min(100, Math.round((Number(ev.progress) || 0) * 100)));
      if (refs.msgEl && ev.message) refs.msgEl.textContent = ev.message;
      if (refs.pctEl) refs.pctEl.textContent = `${pct}%`;
      if (refs.fillEl) refs.fillEl.style.width = `${pct}%`;
    }

    if (ev.status === "complete") {
      clearActiveJob();

      const res = ev.result && typeof ev.result === "object" ? ev.result : {};
      const updatedCount = Number(res.updated_count ?? 0);
      const unchangedCount = Number(res.unchanged_count ?? 0);
      const failedBatches = Number(res.failed_batches ?? 0);
      let mergedHere = false;
      let appliedCount = 0;
      let preservedLocalCount = 0;

      if (matchesCurrentBatch && res.reviews && typeof res.reviews === "object") {
        mergedHere = true;
        const serverReviews = res.reviews;
        const baseReviews = job.baselineReviews || {};
        const baseTexts = job.baselineTextByOrd || {};
        const segByOrd = new Map(
          (state.detail?.segments || [])
            .filter((s) => s && s.ordinal != null)
            .map((s) => [String(s.ordinal), s])
        );

        const mergedReviews = JSON.parse(JSON.stringify(state.reviews || {}));
        const undoSnapshot = {};
        const appliedOrds = new Set();
        const resaveOrds = new Set();
        let needsResave = false;

        const activeInlineOrd =
          state.inlineEditOrd !== null && Number.isFinite(Number(state.inlineEditOrd))
            ? Number(state.inlineEditOrd)
            : null;
        const hasDirtyInlineEdit = Boolean(
          activeInlineOrd !== null && svc.sync.isInlineEditDirtyForOrd(activeInlineOrd)
        );

        const allKeys = new Set([
          ...Object.keys(baseReviews),
          ...Object.keys(mergedReviews),
          ...Object.keys(serverReviews),
        ]);

        for (const k of allKeys) {
          const seg = segByOrd.get(k);
          const baseRev = Object.prototype.hasOwnProperty.call(baseReviews, k) ? baseReviews[k] : undefined;
          const localRev = Object.prototype.hasOwnProperty.call(mergedReviews, k) ? mergedReviews[k] : undefined;
          const srvRev = Object.prototype.hasOwnProperty.call(serverReviews, k) ? serverReviews[k] : undefined;

          const baseInfo = baseTexts[k] || {
            isPartial: baseRev?.label === "partial",
            text:
              baseRev?.label === "partial"
                ? String(baseRev?.partial_text ?? "")
                : baseRev && baseRev.revised_text !== undefined && baseRev.revised_text !== null
                ? String(baseRev.revised_text)
                : String(seg?.text ?? seg?.raw_text ?? ""),
          };

          let srvField = "";
          let srvTextVal = undefined;
          if (srvRev && typeof srvRev === "object") {
            if (
              baseInfo.isPartial &&
              srvRev.partial_text !== undefined &&
              srvRev.partial_text !== null &&
              String(srvRev.partial_text) !== baseInfo.text
            ) {
              srvField = "partial_text";
              srvTextVal = String(srvRev.partial_text);
            } else if (
              !baseInfo.isPartial &&
              srvRev.revised_text !== undefined &&
              srvRev.revised_text !== null &&
              String(srvRev.revised_text) !== baseInfo.text
            ) {
              srvField = "revised_text";
              srvTextVal = String(srvRev.revised_text);
            }
          }

          const localIsPartial = localRev?.label === "partial";
          const localText = localIsPartial
            ? String(localRev?.partial_text ?? "")
            : localRev && localRev.revised_text !== undefined && localRev.revised_text !== null
            ? String(localRev.revised_text)
            : String(seg?.text ?? seg?.raw_text ?? "");
          const segManualSeq = seg ? svc.stt.getManualEditSeq(seg) : 0;
          const ordNum = Number(k);
          const localTextDeviated =
            localIsPartial !== baseInfo.isPartial ||
            localText !== baseInfo.text ||
            segManualSeq > (job.startDraftSeq ?? 0) ||
            svc.sync.hasUnsavedTranscriptForOrd(ordNum);

          if (srvField) {
            if (localTextDeviated) {
              if (srvTextVal !== localText) {
                preservedLocalCount += 1;
                needsResave = true;
              }
            } else {
              undoSnapshot[k] = localRev !== undefined ? JSON.parse(JSON.stringify(localRev)) : undefined;
              const nextEntry =
                localRev && typeof localRev === "object"
                  ? { ...localRev }
                  : {
                      ordinal: seg ? seg.ordinal : Number(k),
                      filename: seg?.filename || srvRev?.filename || "",
                    };
              if (!nextEntry.filename && (seg?.filename || srvRev?.filename)) {
                nextEntry.filename = seg?.filename || srvRev?.filename;
              }
              applyManualTextToReview(nextEntry, srvField === "partial_text", srvTextVal);
              mergedReviews[k] = nextEntry;
              appliedOrds.add(k);
              appliedCount += 1;
            }
          }

          if (JSON.stringify(mergedReviews[k] ?? null) !== JSON.stringify(srvRev ?? null)) {
            needsResave = true;
            if (Number.isFinite(ordNum)) resaveOrds.add(ordNum);
          }
        }

        if (Object.prototype.hasOwnProperty.call(res, "review_revision")) {
          svc.sync.setRevision(res.review_revision);
        }

        if (appliedCount > 0) {
          const undoAudioIdentities = {};
          for (const ordKey of Object.keys(undoSnapshot)) {
            const seg = segByOrd.get(ordKey);
            if (seg) undoAudioIdentities[ordKey] = segAudioIdentity(seg);
          }
          state.undoStack.push({
            kind: "review",
            label: "LLM 字幕纠偏",
            snapshot: undoSnapshot,
            audioIdentities: undoAudioIdentities,
            segIndex: state.currentSegIndex >= 0 ? state.currentSegIndex : job.segIndex,
          });
          if (state.undoStack.length > svc.MAX_UNDO) state.undoStack.shift();
          svc.undo.syncUndoButton();
        }

        state.reviews = mergedReviews;
        if (state.detail) {
          state.detail.reviews = JSON.parse(JSON.stringify(needsResave ? serverReviews : mergedReviews));
        }
        for (const ordKey of appliedOrds) {
          svc.stt.cancelForSegment(segByOrd.get(ordKey), ordKey);
        }
        if (needsResave) {
          svc.sync.markDirty(resaveOrds);
          svc.sync.scheduleSave(150);
        }
        if (!hasDirtyInlineEdit && activeInlineOrd !== null && appliedOrds.has(String(activeInlineOrd))) {
          svc.list.syncCleanInlineEditFromSeg(segByOrd.get(String(activeInlineOrd)));
        }
        svc.list.rebuildFiltered(true);
        svc.list.renderVirtualRows();
        svc.deckView.renderDeck();
      }

      if (modalRefsActive) modalRefsActive.closeModal();

      const displayUpdated = mergedHere ? appliedCount : updatedCount;
      const failNote = failedBatches > 0 ? `（${failedBatches} 批失败）` : "";
      const keptNote = preservedLocalCount > 0 ? `，保留 ${preservedLocalCount} 句人工修改` : "";
      const batchPrefix = !mergedHere && jobBatch ? `批次「${jobBatch}」` : "";
      const undoNote = mergedHere && appliedCount > 0 ? "（按 Ctrl+Z 可撤销）" : "";
      if (displayUpdated > 0) {
        toast.success(
          `${batchPrefix}已纠偏 ${displayUpdated} 句${keptNote}，未变化 ${unchangedCount} 句${failNote}${undoNote}`,
          5200
        );
      } else {
        toast.info(`${batchPrefix}已纠偏 0 句${keptNote}，未变化 ${unchangedCount} 句${failNote}`, 4200);
      }
      return;
    }

    if (ev.status === "error") {
      clearActiveJob();
      const errMsg = ev.error || ev.message || "未知错误";
      if (modalRefsActive) {
        modalRefsActive.progWrap?.classList.add("is-error");
        if (modalRefsActive.msgEl) modalRefsActive.msgEl.textContent = `纠偏失败：${errMsg}`;
        modalRefsActive.restoreControls();
      }
      toast.error(`LLM 字幕纠偏失败：${errMsg}`, 6500);
    }
  }

  function openLlmCorrectionModal() {
    if (!state.currentBatch || !state.detail || svc.cmd.isInteractionLocked()) return;
    if (svc.isRegroupPending()) {
      toast.warn(svc.REGROUP_PENDING_HINT);
      return;
    }
    if (llmCorrectBusy) {
      toast.info("当前已有 LLM 字幕纠偏任务正在后台运行，请稍候");
      return;
    }

    const segs = state.detail.segments || [];
    const totalSegs = segs.length;
    const isNotEmpty = (s) => !svc.stt.isSegTranscriptEmpty(s);
    const withTextAll = segs.filter(isNotEmpty).length;
    const subCtxCount = segs.filter(hasSubtitleContext).length;
    const activeSpk = svc.activeSpeakerName();
    const hasActiveSpk = Boolean(activeSpk);
    const withTextSpk = hasActiveSpk ? segs.filter((s) => s.speaker_label === activeSpk && isNotEmpty(s)).length : 0;
    const withTextUnreviewed = segs.filter((s) => !svc.rev(s)?.label && isNotEmpty(s)).length;
    const curSeg = svc.seg();
    const curSegHasText = Boolean(curSeg && isNotEmpty(curSeg));

    const s = store.settings || {};
    const llmConfigured = Boolean(
      String(s.llm_base_url || "").trim() && String(s.llm_model || "").trim() && s.llm_api_key_set
    );

    const modalBatch = state.currentBatch;
    const modalDetailGen = state.detailReqSeq;
    let selectedScope = "all";
    let subtitlePath = "";
    let modalRefs = null;
    let modalHandle = null;
    const untrackModal = svc.cmd.trackModal(() => {
      if (llmCorrectBusy) return;
      if (modalHandle?.close) modalHandle.close();
      else if (!modal.isLocked?.()) modal.close?.();
    });

    modalHandle = modal.open({
      title: "LLM 字幕纯文本纠偏",
      size: "md",
      closeOnBackdrop: true,
      bodyHtml: `
        <div class="llm-correct-modal">
          ${
            llmConfigured
              ? `<div class="llm-endpoint-line">
                  <span class="pill pill-success">接口已就绪</span>
                  <span class="mono truncate" title="${escapeHtml(s.llm_base_url || "")}">${escapeHtml(s.llm_model || "")} · ${escapeHtml(s.llm_base_url || "")}</span>
                </div>`
              : `<div class="llm-warn-banner" role="alert">
                  <div class="llm-warn-banner-text">
                    <strong>尚未完成 LLM 接口配置</strong>
                    <span>请先在「偏好设置」中填写 Base URL、Model 与 API Key。</span>
                  </div>
                  <button class="btn btn-xs btn-accent-soft" id="llm-goto-settings-btn" type="button">前往偏好设置</button>
                </div>`
          }

          <div class="llm-ctx-banner">
            <div class="llm-ctx-head">
              <span>当前批次字幕上下文覆盖</span>
              <span class="pill mono ${subCtxCount > 0 ? "pill-success" : "pill-amber"}">${subCtxCount} / ${totalSegs} 句</span>
            </div>
            <div class="llm-ctx-desc">
              ${
                subCtxCount > 0
                  ? `批次共有台词 ${withTextAll} 句，已对齐 ${subCtxCount} 句字幕上下文；仅发送纯文本，不上传音频。`
                  : `批次共有台词 ${withTextAll} 句，当前无内置字幕上下文；可在下方挂载外挂字幕对照，或由 LLM 仅基于台词文本纠错。`
              }
            </div>
          </div>

          <div class="llm-modal-section">
            <div class="llm-modal-section-title">纠偏范围</div>
            <div class="llm-scope-list" id="llm-scope-list" role="radiogroup" aria-label="纠偏范围">
              <label class="llm-scope-option is-selected" data-scope-opt="all">
                <span class="llm-scope-main">
                  <input type="radio" name="llm-scope" value="all" checked />
                  <span>当前批次全部有台词句</span>
                </span>
                <span class="mono muted">${withTextAll} 句</span>
              </label>
              <label class="llm-scope-option ${hasActiveSpk ? "" : "is-disabled"}" data-scope-opt="speaker">
                <span class="llm-scope-main">
                  <input type="radio" name="llm-scope" value="speaker" ${hasActiveSpk ? "" : "disabled"} />
                  <span class="truncate">仅当前筛选角色${hasActiveSpk ? `：${escapeHtml(activeSpk)}` : ""}</span>
                </span>
                <span class="mono muted">${hasActiveSpk ? `${withTextSpk} 句` : "请先筛选角色"}</span>
              </label>
              <label class="llm-scope-option" data-scope-opt="unreviewed">
                <span class="llm-scope-main">
                  <input type="radio" name="llm-scope" value="unreviewed" />
                  <span>仅未审句</span>
                </span>
                <span class="mono muted">${withTextUnreviewed} 句</span>
              </label>
              <label class="llm-scope-option ${curSeg ? "" : "is-disabled"}" data-scope-opt="current">
                <span class="llm-scope-main">
                  <input type="radio" name="llm-scope" value="current" ${curSeg ? "" : "disabled"} />
                  <span>仅当前句${curSeg ? ` (#${svc.padOrd(curSeg.ordinal)})` : ""}</span>
                </span>
                <span class="mono muted">${curSeg ? (curSegHasText ? "1 句" : "无台词") : "未选中"}</span>
              </label>
            </div>
          </div>

          <div class="llm-modal-section">
            <div class="llm-modal-section-title">外挂字幕文件（可选，.ass / .srt / .vtt）</div>
            <div class="llm-sub-picker-row">
              <input class="input input-sm mono" id="llm-sub-path" type="text" readonly placeholder="留空则默认复用批次已对齐字幕；可临时挂载外挂字幕…" />
              <button class="btn btn-xs" id="llm-sub-browse" type="button">浏览…</button>
              <button class="btn btn-xs btn-ghost" id="llm-sub-clear" type="button" disabled>清除</button>
            </div>
          </div>

          <div class="install-modal-progress is-hidden" id="llm-prog-wrap">
            <div class="install-modal-prog-head">
              <span class="truncate" id="llm-prog-msg">正在准备 LLM 字幕纠偏…</span>
              <span class="mono" id="llm-prog-pct" style="color:var(--accent);">0%</span>
            </div>
            <div class="progress-track"><div class="progress-fill" id="llm-prog-fill"></div></div>
          </div>
        </div>
      `,
      footerButtons: [
        { id: "llm-cancel-btn", label: "取消", className: "btn-ghost" },
        {
          id: "llm-start-btn",
          label: "开始纠偏",
          className: "btn-primary",
          disabled: !llmConfigured,
          onClick: async ({ body, footer, close, button }) => {
            if (!llmConfigured || llmCorrectBusy || svc.cmd.isInteractionLocked() || !state.currentBatch) return;
            if (svc.cmd.isModalStale(modalBatch, modalDetailGen, close)) return;
            if (svc.isRegroupPending()) {
              toast.warn(svc.REGROUP_PENDING_HINT);
              return;
            }
            const progWrap = body.querySelector("#llm-prog-wrap");
            const msgEl = body.querySelector("#llm-prog-msg");
            const pctEl = body.querySelector("#llm-prog-pct");
            const fillEl = body.querySelector("#llm-prog-fill");
            const cancelBtn = footer?.querySelector("#llm-cancel-btn");
            const subBrowseBtn = body.querySelector("#llm-sub-browse");
            const subClearBtn = body.querySelector("#llm-sub-clear");

            const setModalDisabled = (disabled) => {
              button.disabled = disabled || !llmConfigured;
              if (cancelBtn) cancelBtn.disabled = disabled;
              if (subBrowseBtn) subBrowseBtn.disabled = disabled;
              if (subClearBtn) subClearBtn.disabled = disabled || !subtitlePath;
              body.querySelectorAll('input[name="llm-scope"]').forEach((r) => {
                if (disabled) r.disabled = true;
                else r.disabled = (r.value === "speaker" && !hasActiveSpk) || (r.value === "current" && !curSeg);
              });
            };

            const restoreControls = () => {
              setModalDisabled(false);
              button.textContent = "开始纠偏";
            };

            const reqToken = ++llmCorrectSeq;
            const llmSnap = Object.freeze({
              batchId: state.currentBatch,
              scope: selectedScope,
              speaker: selectedScope === "speaker" && activeSpk ? activeSpk : "",
              ordinal: selectedScope === "current" && curSeg ? Number(curSeg.ordinal) : null,
              subtitlePath: subtitlePath || "",
              segIndex: state.currentSegIndex,
            });
            const payload = { scope: llmSnap.scope };
            if (llmSnap.speaker) payload.speaker = llmSnap.speaker;
            else if (llmSnap.ordinal != null && Number.isFinite(llmSnap.ordinal)) payload.ordinal = llmSnap.ordinal;
            if (llmSnap.subtitlePath) payload.subtitle_path = llmSnap.subtitlePath;

            llmCorrectBusy = true;
            const releaseActionLock = svc.cmd.acquireActionLock();
            syncLlmCorrectButton();
            setModalDisabled(true);
            button.textContent = "纠偏中…";
            progWrap?.classList.remove("is-hidden", "is-error", "is-complete");
            if (msgEl) msgEl.textContent = "正在提交 LLM 字幕纠偏任务…";
            if (pctEl) pctEl.textContent = "0%";
            if (fillEl) fillEl.style.width = "0%";

            modalRefs = {
              progWrap,
              msgEl,
              pctEl,
              fillEl,
              startBtn: button,
              cancelBtn,
              restoreControls,
              closeModal: close,
              closed: false,
            };
            const jobRef = {
              token: reqToken,
              batch: llmSnap.batchId,
              batchName: llmSnap.batchId,
              batchPath: String(state.detail?.path || ""),
              jobId: "",
              submitted: false,
              earlyEvents: [],
              reconnectedBeforeSubmit: false,
              baselineReviews: {},
              baselineTextByOrd: {},
              startDraftSeq: svc.sync.draftSeq,
              segIndex: llmSnap.segIndex,
              modalRefs,
            };
            activeLlmCorrectJob = jobRef;

            const cleanupOwnedJob = () => {
              if (activeLlmCorrectJob?.token === reqToken) {
                clearActiveJob();
                return true;
              }
              return false;
            };

            try {
              const saved = await svc.sync.flushPendingSave();
              if (!saved) {
                const owned = cleanupOwnedJob();
                if (owned && modalRefs && !modalRefs.closed) {
                  progWrap?.classList.add("is-error");
                  if (msgEl) msgEl.textContent = "标注保存失败，已取消启动纠偏";
                  restoreControls();
                }
                toast.error("当前标注尚未保存成功，无法启动 LLM 字幕纠偏");
                return;
              }

              if (activeLlmCorrectJob?.token !== reqToken || state.currentBatch !== llmSnap.batchId) {
                cleanupOwnedJob();
                return;
              }

              const baselineReviews = JSON.parse(JSON.stringify(state.reviews || {}));
              const baselineTextByOrd = {};
              for (const sItem of state.detail?.segments || []) {
                if (!sItem || sItem.ordinal == null) continue;
                const k = String(sItem.ordinal);
                const revItem = baselineReviews[k];
                const isPartial = revItem?.label === "partial";
                baselineTextByOrd[k] = {
                  isPartial,
                  text: isPartial
                    ? String(revItem?.partial_text ?? "")
                    : revItem && revItem.revised_text !== undefined && revItem.revised_text !== null
                    ? String(revItem.revised_text)
                    : String(sItem.text ?? sItem.raw_text ?? ""),
                };
              }
              jobRef.baselineReviews = baselineReviews;
              jobRef.baselineTextByOrd = baselineTextByOrd;
              jobRef.startDraftSeq = svc.sync.draftSeq;
              jobRef.batchPath = String(state.detail?.path || jobRef.batchPath || "");

              const startRes = await api.post(`/api/batches/${encodeURIComponent(llmSnap.batchId)}/llm-correct`, payload);
              if (activeLlmCorrectJob?.token !== reqToken) return;

              if (startRes && typeof startRes === "object") {
                const respJobId = startRes.job_id ?? startRes.id;
                if (respJobId !== undefined && respJobId !== null && String(respJobId).trim() !== "") {
                  jobRef.jobId = String(respJobId).trim();
                }
                if (startRes.batch && String(startRes.batch).trim()) {
                  jobRef.batch = String(startRes.batch).trim();
                  jobRef.batchName = jobRef.batch;
                }
                if (startRes.batch_path && String(startRes.batch_path).trim()) {
                  jobRef.batchPath = String(startRes.batch_path).trim();
                }
                const syncStatus = String(startRes.status || "").trim();
                if (syncStatus === "complete" || syncStatus === "error") {
                  jobRef.submitted = true;
                  jobRef.earlyEvents = [];
                  handleLlmCorrectionProgress({
                    ...startRes,
                    status: syncStatus,
                    batch: startRes.batch ?? jobRef.batch,
                    batch_path: startRes.batch_path ?? jobRef.batchPath,
                    job_id: startRes.job_id ?? jobRef.jobId,
                    result:
                      syncStatus === "complete"
                        ? startRes.result && typeof startRes.result === "object"
                          ? startRes.result
                          : startRes
                        : startRes.result,
                  });
                  return;
                }
                if (startRes.started === false) {
                  const owned = cleanupOwnedJob();
                  if (owned && modalRefs && !modalRefs.closed) {
                    progWrap?.classList.add("is-error");
                    if (msgEl) msgEl.textContent = startRes.error || startRes.message || "未能启动 LLM 字幕纠偏";
                    restoreControls();
                  }
                  if (startRes.error) toast.error(`LLM 字幕纠偏失败：${startRes.error}`, 5500);
                  else if (startRes.message) toast.info(startRes.message, 4200);
                  return;
                }
              }
              jobRef.submitted = true;
              const bufferedEvents = Array.isArray(jobRef.earlyEvents) ? jobRef.earlyEvents.splice(0) : [];
              for (const earlyEv of bufferedEvents) {
                if (activeLlmCorrectJob !== jobRef) break;
                handleLlmCorrectionProgress(earlyEv);
              }
              if (activeLlmCorrectJob === jobRef && jobRef.reconnectedBeforeSubmit) {
                try {
                  const probe = await api.get("/api/jobs/state");
                  if (activeLlmCorrectJob === jobRef && handleLlmCorrectionReconnect(probe?.activity ?? null)) {
                    if (state.currentBatch && !state.batchSwitching && !state.segmentOpBusy) {
                      await refreshAfterLlmReconnect(state.currentBatch);
                    }
                  }
                } catch {
                  // ignore transient post-reconnect probe failure
                }
              }
            } catch (err) {
              const owned = cleanupOwnedJob();
              if (owned && modalRefs && !modalRefs.closed) {
                progWrap?.classList.add("is-error");
                if (msgEl) msgEl.textContent = `启动失败：${err.message}`;
                restoreControls();
              }
              toast.error(`启动 LLM 字幕纠偏失败：${err.message}`);
            } finally {
              releaseActionLock();
            }
          },
        },
      ],
      onMount: ({ body, close }) => {
        body.querySelector("#llm-goto-settings-btn")?.addEventListener("click", () => {
          close();
          switchView?.("settings", { focusSection: "llm" });
        });

        const scopeList = body.querySelector("#llm-scope-list");
        scopeList?.addEventListener("change", (ev) => {
          const radio = ev.target.closest('input[name="llm-scope"]');
          if (!radio || radio.disabled) return;
          selectedScope = radio.value || "all";
          scopeList.querySelectorAll(".llm-scope-option").forEach((opt) => {
            opt.classList.toggle("is-selected", opt.dataset.scopeOpt === selectedScope);
          });
        });

        const subInput = body.querySelector("#llm-sub-path");
        const subBrowse = body.querySelector("#llm-sub-browse");
        const subClear = body.querySelector("#llm-sub-clear");

        subBrowse?.addEventListener("click", async () => {
          try {
            const picked = await api.post("/api/dialog/pick-files", {
              kind: "subtitle",
              title: "选择外挂字幕文件 (.ass / .srt / .vtt)",
              multiple: false,
            });
            const chosen = Array.isArray(picked) ? picked[0] : typeof picked === "string" ? picked : "";
            if (!chosen) return;
            subtitlePath = String(chosen).trim();
            if (subInput) {
              subInput.value = subtitlePath;
              subInput.title = subtitlePath;
            }
            if (subClear) subClear.disabled = !subtitlePath;
          } catch (err) {
            toast.error(`选择字幕文件失败：${err.message}`);
          }
        });

        subClear?.addEventListener("click", () => {
          subtitlePath = "";
          if (subInput) {
            subInput.value = "";
            subInput.title = "";
          }
          if (subClear) subClear.disabled = true;
        });
      },
      onClose: () => {
        untrackModal();
        if (modalRefs) modalRefs.closed = true;
      },
    });
    if (modalHandle === null) untrackModal();
  }

  return {
    isBusy: () => llmCorrectBusy,
    getActiveJob: () => activeLlmCorrectJob,
    syncLlmCorrectButton,
    hasSubtitleContext,
    handleLlmCorrectionProgress,
    handleLlmCorrectionReconnect,
    openLlmCorrectionModal,
  };
}
