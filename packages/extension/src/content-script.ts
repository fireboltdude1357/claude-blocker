export {};

const MODAL_ID = "claude-blocker-modal";
const TOAST_ID = "claude-blocker-toast";
const DEFAULT_DOMAINS = ["x.com", "youtube.com"];

// State shape from service worker
interface PublicState {
  serverConnected: boolean;
  sessions: number;
  working: number;
  waitingForInput: number;
  blocked: boolean;
  bypassActive: boolean;
  mealBreakActive: boolean;
}

// Track current state so we can re-render if modal gets removed
let lastKnownState: PublicState | null = null;
let shouldBeBlocked = false;
let blockedDomains: string[] = [];
let toastDismissed = false;
let previousWorking: number | null = null;
let dingVolume = 0.3; // Default volume (0-1)
let previousWaitingForInput: number | null = null;

// Play a ding sound using Web Audio API
function playDing(): void {
  if (dingVolume === 0) return;

  try {
    const audioContext = new (window.AudioContext || (window as any).webkitAudioContext)();

    // Create oscillator for the main tone
    const oscillator = audioContext.createOscillator();
    const gainNode = audioContext.createGain();

    oscillator.connect(gainNode);
    gainNode.connect(audioContext.destination);

    // Pleasant ding frequency (E5 note)
    oscillator.frequency.setValueAtTime(659.25, audioContext.currentTime);
    oscillator.type = "sine";

    // Quick fade in and out for a clean ding
    gainNode.gain.setValueAtTime(0, audioContext.currentTime);
    gainNode.gain.linearRampToValueAtTime(dingVolume, audioContext.currentTime + 0.01);
    gainNode.gain.exponentialRampToValueAtTime(0.01, audioContext.currentTime + 0.5);

    oscillator.start(audioContext.currentTime);
    oscillator.stop(audioContext.currentTime + 0.5);

    // Clean up
    oscillator.onended = () => {
      audioContext.close();
    };
  } catch {
    // Audio not supported or blocked, fail silently
  }
}

// Play a two-note "question" sound (rising notes to indicate attention needed)
function playQuestionDing(): void {
  if (dingVolume === 0) return;

  try {
    const audioContext = new (window.AudioContext || (window as any).webkitAudioContext)();

    // First note (C5)
    const osc1 = audioContext.createOscillator();
    const gain1 = audioContext.createGain();
    osc1.connect(gain1);
    gain1.connect(audioContext.destination);
    osc1.frequency.setValueAtTime(523.25, audioContext.currentTime);
    osc1.type = "sine";
    gain1.gain.setValueAtTime(0, audioContext.currentTime);
    gain1.gain.linearRampToValueAtTime(dingVolume, audioContext.currentTime + 0.01);
    gain1.gain.exponentialRampToValueAtTime(0.01, audioContext.currentTime + 0.15);
    osc1.start(audioContext.currentTime);
    osc1.stop(audioContext.currentTime + 0.15);

    // Second note (E5) - slightly delayed
    const osc2 = audioContext.createOscillator();
    const gain2 = audioContext.createGain();
    osc2.connect(gain2);
    gain2.connect(audioContext.destination);
    osc2.frequency.setValueAtTime(659.25, audioContext.currentTime + 0.12);
    osc2.type = "sine";
    gain2.gain.setValueAtTime(0, audioContext.currentTime + 0.12);
    gain2.gain.linearRampToValueAtTime(dingVolume, audioContext.currentTime + 0.13);
    gain2.gain.exponentialRampToValueAtTime(0.01, audioContext.currentTime + 0.4);
    osc2.start(audioContext.currentTime + 0.12);
    osc2.stop(audioContext.currentTime + 0.4);

    // Clean up after both notes finish
    osc2.onended = () => {
      audioContext.close();
    };
  } catch {
    // Audio not supported or blocked, fail silently
  }
}

// Load volume setting from storage
function loadVolume(): Promise<number> {
  return new Promise((resolve) => {
    chrome.storage.sync.get(["dingVolume"], (result) => {
      const volume = typeof result.dingVolume === "number" ? result.dingVolume : 0.3;
      resolve(volume);
    });
  });
}

