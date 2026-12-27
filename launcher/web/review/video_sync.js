/**
 * Voice Extractor Studio — Review Deck Inline Video Sync Controller
 * Extracted from launcher/web/review.js (L1289-L1451).
 *
 * Required & optional dependencies (`deps`):
 * - deps.container {HTMLElement}
 *     Review view root container used to query #deck-video-player,
 *     #deck-video-toggle-wrap, #deck-video-toggle, and #deck-video-panel.
 * - deps.state {Object}
 *     Shared review view state object:
 *       - reads:  state.videoPreviewEnabled, state.speed
 *       - writes: state.loadedVideoSrc, state.videoTimeOffset
 *       - reads (fallback only when deps.getReview is omitted): state.reviews
 * - deps.deck {Object}
 *     WaveformDeck instance providing `deck.isPlaying()` and `deck.currentTime`.
 * - deps.getReview {(seg: Object | null) => Object | null} [optional]
 *     Review record resolver (maps to `_rev` in review.js). Reads
 *     `boundary_adjust.left_delta` / `right_delta` when computing video slices.
 *     Defaults to `(seg) => (seg ? state.reviews?.[String(seg.ordinal)] || null : null)`.
 * - deps.mediaUrl {(filePath: string) => string}
 *     URL builder for direct clip playback or fallback when videoSliceUrl is unavailable.
 * - deps.videoSliceUrl {(filePath: string, start: number, end: number) => string} [optional]
 *     URL builder for time-sliced video playback; falls back to deps.mediaUrl if not a function.
 */

const VIDEO_SLICE_MAX_SEC = 120.0;
const VIDEO_SLICE_MIN_SEC = 0.15;
const VIDEO_DRIFT_TOLERANCE_SEC = 0.18;
const VIDEO_RANGE_EPSILON_SEC = 0.02;

function _safeSeek(videoEl, targetSec) {
  try {
    videoEl.currentTime = targetSec;
  } catch {
    // ignore transient seek errors
  }
}

function _seekIfDrifted(videoEl, targetSec) {
  if (!videoEl.seeking && Math.abs((videoEl.currentTime || 0) - targetSec) > VIDEO_DRIFT_TOLERANCE_SEC) {
    _safeSeek(videoEl, targetSec);
  }
}

