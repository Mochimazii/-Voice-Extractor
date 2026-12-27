/**
 * Voice Extractor Studio — Unified Concurrency, Interaction Lock & Serial Command Queue
 */

export function createSerialQueue() {
  let chain = Promise.resolve(true);
  let pending = 0;

  function enqueue(taskFn) {
    pending += 1;
    const next = chain.catch(() => false).then(async () => {
      try {
        return await taskFn();
      } finally {
        pending = Math.max(0, pending - 1);
      }
    });
    chain = next;
    return next;
  }

  return {
    enqueue,
    get pending() {
      return pending;
    },
    get chain() {
      return chain;
    },
  };
}

export function createCommandQueue(svc) {
  const { state, deck, ctx } = svc;
  const { toast } = ctx;

  let pendingActionLock = 0;
  let activeModalCloseFn = null;

  function isInteractionLocked() {
    return Boolean(
      state.segmentOpBusy ||
        state.batchSwitching ||
        state.exportBusy ||
        state.seedExportBusy ||
        pendingActionLock > 0
    );
  }

  function acquireActionLock() {
    let released = false;
    pendingActionLock += 1;
    svc.syncSegmentOpButtons();
    return () => {
      if (released) return;
      released = true;
      pendingActionLock = Math.max(0, pendingActionLock - 1);
      svc.syncSegmentOpButtons();
    };
  }

  function beginClosing() {
    deck.cancelDrag?.();
    return acquireActionLock();
  }

  async function runSegmentOp(taskFn, { pause = false } = {}) {
    deck.cancelDrag?.();
    if (pause) deck.pause();
    state.segmentOpBusy = true;
    svc.syncSegmentOpButtons();
    try {
      return await taskFn();
    } finally {
      state.segmentOpBusy = false;
      svc.syncSegmentOpButtons();
    }
  }

  function trackModal(closeFn) {
    activeModalCloseFn = closeFn;
    return () => {
      if (activeModalCloseFn === closeFn) activeModalCloseFn = null;
    };
  }

  function closeActiveModal() {
    const closeFn = activeModalCloseFn;
    activeModalCloseFn = null;
    if (typeof closeFn === "function") closeFn();
  }

  function isModalStale(modalBatch, modalDetailGen, closeFn = null) {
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

  return {
    isInteractionLocked,
    acquireActionLock,
    beginClosing,
    runSegmentOp,
    trackModal,
    closeActiveModal,
    isModalStale,
  };
}