// Save volume setting to storage
function saveVolume(volume: number): void {
  dingVolume = volume;
  chrome.storage.sync.set({ dingVolume: volume });
}

// Load domains from storage
function loadDomains(): Promise<string[]> {
  return new Promise((resolve) => {
    chrome.storage.sync.get(["blockedDomains"], (result) => {
      if (result.blockedDomains && Array.isArray(result.blockedDomains)) {
        resolve(result.blockedDomains);
      } else {
        resolve(DEFAULT_DOMAINS);
      }
    });
  });
}

function isBlockedDomain(): boolean {
  const hostname = window.location.hostname.replace(/^www\./, "");
  return blockedDomains.some((d) => hostname === d || hostname.endsWith(`.${d}`));
}

function getModal(): HTMLElement | null {
  return document.getElementById(MODAL_ID);
}

function getShadow(): ShadowRoot | null {
  return getModal()?.shadowRoot ?? null;
}

function createModal(): void {
  if (getModal()) return;

  const container = document.createElement("div");
  container.id = MODAL_ID;
  const shadow = container.attachShadow({ mode: "open" });

  // Use inline styles with bulletproof Arial font (won't change when page loads custom fonts)
  shadow.innerHTML = `
    <div style="all:initial;position:fixed;top:0;left:0;right:0;bottom:0;width:100vw;height:100vh;background:rgba(0,0,0,0.85);backdrop-filter:blur(8px);display:flex;align-items:center;justify-content:center;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;z-index:2147483647;-webkit-font-smoothing:antialiased;">
      <div style="all:initial;background:#1a1a1a;border:1px solid #333;border-radius:16px;padding:40px;max-width:480px;text-align:center;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;-webkit-font-smoothing:antialiased;">
        <svg style="width:64px;height:64px;margin-bottom:24px;" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
          <rect x="3" y="11" width="18" height="11" rx="2" fill="#FFD700" stroke="#B8860B" stroke-width="1"/>
          <path d="M7 11V7a5 5 0 0 1 10 0v4" stroke="#888" stroke-width="2" fill="none"/>
        </svg>
        <div style="color:#fff;font-size:24px;font-weight:bold;margin:0 0 16px;line-height:1.2;">Time to Work</div>
        <div id="message" style="color:#888;font-size:16px;line-height:1.5;margin:0 0 24px;font-weight:normal;">Loading...</div>
        <div style="display:inline-flex;align-items:center;gap:8px;padding:8px 16px;background:#2a2a2a;border-radius:20px;font-size:14px;color:#666;line-height:1;">
          <span id="dot" style="width:8px;height:8px;border-radius:50%;background:#666;flex-shrink:0;"></span>
          <span id="status" style="color:#666;font-size:14px;font-family:Arial,Helvetica,sans-serif;">...</span>
        </div>
        <div id="hint" style="margin-top:24px;font-size:13px;color:#555;line-height:1.4;font-family:Arial,Helvetica,sans-serif;"></div>
        <div id="volume-control" style="margin-top:20px;display:flex;align-items:center;justify-content:center;gap:10px;">
          <span style="color:#666;font-size:12px;">🔈</span>
          <input type="range" id="volume-slider" min="0" max="100" value="30" style="width:120px;height:4px;-webkit-appearance:none;appearance:none;background:#333;border-radius:2px;outline:none;cursor:pointer;" />
          <span style="color:#666;font-size:12px;">🔊</span>
        </div>
        <div style="display:flex;flex-direction:column;gap:12px;margin-top:24px;">
          <button id="meal-break-btn" style="all:initial;display:block;width:100%;padding:12px 24px;background:#2d4a3e;border:1px solid #3d6a4e;border-radius:8px;color:#8fbc8f;font-family:Arial,Helvetica,sans-serif;font-size:13px;cursor:pointer;transition:all 0.2s;text-align:center;box-sizing:border-box;">
            Take a break · 15 min
          </button>
          <button id="bypass-btn" style="all:initial;display:block;width:100%;padding:12px 24px;background:#333;border:1px solid #444;border-radius:8px;color:#888;font-family:Arial,Helvetica,sans-serif;font-size:13px;cursor:pointer;transition:all 0.2s;text-align:center;box-sizing:border-box;">
            Give me 5 minutes (1x per day)
          </button>
        </div>
      </div>
    </div>
  `;

  // Wire up bypass button
  const bypassBtn = shadow.getElementById("bypass-btn");
  if (bypassBtn) {
    // Check if already used today
    chrome.runtime.sendMessage({ type: "GET_BYPASS_STATUS" }, (status) => {
      if (status?.usedToday) {
        bypassBtn.textContent = "Bypass already used today";
        (bypassBtn as HTMLButtonElement).disabled = true;
        bypassBtn.style.opacity = "0.5";
        bypassBtn.style.cursor = "not-allowed";
      }
    });

    bypassBtn.addEventListener("click", () => {
      chrome.runtime.sendMessage({ type: "ACTIVATE_BYPASS" }, (response) => {
        if (response?.success) {
          removeModal();
        } else if (response?.reason) {
          bypassBtn.textContent = response.reason;
          (bypassBtn as HTMLButtonElement).disabled = true;
          bypassBtn.style.opacity = "0.5";
          bypassBtn.style.cursor = "not-allowed";
        }
      });
    });

    // Hover effect
    bypassBtn.addEventListener("mouseenter", () => {
      if (!(bypassBtn as HTMLButtonElement).disabled) {
        bypassBtn.style.background = "#444";
        bypassBtn.style.color = "#aaa";
      }
    });
    bypassBtn.addEventListener("mouseleave", () => {
      bypassBtn.style.background = "#333";
      bypassBtn.style.color = "#888";
    });
  }

  // Wire up meal break button
  const mealBreakBtn = shadow.getElementById("meal-break-btn");
  if (mealBreakBtn) {
    // Check status and update button text
    chrome.runtime.sendMessage({ type: "GET_MEAL_BREAK_STATUS" }, (status) => {
      if (status) {
        if (status.mealBreakActive) {
          mealBreakBtn.textContent = "Break active";
          (mealBreakBtn as HTMLButtonElement).disabled = true;
          mealBreakBtn.style.opacity = "0.5";
          mealBreakBtn.style.cursor = "not-allowed";
        } else if (status.remaining <= 0) {
          mealBreakBtn.textContent = "No breaks remaining today";
          (mealBreakBtn as HTMLButtonElement).disabled = true;
          mealBreakBtn.style.opacity = "0.5";
          mealBreakBtn.style.cursor = "not-allowed";
        } else {
          mealBreakBtn.textContent = `Take a break · 15 min (${status.remaining}/${status.limit})`;
        }
      }
    });

    mealBreakBtn.addEventListener("click", () => {
      chrome.runtime.sendMessage({ type: "ACTIVATE_MEAL_BREAK" }, (response) => {
        if (response?.success) {
          removeModal();
        } else if (response?.reason) {
          mealBreakBtn.textContent = response.reason;
          (mealBreakBtn as HTMLButtonElement).disabled = true;
          mealBreakBtn.style.opacity = "0.5";
          mealBreakBtn.style.cursor = "not-allowed";
        }
      });
    });

    // Hover effect
    mealBreakBtn.addEventListener("mouseenter", () => {
      if (!(mealBreakBtn as HTMLButtonElement).disabled) {
        mealBreakBtn.style.background = "#3d6a4e";
        mealBreakBtn.style.color = "#a0d0a0";
      }
    });
    mealBreakBtn.addEventListener("mouseleave", () => {
      if (!(mealBreakBtn as HTMLButtonElement).disabled) {
        mealBreakBtn.style.background = "#2d4a3e";
        mealBreakBtn.style.color = "#8fbc8f";
      }
    });
  }

  // Wire up volume slider
  const volumeSlider = shadow.getElementById("volume-slider") as HTMLInputElement;
  if (volumeSlider) {
    // Set initial value from stored volume
    volumeSlider.value = String(Math.round(dingVolume * 100));

    volumeSlider.addEventListener("input", () => {
      const newVolume = parseInt(volumeSlider.value, 10) / 100;
      saveVolume(newVolume);
    });

    // Play a test ding on mouseup so user can hear the volume
    volumeSlider.addEventListener("change", () => {
      playDing();
    });
  }

  // Mount to documentElement (html) instead of body - more resilient to React hydration
  document.documentElement.appendChild(container);
}

