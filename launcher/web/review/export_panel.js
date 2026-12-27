/**
 * Voice Extractor Studio — Review Export Footer Panel & Dataset Export Controller
 * Extracted from launcher/web/review.js (L4505-L4574, L4893-L4899, L7671-L7808).
 *
 * Named exports:
 * - setSelectNumericOption(sel, rawVal, fallback) -> void
 * - buildMsOptions(presets, rawVal, fallback) -> string
 * - createExportPanelController(deps) -> {
 *     syncExportSpeakerState,
 *     syncExportVideoState,
 *     setSelectNumericOption,
 *     buildMsOptions,
 *     syncExportEdgeControls,
 *     renderExportFooter,
 *     hasPendingAutoEditSttForExport,
 *     runExportDataset,
 *     setExportProgress,
 *   }
 *
 * Exact `deps` contract for `createExportPanelController(deps)` (all required):
 * - container {HTMLElement}
 *     Review view root container used to query export panel controls:
 *     #exp-only-spk-wrap, #exp-only-spk, #exp-speaker, #exp-video-clips-wrap,
 *     #exp-video-clips, #exp-fade-ms, #exp-pad-ms, #normal-export-panel,
 *     #seed-export-panel, #exp-mode, #exp-lang, #exp-format, #exp-quality,
 *     #exp-cond-dur, #exp-gpt-list, #exp-progress-strip, #exp-run-btn,
 *     #exp-progress-fill, #exp-progress-msg.
 * - state {Object}
 *     Shared mutable review view state object (must be passed by reference):
 *       - reads:  currentBatch, detail (default_speaker_name, batch_has_video, path, segments),
 *                 speakerFilterMode, selectedSpeakerName, activeSpeaker, seedMode,
 *                 exportBusy, exportSpeakerManual, autoSttTimers (Map), autoSttPending (Map),
 *                 pendingAutoSttJobs (Map), sttStartPending (Map)
 *       - writes: exportSpeakerManual, exportBusy
 * - store {Object}
 *     App store reading `store.settings.export_fade_ms` and `store.settings.export_pad_ms`.
 * - api {Object}
 *     API client providing `post(path: string, payload: Object) => Promise<any>`.
 * - toast {Object}
 *     Toast notification service providing `warn(message: string)` and `error(message: string)`.
 * - regroupPendingHint {string}
 *     Warning message shown when regrouping is pending (`REGROUP_PENDING_HINT` in review.js).
 * - getReview {(seg: Object | null | undefined) => Object | null}
 *     Maps to `_rev` in review.js.
 * - segSttKey {(seg: Object | null | undefined, batchId?: string) => string}
 *     Maps to `_segSttKey` in review.js.
 * - isInteractionLocked {() => boolean}
 *     Maps to `_isInteractionLocked` in review.js.
 * - isRegroupPending {() => boolean}
 *     Maps to `_isRegroupPending` in review.js.
 * - isRemainingSpeakerActive {() => boolean}
 *     Maps to `_isRemainingSpeakerActive` in review.js.
 * - batchSpeakers {() => Array<Object>}
 *     Maps to `_batchSpeakers` in review.js.
 * - activeSpeakerName {() => string}
 *     Maps to `_activeSpeakerName` in review.js.
 * - flushPendingSave {() => Promise<boolean>}
 *     Maps to `flushPendingSave` in review.js.
 * - syncSegmentOpButtons {() => void}
 *     Maps to `_syncSegmentOpButtons` in review.js.
 * - updateSeedStats {() => void}
 *     Maps to `_updateSeedStats` in review.js.
 */

export function setSelectNumericOption(sel, rawVal, fallback) {
  if (!sel) return;
  const parsed = Number(rawVal);
  const num = Number.isFinite(parsed) ? Math.round(parsed) : fallback;
  const strVal = String(num);
  let opt = [...sel.options].find((o) => o.value === strVal);
  if (!opt) {
    const doc = sel.ownerDocument || document;
    opt = doc.createElement("option");
    opt.value = strVal;
    opt.textContent = `${strVal}ms`;
    sel.appendChild(opt);
  }
  sel.value = strVal;
}

export function buildMsOptions(presets, rawVal, fallback) {
  const parsed = Number(rawVal);
  const current = Number.isFinite(parsed) ? Math.round(parsed) : fallback;
  const values = presets.includes(current) ? presets : [...presets, current].sort((a, b) => a - b);
  return values
    .map((v) => `<option value="${v}" ${v === current ? "selected" : ""}>${v}ms</option>`)
    .join("");
}