export function createVideoSyncController(deps = {}) {
  const {
    container,
    state,
    deck,
    getReview,
    mediaUrl,
    videoSliceUrl,
  } = deps;

  const resolveReview =
    typeof getReview === "function"
      ? getReview
      : (seg) => (seg ? state.reviews?.[String(seg.ordinal)] || null : null);

  function getVideoEl() {
    return container.querySelector("#deck-video-player");
  }

  function clearVideoPlayer(videoEl = getVideoEl()) {
    const hadLoaded = Boolean(state.loadedVideoSrc);
    state.loadedVideoSrc = "";
    state.videoTimeOffset = 0;
    if (!videoEl) return;
    videoEl.pause();
    if (hadLoaded || videoEl.hasAttribute("src")) {
      videoEl.removeAttribute("src");
      videoEl.load();
    }
  }

  function videoTargetTime(curSec) {
    return Number(curSec || 0) - (Number(state.videoTimeOffset) || 0);
  }

  function syncVideoSource(seg) {
    const wrapEl = container.querySelector("#deck-video-toggle-wrap");
    const chkEl = container.querySelector("#deck-video-toggle");
    const panelEl = container.querySelector("#deck-video-panel");
    const videoEl = getVideoEl();
    const hasVideo = Boolean(seg && seg.has_video_source === true && String(seg.video_path || "").trim());
    const showVideo = Boolean(hasVideo && state.videoPreviewEnabled);

    if (chkEl) {
      chkEl.disabled = !hasVideo;
      chkEl.checked = showVideo;
    }
    if (wrapEl) {
      wrapEl.classList.toggle("is-disabled", !hasVideo);
      wrapEl.classList.toggle("is-active", showVideo);
      wrapEl.title = hasVideo ? "切换视频预览" : "无视频源";
    }
    if (panelEl) {
      panelEl.classList.toggle("is-hidden", !showVideo);
    }

    if (!showVideo) {
      clearVideoPlayer(videoEl);
      return;
    }
    if (!videoEl) return;

    const adj = resolveReview(seg)?.boundary_adjust;
    const leftDelta = adj && typeof adj === "object" ? Number(adj.left_delta || 0) : 0;
    const rightDelta = adj && typeof adj === "object" ? Number(adj.right_delta || 0) : 0;

    let nextSrc = "";
    let nextOffset = 0;
    if (seg.video_is_clip) {
      nextSrc = mediaUrl(seg.video_path);
      nextOffset = 0;
    } else {
      const baseStart = Number(seg.video_start || 0);
      const baseEnd = Number(seg.video_end || 0);
      const vStart = Math.max(0, baseStart + leftDelta);
      const vEnd = Math.min(
        vStart + VIDEO_SLICE_MAX_SEC,
        Math.max(vStart + VIDEO_SLICE_MIN_SEC, baseEnd + rightDelta)
      );
      nextSrc =
        typeof videoSliceUrl === "function"
          ? videoSliceUrl(seg.video_path, vStart, vEnd)
          : mediaUrl(seg.video_path);
      nextOffset = vStart - baseStart;
    }

    state.videoTimeOffset = nextOffset;
    if (nextSrc !== state.loadedVideoSrc) {
      state.loadedVideoSrc = nextSrc;
      videoEl.pause();
      videoEl.muted = true;
      videoEl.src = nextSrc;
      videoEl.playbackRate = state.speed;
      videoEl.load();
    } else {
      syncVideoPlayState(deck.isPlaying());
    }
  }

  function syncVideoPlayState(playing) {
    const videoEl = getVideoEl();
    if (!videoEl || !state.loadedVideoSrc) return;
    if (!state.videoPreviewEnabled) {
      videoEl.pause();
      return;
    }
    videoEl.muted = true;
    videoEl.playbackRate = state.speed;
    const rawCur = videoTargetTime(deck.currentTime);
    const hasDur = Number.isFinite(videoEl.duration) && videoEl.duration > 0;
    const target = Math.max(0, hasDur ? Math.min(videoEl.duration, rawCur) : rawCur);
    if (videoEl.readyState >= 1) {
      _seekIfDrifted(videoEl, target);
    }
    if (playing) {
      if (rawCur >= -VIDEO_RANGE_EPSILON_SEC && (!hasDur || rawCur <= videoEl.duration + VIDEO_RANGE_EPSILON_SEC)) {
        if (videoEl.readyState >= 1 && videoEl.paused) {
          videoEl.play().catch(() => {});
        }
      } else {
        videoEl.pause();
      }
    } else {
      videoEl.pause();
    }
  }

  function syncVideoSeek(targetSec) {
    const videoEl = getVideoEl();
    if (!videoEl || !state.loadedVideoSrc || !state.videoPreviewEnabled || videoEl.readyState < 1) return;
    const rawCur = videoTargetTime(targetSec);
    const hasDur = Number.isFinite(videoEl.duration) && videoEl.duration > 0;
    const clamped = Math.max(0, hasDur ? Math.min(videoEl.duration, rawCur) : rawCur);
    _safeSeek(videoEl, clamped);
  }

  function syncVideoTime(curSec) {
    const videoEl = getVideoEl();
    if (!videoEl || !state.loadedVideoSrc || !state.videoPreviewEnabled || videoEl.readyState < 1) return;
    const rawCur = videoTargetTime(curSec);
    const hasDur = Number.isFinite(videoEl.duration) && videoEl.duration > 0;
    const target = Math.max(0, hasDur ? Math.min(videoEl.duration, rawCur) : rawCur);
    if (deck.isPlaying()) {
      if (rawCur < -VIDEO_RANGE_EPSILON_SEC || (hasDur && rawCur > videoEl.duration + VIDEO_RANGE_EPSILON_SEC)) {
        if (!videoEl.paused) videoEl.pause();
        _seekIfDrifted(videoEl, target);
        return;
      }
      if (videoEl.playbackRate !== state.speed) videoEl.playbackRate = state.speed;
      _seekIfDrifted(videoEl, target);
      if (videoEl.paused) {
        videoEl.play().catch(() => {});
      }
    } else {
      _seekIfDrifted(videoEl, target);
    }
  }

  return {
    getVideoEl,
    clearVideoPlayer,
    videoTargetTime,
    syncVideoSource,
    syncVideoPlayState,
    syncVideoSeek,
    syncVideoTime,
  };
}