function removeModal(): void {
  getModal()?.remove();
}

function getToast(): HTMLElement | null {
  return document.getElementById(TOAST_ID);
}

function showToast(): void {
  if (getToast() || toastDismissed) return;

  const container = document.createElement("div");
  container.id = TOAST_ID;
  const shadow = container.attachShadow({ mode: "open" });

  shadow.innerHTML = `
    <div style="all:initial;position:fixed;bottom:24px;right:24px;background:#1a1a1a;border:1px solid #333;border-radius:12px;padding:16px 20px;font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#fff;z-index:2147483647;display:flex;align-items:center;gap:12px;box-shadow:0 4px 12px rgba(0,0,0,0.3);-webkit-font-smoothing:antialiased;">
      <span style="font-size:18px;">💬</span>
      <span>Claude has a question for you!</span>
      <button id="dismiss" style="all:initial;margin-left:8px;padding:4px 8px;background:#333;border:none;border-radius:6px;color:#888;font-family:Arial,Helvetica,sans-serif;font-size:12px;cursor:pointer;">Dismiss</button>
    </div>
  `;

  const dismissBtn = shadow.getElementById("dismiss");
  dismissBtn?.addEventListener("click", () => {
    toastDismissed = true;
    removeToast();
  });

  document.documentElement.appendChild(container);
}