export function createExportPanelController(deps) {
  const {
    container,
    state,
    store,
    api,
    toast,
    regroupPendingHint,
    getReview,
    segSttKey,
    isInteractionLocked,
    isRegroupPending,
    isRemainingSpeakerActive,
    batchSpeakers,
    activeSpeakerName,
    flushPendingSave,
    syncSegmentOpButtons,
    updateSeedStats,
  } = deps;

  function syncExportSpeakerState({ preserveManual = false, resetForNewBatch = false } = {}) {
    const onlyWrap = container.querySelector("#exp-only-spk-wrap");
    const onlyChk = container.querySelector("#exp-only-spk");
    const spkInput = container.querySelector("#exp-speaker");
    const defaultSpkName = String(state.detail?.default_speaker_name || "").trim();
    const concreteName = state.speakerFilterMode === "speaker" ? state.selectedSpeakerName : "";
    if (concreteName) {
      onlyWrap?.classList.remove("is-hidden");
      if (!preserveManual) {
        if (onlyChk) onlyChk.checked = true;
        if (spkInput) {
          spkInput.value = concreteName !== "_minor_speakers" ? concreteName : defaultSpkName;
        }
        state.exportSpeakerManual = false;
      }
    } else {
      onlyWrap?.classList.add("is-hidden");
      if (resetForNewBatch) {
        if (onlyChk) onlyChk.checked = false;
        if (spkInput) spkInput.value = defaultSpkName;
      } else if (!preserveManual && !state.exportSpeakerManual) {
        if (onlyChk) onlyChk.checked = false;
        if (spkInput) spkInput.value = defaultSpkName;
      }
    }
  }

  function syncExportVideoState({ resetChecked = false } = {}) {
    const wrap = container.querySelector("#exp-video-clips-wrap");
    const chk = container.querySelector("#exp-video-clips");
    if (!wrap || !chk) return;
    const batchHasVideo = Boolean(state.detail?.batch_has_video);
    chk.disabled = !batchHasVideo;
    if (!batchHasVideo || resetChecked) {
      chk.checked = false;
    }
    wrap.classList.toggle("is-disabled", !batchHasVideo);
    wrap.title = batchHasVideo
      ? "为导出的数据集同步裁切对应 .mp4 视频片段（纯音频句自动跳过）"
      : "当前批次均为纯音频输入，无视频源可导出";
  }

  function syncExportEdgeControls() {
    setSelectNumericOption(container.querySelector("#exp-fade-ms"), store.settings.export_fade_ms, 30);
    setSelectNumericOption(container.querySelector("#exp-pad-ms"), store.settings.export_pad_ms, 50);
  }

  function renderExportFooter() {
    const normalPanel = container.querySelector("#normal-export-panel");
    const seedPanel = container.querySelector("#seed-export-panel");
    if (normalPanel) normalPanel.classList.toggle("is-hidden", state.seedMode);
    if (seedPanel) seedPanel.classList.toggle("is-hidden", !state.seedMode);
    if (state.seedMode) updateSeedStats();
  }

  function hasPendingAutoEditSttForExport(speakerFilter = "", batchName = state.currentBatch) {
    const segs = Array.isArray(state.detail?.segments) ? state.detail.segments : [];
    const targetSpeaker = String(speakerFilter || "").trim();
    for (const seg of segs) {
      if (!seg) continue;
      if (targetSpeaker && String(seg.speaker_label || "").trim() !== targetSpeaker) continue;
      const rev = getReview(seg);
      if (rev?.label !== "correct" && rev?.label !== "partial") continue;
      if (seg.stt_pending) return true;
      const segKey = segSttKey(seg, batchName);
      if (
        segKey &&
        (state.autoSttTimers.has(segKey) ||
          state.autoSttPending.has(segKey) ||
          state.pendingAutoSttJobs.has(segKey) ||
          state.sttStartPending.has(segKey))
      ) {
        return true;
      }
    }
    return false;
  }

  function setExportProgress(visible, progress, msg) {
    const strip = container.querySelector("#exp-progress-strip");
    if (strip) strip.classList.toggle("is-hidden", !visible);
    const runBtn = container.querySelector("#exp-run-btn");
    if (runBtn) runBtn.disabled = visible || isInteractionLocked() || isRegroupPending();
    if (visible) {
      const fillEl = container.querySelector("#exp-progress-fill");
      if (fillEl) {
        fillEl.style.width = `${Math.max(4, Math.min(100, Math.round((progress || 0) * 100)))}%`;
      }
      const msgEl = container.querySelector("#exp-progress-msg");
      if (msgEl) msgEl.textContent = msg || "处理中…";
    }
  }

  async function runExportDataset() {
    if (!state.currentBatch || state.exportBusy || isInteractionLocked()) return;
    if (isRegroupPending()) {
      toast.warn(regroupPendingHint);
      return;
    }
    if (isRemainingSpeakerActive()) {
      toast.warn("当前处于「剩余未归属」视图，请先将片段改归至具名角色，再切换至对应角色导出");
      return;
    }
    if (batchSpeakers().length >= 2 && !state.activeSpeaker) {
      toast.warn(
        "当前批次包含多个说话人，请先在上方人物栏选择单个说话人再导出；如需跨批次合并请使用「合并多批次数据集」"
      );
      return;
    }

    // Acquire lock & capture immutable context snapshot BEFORE the first await
    const activeSpeaker = activeSpeakerName();
    const onlyActiveSpk = Boolean(activeSpeaker && container.querySelector("#exp-only-spk")?.checked);
    const expVideoChk = container.querySelector("#exp-video-clips");
    const exportSnap = Object.freeze({
      batchId: state.currentBatch,
      batchPath: state.detail?.path || "",
      activeSpeaker,
      exportOnlyCurrentSpeaker: onlyActiveSpk,
      speakerFilter: onlyActiveSpk ? activeSpeaker : "",
      outputMode: container.querySelector("#exp-mode").value,
      speakerName:
        container.querySelector("#exp-speaker").value.trim() ||
        String(state.detail?.default_speaker_name || "").trim() ||
        "target",
      language: container.querySelector("#exp-lang").value || "auto",
      exportFormat: container.querySelector("#exp-format").value,
      quality: container.querySelector("#exp-quality").value,
      conditionDuration: Boolean(container.querySelector("#exp-cond-dur").checked),
      gptList: Boolean(container.querySelector("#exp-gpt-list").checked),
      exportVideoClips: Boolean(expVideoChk && !expVideoChk.disabled && expVideoChk.checked),
      fadeMs: Number(container.querySelector("#exp-fade-ms").value),
      padMs: Number(container.querySelector("#exp-pad-ms").value),
    });

    state.exportBusy = true;
    syncSegmentOpButtons();
    let started = false;
    try {
      const saved = await flushPendingSave();
      if (!saved) return;

      if (
        exportSnap.exportFormat !== "rvc" &&
        hasPendingAutoEditSttForExport(exportSnap.speakerFilter, exportSnap.batchId)
      ) {
        toast.warn("仍有已调边界/混入的片段正在自动识别新台词，请稍候识别完成后再导出");
        return;
      }

      let destination = null;
      try {
        if (exportSnap.outputMode === "folder") {
          destination = await api.post("/api/dialog/pick-folder", {
            title: "选择数据集导出目标文件夹",
            initial_dir: exportSnap.batchPath,
          });
        } else {
          const suffix = exportSnap.speakerFilter ? `_${exportSnap.speakerFilter}` : "";
          destination = await api.post("/api/dialog/save-file", {
            kind: "zip",
            title: "导出复核数据集 ZIP",
            default_ext: ".zip",
            initial_file: `${exportSnap.batchId}${suffix}_reviewed.zip`,
          });
        }
      } catch (err) {
        toast.error(err.message);
        return;
      }
      if (!destination) return;

      setExportProgress(true, 0.05, "正在导出数据集…");
      await api.post(`/api/batches/${encodeURIComponent(exportSnap.batchId)}/export`, {
        destination,
        speaker: exportSnap.speakerName,
        language: exportSnap.language,
        quality: exportSnap.quality,
        export_format: exportSnap.exportFormat,
        output_mode: exportSnap.outputMode,
        condition_duration: exportSnap.conditionDuration,
        gpt_list: exportSnap.gptList,
        export_video_clips: exportSnap.exportVideoClips,
        fade_ms: exportSnap.fadeMs,
        pad_ms: exportSnap.padMs,
        ...(exportSnap.speakerFilter ? { speaker_label_filter: exportSnap.speakerFilter } : {}),
      });
      started = true;
    } catch (err) {
      toast.error(`启动导出失败：${err.message}`);
    } finally {
      if (!started) {
        state.exportBusy = false;
        setExportProgress(false, 0, "");
        syncSegmentOpButtons();
      }
    }
  }

  return {
    syncExportSpeakerState,
    syncExportVideoState,
    setSelectNumericOption,
    buildMsOptions,
    syncExportEdgeControls,
    renderExportFooter,
    hasPendingAutoEditSttForExport,
    runExportDataset,
    setExportProgress,
  };
}