function removeToast(): void {
  getToast()?.remove();
}

// Exit fullscreen if active
function exitFullscreenIfActive(): void {
  const fullscreenElement =
    document.fullscreenElement ||
    (document as any).webkitFullscreenElement ||
    (document as any).mozFullScreenElement ||
    (document as any).msFullscreenElement;

  if (fullscreenElement) {
    if (document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    } else if ((document as any).webkitExitFullscreen) {
      (document as any).webkitExitFullscreen();
    } else if ((document as any).mozCancelFullScreen) {
      (document as any).mozCancelFullScreen();
    } else if ((document as any).msExitFullscreen) {
      (document as any).msExitFullscreen();
    }
  }
}

// Pause all video players on the page
function pauseAllVideos(): void {
  // Exit fullscreen first so the modal is visible
  exitFullscreenIfActive();

  // Find all video elements on the page
  const videos = document.querySelectorAll("video");
  videos.forEach((video) => {
    if (!video.paused) {
      video.pause();
    }
  });

  // Also check iframes for same-origin video content
  const iframes = document.querySelectorAll("iframe");
  iframes.forEach((iframe) => {
    try {
      const iframeDoc = iframe.contentDocument || iframe.contentWindow?.document;
      if (iframeDoc) {
        const iframeVideos = iframeDoc.querySelectorAll("video");
        iframeVideos.forEach((video) => {
          if (!video.paused) {
            video.pause();
          }
        });
      }
    } catch {
      // Cross-origin iframe, can't access - that's fine
    }
  });
}

// Listen for video play events and pause immediately if blocking is active
function setupVideoPlayListener(): void {
  document.addEventListener(
    "play",
    (event) => {
      if (shouldBeBlocked && event.target instanceof HTMLVideoElement) {
        event.target.pause();
      }
    },
    true // Use capture phase to catch event before it propagates
  );
}

// Watch for our modal being removed by the page and re-add it
// Also watch for new video elements that start playing while blocked
function setupMutationObserver(): void {
  const observer = new MutationObserver(() => {
    if (shouldBeBlocked) {
      // Re-create modal if it was removed
      if (!getModal()) {
        createModal();
        if (lastKnownState) {
          renderState(lastKnownState);
        }
      }
      // Pause any videos that might have started playing
      pauseAllVideos();
    }
  });

  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });
}

function setDotColor(dot: HTMLElement, color: "green" | "red" | "gray"): void {
  const colors = {
    green: "background:#22c55e;box-shadow:0 0 8px #22c55e;",
    red: "background:#ef4444;box-shadow:0 0 8px #ef4444;",
    gray: "background:#666;box-shadow:none;",
  };
  dot.style.cssText = `width:8px;height:8px;border-radius:50%;flex-shrink:0;${colors[color]}`;
}

function renderState(state: PublicState): void {
  const shadow = getShadow();
  if (!shadow) return;

  const message = shadow.getElementById("message");
  const dot = shadow.getElementById("dot");
  const status = shadow.getElementById("status");
  const hint = shadow.getElementById("hint");
  if (!message || !dot || !status || !hint) return;

  if (!state.serverConnected) {
    message.textContent = "Server offline. Start the blocker server to continue.";
    setDotColor(dot, "red");
    status.textContent = "Server Offline";
    hint.innerHTML = `Run <span style="background:#2a2a2a;padding:2px 8px;border-radius:4px;font-family:ui-monospace,monospace;font-size:12px;">npx claude-blocker</span> to start`;
  } else if (state.sessions === 0) {
    message.textContent = "No Claude Code sessions detected.";
    setDotColor(dot, "green");
    status.textContent = "Waiting for Claude Code";
    hint.textContent = "Open a terminal and start Claude Code";
  } else {
    message.textContent = "Your job finished!";
    setDotColor(dot, "green");
    status.textContent = `${state.sessions} session${state.sessions > 1 ? "s" : ""} idle`;
    hint.textContent = "Type a prompt in Claude Code to unblock";
  }
}

function renderError(): void {
  const shadow = getShadow();
  if (!shadow) return;

  const message = shadow.getElementById("message");
  const dot = shadow.getElementById("dot");
  const status = shadow.getElementById("status");
  const hint = shadow.getElementById("hint");
  if (!message || !dot || !status || !hint) return;

  message.textContent = "Cannot connect to extension.";
  setDotColor(dot, "red");
  status.textContent = "Extension Error";
  hint.textContent = "Try reloading the extension";
}

// Handle state updates from service worker
function handleState(state: PublicState): void {
  // Play question ding when Claude starts waiting for input (has a question)
  // This takes priority over the work complete ding since it requires user action
  // Treat null as 0 (not waiting) for first-run detection
  const wasWaiting = previousWaitingForInput ?? 0;
  const wasWorking = previousWorking ?? 0;
  const hasNewQuestion = wasWaiting === 0 && state.waitingForInput > 0;
  const workJustFinished = wasWorking > 0 && state.working === 0;

  if (state.serverConnected) {
    if (hasNewQuestion) {
      playQuestionDing();
    } else if (workJustFinished) {
      playDing();
    }
  }

  previousWorking = state.working;
  previousWaitingForInput = state.waitingForInput;

  lastKnownState = state;

  if (!isBlockedDomain()) {
    shouldBeBlocked = false;
    removeModal();
    removeToast();
    return;
  }

  // Show toast notification when Claude has a question (non-blocking)
  if (state.waitingForInput > 0) {
    showToast();
  } else {
    toastDismissed = false; // Reset so next question can show toast
    removeToast();
  }

  // Show blocking modal when truly idle
  if (state.blocked) {
    shouldBeBlocked = true;
    createModal();
    renderState(state);
    pauseAllVideos();
  } else {
    shouldBeBlocked = false;
    removeModal();
  }
}

// Request state from service worker
function requestState(): void {
  chrome.runtime.sendMessage({ type: "GET_STATE" }, (response) => {
    if (chrome.runtime.lastError || !response) {
      // Service worker not ready, retry
      setTimeout(requestState, 500);
      createModal();
      renderError();
      return;
    }
    handleState(response);
  });
}

// Listen for broadcasts from service worker
chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "STATE") {
    handleState(message);
  }
  if (message.type === "DOMAINS_UPDATED") {
    blockedDomains = message.domains;
    // Re-evaluate if we should be blocked
    if (lastKnownState) {
      handleState(lastKnownState);
    }
  }
});

// Initialize
async function init(): Promise<void> {
  blockedDomains = await loadDomains();
  dingVolume = await loadVolume();

  if (isBlockedDomain()) {
    setupMutationObserver();
    setupVideoPlayListener();
    createModal();
    requestState();
  }
}

init();
