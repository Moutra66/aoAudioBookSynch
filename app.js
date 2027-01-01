/* =========================================================================
 * aoAudiobook Synced Reader — Offline PWA Application Logic
 * - Dual-mode library: Windows localhost server (/api/books) + IndexedDB local files
 * - 60fps requestAnimationFrame + O(log N) binary search word highlighting
 * - Auto-scroll with manual scroll pause & floating Resume Sync button
 * - Media Session API, Sleep Timer, Audio Sync Offset, Search, Bookmarks
 * ========================================================================= */

(() => {
  "use strict";

  const SETTINGS_KEY = "ao_reader_settings_v2";
  const PROGRESS_PREFIX = "ao_reader_progress_v2:";
  const BOOKMARKS_PREFIX = "ao_reader_bookmarks_v2:";
  const LAST_OPENED_KEY = "ao_reader_last_opened_v2";

  const DEFAULT_SETTINGS = {
    theme: "dark",
    fontFamily: "serif",
    fontSize: 20,
    lineHeight: 1.75,
    maxWidth: 760,
    highlightStyle: "pill",
    syncOffsetMs: 0,
    playbackRate: 1.0,
    keepScreenOn: true
  };

  /* -----------------------------------------------------------------------
   * Storage Abstraction (Server API + Offline IndexedDB for local imports)
   * ----------------------------------------------------------------------- */
  const ReaderStorage = {
    dbPromise: null,

    openDB() {
      if (this.dbPromise) return this.dbPromise;
      this.dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open("aoSyncedReaderDB", 1);
        req.onupgradeneeded = (ev) => {
          const db = ev.target.result;
          if (!db.objectStoreNames.contains("books")) {
            db.createObjectStore("books", { keyPath: "id" });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      return this.dbPromise;
    },

    async listLocalBooks() {
      const db = await this.openDB();
      return new Promise((resolve, reject) => {
        const tx = db.transaction("books", "readonly");
        const store = tx.objectStore("books");
        const req = store.getAll();
        req.onsuccess = () => {
          const items = (req.result || []).map((rec) => ({
            id: rec.id,
            title: rec.title,
            voice: rec.voice,
            speed: rec.speed,
            duration_ms: rec.duration_ms,
            chapter_count: rec.chapter_count,
            sizeBytes: Number.isFinite(rec.sizeBytes)
              ? rec.sizeBytes
              : ((rec.audioBlob && rec.audioBlob.size) || 0) + (rec.syncData ? JSON.stringify(rec.syncData).length : 0),
            source: "local",
            addedAt: rec.addedAt || 0
          }));
          items.sort((a, b) => b.addedAt - a.addedAt);
          resolve(items);
        };
        req.onerror = () => reject(req.error);
      });
    },

    async saveLocalBook(syncData, audioBlob, syncBytes = 0) {
      const db = await this.openDB();
      const baseKey = `${syncData.book_title || "book"}_${syncData.duration_ms || 0}`;
      const id = `local_${hashString(baseKey)}`;
      const audioBytes = audioBlob && audioBlob.size ? audioBlob.size : 0;
      const jsonBytes = syncBytes || new Blob([JSON.stringify(syncData)]).size;
      const sizeBytes = audioBytes + jsonBytes;
      const rec = {
        id,
        title: syncData.book_title || "Untitled Audiobook",
        voice: syncData.voice || "",
        speed: syncData.speed || 1.0,
        duration_ms: syncData.duration_ms || 0,
        chapter_count: Array.isArray(syncData.chapters) ? syncData.chapters.length : 0,
        sizeBytes,
        syncData,
        audioBlob,
        addedAt: Date.now()
      };
      return new Promise((resolve, reject) => {
        const tx = db.transaction("books", "readwrite");
        tx.objectStore("books").put(rec);
        tx.oncomplete = () => resolve(rec);
        tx.onerror = () => reject(tx.error);
      });
    },

    async getLocalBook(id) {
      const db = await this.openDB();
      return new Promise((resolve, reject) => {
        const tx = db.transaction("books", "readonly");
        const req = tx.objectStore("books").get(id);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    },

    async deleteLocalBook(id) {
      const db = await this.openDB();
      return new Promise((resolve, reject) => {
        const tx = db.transaction("books", "readwrite");
        tx.objectStore("books").delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },

    async fetchServerBooks() {
      try {
        const resp = await fetch("./api/books", { cache: "no-store" });
        if (!resp.ok) return { available: false, books: [] };
        const data = await resp.json();
        const books = (data.books || []).map((b) => ({ ...b, source: "server" }));
        return { available: true, books };
      } catch {
        return { available: false, books: [] };
      }
    }
  };

  /* -----------------------------------------------------------------------
   * Helpers
   * ----------------------------------------------------------------------- */
  function hashString(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16).padStart(8, "0");
  }

  function formatTime(ms) {
    const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) {
      return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    }
    return `${m}:${String(s).padStart(2, "0")}`;
  }

  function formatBytes(bytes) {
    const b = Math.max(0, Number(bytes) || 0);
    if (b < 1024) return `${Math.round(b)} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(b < 10 * 1024 ? 1 : 0)} KB`;
    if (b < 1024 * 1024 * 1024) {
      const mb = b / (1024 * 1024);
      return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
    }
    return `${(b / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));
  }

  function loadSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (raw) return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
    } catch {}
    return { ...DEFAULT_SETTINGS };
  }

  function saveSettings(settings) {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch {}
  }

  function loadProgress(bookId) {
    try {
      const raw = localStorage.getItem(PROGRESS_PREFIX + bookId);
      if (raw) return JSON.parse(raw);
    } catch {}
    return null;
  }

  function saveProgress(bookId, timeMs, durationMs) {
    try {
      localStorage.setItem(PROGRESS_PREFIX + bookId, JSON.stringify({
        timeMs: Math.round(timeMs),
        durationMs: Math.round(durationMs || 0),
        updatedAt: Date.now()
      }));
    } catch {}
  }

  function loadBookmarks(bookId) {
    try {
      const raw = localStorage.getItem(BOOKMARKS_PREFIX + bookId);
      if (raw) return JSON.parse(raw);
    } catch {}
    return [];
  }

  function saveBookmarks(bookId, list) {
    try { localStorage.setItem(BOOKMARKS_PREFIX + bookId, JSON.stringify(list)); } catch {}
  }

  function loadLastOpenedMap() {
    try {
      const raw = localStorage.getItem(LAST_OPENED_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") return parsed;
      }
    } catch {}
    return {};
  }

  function recordBookOpened(bookId) {
    if (!bookId) return;
    try {
      const map = loadLastOpenedMap();
      map[bookId] = Date.now();
      localStorage.setItem(LAST_OPENED_KEY, JSON.stringify(map));
    } catch {}
  }

  function removeBookOpened(bookId) {
    if (!bookId) return;
    try {
      const map = loadLastOpenedMap();
      if (bookId in map) {
        delete map[bookId];
        localStorage.setItem(LAST_OPENED_KEY, JSON.stringify(map));
      }
    } catch {}
  }

  function getBookLastOpenedTs(book, lastOpenedMap) {
    const direct = Number(lastOpenedMap[book.id] || 0);
    if (direct > 0) return direct;
    const prog = loadProgress(book.id);
    const progTs = prog && Number.isFinite(prog.updatedAt) ? Number(prog.updatedAt) : 0;
    return progTs > 0 ? progTs : 0;
  }

  function sortBooksByMostRecentlyOpened(books) {
    const lastOpenedMap = loadLastOpenedMap();
    return books.slice().sort((a, b) => {
      const aOpened = getBookLastOpenedTs(a, lastOpenedMap);
      const bOpened = getBookLastOpenedTs(b, lastOpenedMap);
      if (bOpened !== aOpened) return bOpened - aOpened;
      const aFallback = a.source === "local" ? (a.addedAt || 0) : ((a.mtime || 0) * 1000);
      const bFallback = b.source === "local" ? (b.addedAt || 0) : ((b.mtime || 0) * 1000);
      return bFallback - aFallback;
    });
  }

  /* -----------------------------------------------------------------------
   * App State & DOM References
   * ----------------------------------------------------------------------- */
  const el = (id) => document.getElementById(id);

  const state = {
    settings: loadSettings(),
    currentBook: null,         // { id, title, voice, speed, duration_ms, source }
    syncData: null,
    audioObjectUrl: null,
    words: [],                 // Flat sorted [{ s, e, el, chIdx, norm }]
    chapters: [],              // [{ index, title, start_ms, end_ms, el }]
    activeWordIdx: -1,
    activeChapterIdx: -1,
    autoScroll: true,
    programmaticScrollUntil: 0,
    rafId: null,
    isSeeking: false,
    lastProgressSave: 0,
    searchHits: [],
    searchPos: -1,
    sleepTimerEnd: 0,
    sleepEndOfChapter: false,
    sleepIntervalId: null,
    toastTimer: null,
    storagePersisted: null,
    persistRequested: false,
    wakeLock: null,
    isFullscreenFallback: false,
    lockedOrientation: null,
    fullscreenForOrientation: false,
    orientationFallbackLandscape: false
  };

  const dom = {
    audio: el("audioPlayer"),
    headerTitle: el("headerTitle"),
    headerSubtitle: el("headerSubtitle"),
    libraryView: el("libraryView"),
    readerView: el("readerView"),
    readerContent: el("readerContent"),
    playerBar: el("playerBar"),
    storagePanel: el("storagePanel"),
    storageReadout: el("storageReadout"),
    storagePersistDot: el("storagePersistDot"),
    folderInput: el("folderInput"),
    serverBooksSection: el("serverBooksSection"),
    serverBooksGrid: el("serverBooksGrid"),
    localBooksSection: el("localBooksSection"),
    localBooksGrid: el("localBooksGrid"),
    emptyLibraryMsg: el("emptyLibraryMsg"),
    drawerBackdrop: el("drawerBackdrop"),
    chaptersDrawer: el("chaptersDrawer"),
    settingsDrawer: el("settingsDrawer"),
    chaptersList: el("chaptersList"),
    bookmarksList: el("bookmarksList"),
    tabChapters: el("tabChapters"),
    tabBookmarks: el("tabBookmarks"),
    btnToggleChapters: el("btnToggleChapters"),
    btnToggleSearch: el("btnToggleSearch"),
    btnAddBookmark: el("btnAddBookmark"),
    btnToggleFullscreen: el("btnToggleFullscreen"),
    iconFsEnter: el("iconFsEnter"),
    iconFsExit: el("iconFsExit"),
    searchBar: el("searchBar"),
    searchInput: el("searchInput"),
    searchCount: el("searchCount"),
    btnResumeSync: el("btnResumeSync"),
    seekBar: el("seekBar"),
    timeCurrent: el("timeCurrent"),
    timeRemaining: el("timeRemaining"),
    timeTotal: el("timeTotal"),
    iconPlay: el("iconPlay"),
    iconPause: el("iconPause"),
    btnToggleOrientation: el("btnToggleOrientation"),
    iconOrientLandscape: el("iconOrientLandscape"),
    iconOrientPortrait: el("iconOrientPortrait"),
    currentChapterPill: el("currentChapterPill"),
    speedSelect: el("speedSelect"),
    sleepSelect: el("sleepSelect"),
    sleepBadge: el("sleepBadge"),
    toast: el("toast")
  };

  function showToast(msg, durationMs = 2400) {
    dom.toast.textContent = msg;
    dom.toast.classList.remove("hidden");
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => dom.toast.classList.add("hidden"), durationMs);
  }

  /* -----------------------------------------------------------------------
   * Settings Application
   * ----------------------------------------------------------------------- */
  function applySettings() {
    const s = state.settings;
    if (!["pill", "underline", "color"].includes(s.highlightStyle)) {
      s.highlightStyle = s.highlightStyle === "glow" ? "color" : DEFAULT_SETTINGS.highlightStyle;
    }
    document.documentElement.setAttribute("data-theme", s.theme);
    document.documentElement.setAttribute("data-highlight", s.highlightStyle);

    const fontMap = {
      serif: "var(--font-serif)",
      sans: "var(--font-sans)",
      literary: "var(--font-literary)"
    };
    document.documentElement.style.setProperty("--reader-font", fontMap[s.fontFamily] || fontMap.serif);
    document.documentElement.style.setProperty("--reader-font-size", `${s.fontSize}px`);
    document.documentElement.style.setProperty("--reader-line-height", String(s.lineHeight));
    document.documentElement.style.setProperty("--reader-max-width", `${s.maxWidth}px`);

    el("fontSizeSlider").value = s.fontSize;
    el("fontSizeVal").textContent = `${s.fontSize}px`;
    el("lineHeightSlider").value = s.lineHeight;
    el("lineHeightVal").textContent = s.lineHeight.toFixed(2);
    el("maxWidthSlider").value = s.maxWidth;
    el("maxWidthVal").textContent = `${s.maxWidth}px`;
    el("syncOffsetSlider").value = s.syncOffsetMs;
    el("syncOffsetVal").textContent = `${s.syncOffsetMs > 0 ? "+" : ""}${s.syncOffsetMs} ms`;
    const validRates = Array.from(dom.speedSelect.options).map((o) => Number(o.value));
    if (!validRates.includes(Number(s.playbackRate))) {
      s.playbackRate = 1.0;
    }
    dom.speedSelect.value = String(s.playbackRate);
    applyPlaybackRate();

    document.querySelectorAll("[data-theme-opt]").forEach((b) =>
      b.classList.toggle("active", b.dataset.themeOpt === s.theme)
    );
    document.querySelectorAll("[data-font-opt]").forEach((b) =>
      b.classList.toggle("active", b.dataset.fontOpt === s.fontFamily)
    );
    document.querySelectorAll("[data-hl-opt]").forEach((b) =>
      b.classList.toggle("active", b.dataset.hlOpt === s.highlightStyle)
    );
    document.querySelectorAll("[data-wakelock-opt]").forEach((b) =>
      b.classList.toggle("active", (b.dataset.wakelockOpt === "on") === Boolean(s.keepScreenOn))
    );

    if (s.keepScreenOn) requestWakeLock();
    else releaseWakeLock();

    saveSettings(s);
  }

  function applyPlaybackRate() {
    const rate = Number(state.settings.playbackRate) || 1.0;
    dom.audio.defaultPlaybackRate = rate;
    dom.audio.playbackRate = rate;
  }

  /* -----------------------------------------------------------------------
   * Screen Wake Lock (Keep Screen Always On While Reading)
   * ----------------------------------------------------------------------- */
  function shouldHoldWakeLock() {
    return Boolean(
      state.settings.keepScreenOn &&
      state.currentBook &&
      !dom.audio.paused &&
      !dom.audio.ended &&
      document.visibilityState === "visible"
    );
  }

  async function requestWakeLock() {
    if (!("wakeLock" in navigator) || !shouldHoldWakeLock() || state.wakeLock) return;
    try {
      const sentinel = await navigator.wakeLock.request("screen");
      if (!shouldHoldWakeLock()) {
        sentinel.release().catch(() => {});
        return;
      }
      state.wakeLock = sentinel;
      sentinel.addEventListener("release", () => {
        if (state.wakeLock === sentinel) state.wakeLock = null;
      });
    } catch {
      // Ignored (e.g. battery saver, non-HTTPS origin, or hidden document)
    }
  }

  async function releaseWakeLock() {
    const sentinel = state.wakeLock;
    if (!sentinel) return;
    state.wakeLock = null;
    try {
      await sentinel.release();
    } catch {}
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      requestWakeLock();
    } else {
      releaseWakeLock();
    }
  });

  /* -----------------------------------------------------------------------
   * Fullscreen Mode (Covers Phone Status Bar & Maximizes Reading Space)
   * ----------------------------------------------------------------------- */
  function isNativeFullscreen() {
    return Boolean(document.fullscreenElement || document.webkitFullscreenElement);
  }

  function updateFullscreenUI() {
    const active = isNativeFullscreen() || state.isFullscreenFallback;
    document.documentElement.classList.toggle("is-fullscreen", active);
    if (dom.iconFsEnter) dom.iconFsEnter.classList.toggle("hidden", active);
    if (dom.iconFsExit) dom.iconFsExit.classList.toggle("hidden", !active);
    if (dom.btnToggleFullscreen) {
      dom.btnToggleFullscreen.title = active ? "Exit fullscreen (F)" : "Toggle fullscreen (F)";
      dom.btnToggleFullscreen.setAttribute("aria-label", active ? "Exit fullscreen" : "Enter fullscreen");
    }
  }

  async function enterNativeFullscreen() {
    if (isNativeFullscreen()) return true;
    const root = document.documentElement;
    const reqFs = root.requestFullscreen || root.webkitRequestFullscreen;
    if (typeof reqFs !== "function") return false;
    try {
      // navigationUI: "hide" asks Android/mobile browsers to hide system status & nav bars
      const res = reqFs.call(root, { navigationUI: "hide" });
      if (res && typeof res.then === "function") await res;
      return isNativeFullscreen();
    } catch {
      // Retry without options object for older WebKit/Chromium builds
      try {
        const res = reqFs.call(root);
        if (res && typeof res.then === "function") await res;
        return isNativeFullscreen();
      } catch {
        return false;
      }
    }
  }

  async function exitNativeFullscreen() {
    if (!isNativeFullscreen()) return;
    const exitFs = document.exitFullscreen || document.webkitExitFullscreen;
    try {
      if (exitFs) await exitFs.call(document);
    } catch {}
  }

  async function toggleFullscreen() {
    if (isNativeFullscreen()) {
      state.isFullscreenFallback = false;
      state.fullscreenForOrientation = false;
      if (state.lockedOrientation) {
        state.lockedOrientation = null;
        try {
          if (screen.orientation && typeof screen.orientation.unlock === "function") {
            screen.orientation.unlock();
          }
        } catch {}
      }
      await exitNativeFullscreen();
      updateFullscreenUI();
      updateOrientationUI();
      return;
    }

    if (state.isFullscreenFallback) {
      state.isFullscreenFallback = false;
      updateFullscreenUI();
      return;
    }

    if (await enterNativeFullscreen()) {
      updateFullscreenUI();
      return;
    }

    // Fallback (e.g., iOS Safari where native Fullscreen API is unavailable)
    state.isFullscreenFallback = true;
    updateFullscreenUI();
  }

  function handleFullscreenChange() {
    if (!isNativeFullscreen()) {
      state.isFullscreenFallback = false;
      state.fullscreenForOrientation = false;
      if (!state.orientationFallbackLandscape) {
        state.lockedOrientation = null;
      }
    }
    updateFullscreenUI();
    updateOrientationUI();
  }

  document.addEventListener("fullscreenchange", handleFullscreenChange);
  document.addEventListener("webkitfullscreenchange", handleFullscreenChange);

  /* -----------------------------------------------------------------------
   * Per-App Orientation Toggle (Portrait <-> Landscape without OS Auto-Rotate)
   * ----------------------------------------------------------------------- */
  function isNativeLandscape() {
    if (screen.orientation && typeof screen.orientation.type === "string") {
      return screen.orientation.type.startsWith("landscape");
    }
    return window.innerWidth > window.innerHeight;
  }

  function isEffectiveLandscape() {
    return state.orientationFallbackLandscape || isNativeLandscape();
  }

  function isTouchMobileDevice() {
    const coarse = typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
    const iosUA = /iPad|iPhone|iPod/i.test(navigator.userAgent || "") ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    return coarse || iosUA;
  }

  function updateOrientationUI() {
    const landscape = isEffectiveLandscape();
    document.documentElement.classList.toggle("is-rotated-landscape", state.orientationFallbackLandscape);
    if (dom.iconOrientLandscape) dom.iconOrientLandscape.classList.toggle("hidden", landscape);
    if (dom.iconOrientPortrait) dom.iconOrientPortrait.classList.toggle("hidden", !landscape);
    if (dom.btnToggleOrientation) {
      const highlight = Boolean(state.orientationFallbackLandscape || (state.lockedOrientation === "landscape" && landscape));
      dom.btnToggleOrientation.classList.toggle("is-active", highlight);
      const label = landscape ? "Switch to portrait" : "Switch to landscape";
      dom.btnToggleOrientation.title = label;
      dom.btnToggleOrientation.setAttribute("aria-label", label);
      dom.btnToggleOrientation.setAttribute("aria-pressed", String(landscape));
    }
  }

  function recenterActiveWordAfterLayout() {
    if (!state.currentBook || !state.autoScroll || state.activeWordIdx < 0) return;
    const word = state.words[state.activeWordIdx];
    if (!word) return;
    setTimeout(() => {
      if (state.autoScroll && state.words[state.activeWordIdx] === word) {
        scrollWordIntoView(word.el);
      }
    }, 180);
  }

  async function tryLockScreenOrientation(target) {
    if (!screen.orientation || typeof screen.orientation.lock !== "function") {
      return { locked: false, unsupported: true };
    }
    try {
      await screen.orientation.lock(target);
      return { locked: true, unsupported: false };
    } catch (err) {
      if (err && err.name === "NotSupportedError") {
        try {
          await screen.orientation.lock(`${target}-primary`);
          return { locked: true, unsupported: false };
        } catch (err2) {
          return { locked: false, unsupported: !err2 || err2.name === "NotSupportedError" };
        }
      }
      return { locked: false, unsupported: false };
    }
  }

  async function toggleOrientation() {
    if (state.orientationFallbackLandscape) {
      state.orientationFallbackLandscape = false;
      state.lockedOrientation = null;
      updateOrientationUI();
      recenterActiveWordAfterLayout();
      return;
    }

    const currentlyLandscape = isNativeLandscape();
    const target = currentlyLandscape ? "portrait" : "landscape";

    // If fullscreen was auto-entered just to hold the opposite orientation, exit fullscreen
    // and unlock to restore the user's original state cleanly.
    if (state.fullscreenForOrientation && state.lockedOrientation && state.lockedOrientation !== target) {
      state.fullscreenForOrientation = false;
      state.lockedOrientation = null;
      try {
        if (screen.orientation && typeof screen.orientation.unlock === "function") {
          screen.orientation.unlock();
        }
      } catch {}
      await exitNativeFullscreen();
      updateFullscreenUI();
      updateOrientationUI();
      recenterActiveWordAfterLayout();
      return;
    }

    if (screen.orientation && typeof screen.orientation.lock === "function") {
      const wasFullscreen = isNativeFullscreen();
      let res = await tryLockScreenOrientation(target);

      // Android browsers require fullscreen before allowing screen.orientation.lock()
      if (!res.locked && !wasFullscreen && (!res.unsupported || isTouchMobileDevice())) {
        const enteredFs = await enterNativeFullscreen();
        if (enteredFs) {
          res = await tryLockScreenOrientation(target);
          if (res.locked) {
            state.fullscreenForOrientation = true;
          } else {
            await exitNativeFullscreen();
          }
          updateFullscreenUI();
        }
      }

      if (res.locked) {
        state.lockedOrientation = target;
        updateOrientationUI();
        recenterActiveWordAfterLayout();
        return;
      }
    }

    // CSS 90deg fallback for touch mobile devices without native lock (e.g. iOS Safari)
    if (isTouchMobileDevice() && !currentlyLandscape) {
      state.orientationFallbackLandscape = true;
      state.lockedOrientation = "landscape";
      updateOrientationUI();
      recenterActiveWordAfterLayout();
      return;
    }

    showToast("Orientation lock is only supported on mobile devices.");
  }

  if (screen.orientation && typeof screen.orientation.addEventListener === "function") {
    screen.orientation.addEventListener("change", updateOrientationUI);
  }
  window.addEventListener("orientationchange", updateOrientationUI);
  window.addEventListener("resize", updateOrientationUI);

  /* -----------------------------------------------------------------------
   * Persistent Storage Protection & Quota Usage Meter
   * ----------------------------------------------------------------------- */
  function updatePersistPill(isPersisted) {
    if (dom.storagePersistDot) {
      dom.storagePersistDot.classList.toggle("is-protected", Boolean(isPersisted));
    }
    if (dom.storagePanel) {
      dom.storagePanel.title = isPersisted
        ? "Offline storage is protected. Your browser will not automatically evict offline audiobooks."
        : "Standard browser storage may be cleared when disk space is low. Installing this app as a PWA enables persistent storage protection.";
    }
  }

  async function checkStoragePersistence() {
    if (!navigator.storage || typeof navigator.storage.persisted !== "function") {
      updatePersistPill(false);
      return false;
    }
    try {
      const persisted = await navigator.storage.persisted();
      state.storagePersisted = Boolean(persisted);
      updatePersistPill(state.storagePersisted);
      return state.storagePersisted;
    } catch {
      return false;
    }
  }

  async function ensurePersistentStorage() {
    if (state.storagePersisted === true || state.persistRequested) {
      return Boolean(state.storagePersisted);
    }
    if (!navigator.storage || typeof navigator.storage.persist !== "function") {
      return false;
    }
    state.persistRequested = true;
    try {
      const granted = await navigator.storage.persist();
      state.storagePersisted = Boolean(granted);
      updatePersistPill(state.storagePersisted);
      if (state.storagePersisted) {
        showToast("Offline storage is now protected from automatic cleanup.");
      }
      return state.storagePersisted;
    } catch {
      return false;
    }
  }

  async function refreshStorageEstimate() {
    if (!dom.storagePanel || !navigator.storage || typeof navigator.storage.estimate !== "function") {
      if (dom.storagePanel) dom.storagePanel.classList.add("hidden");
      return;
    }
    try {
      const est = await navigator.storage.estimate();
      const details = est && est.usageDetails;
      const used = (details && Number.isFinite(details.indexedDB))
        ? details.indexedDB
        : (Number.isFinite(est && est.usage) ? est.usage : 0);
      const totalUsage = Number.isFinite(est && est.usage) ? est.usage : used;
      const quota = Number.isFinite(est && est.quota) ? est.quota : 0;

      if (quota > 0) {
        const available = Math.max(0, quota - totalUsage);
        dom.storageReadout.textContent = `${formatBytes(used)} used \u2022 ${formatBytes(available)} free`;
      } else {
        dom.storageReadout.textContent = `${formatBytes(used)} used`;
      }
      dom.storagePanel.classList.remove("hidden");
    } catch {
      dom.storagePanel.classList.add("hidden");
    }
  }

  /* -----------------------------------------------------------------------
   * Library Rendering & Local Import
   * ----------------------------------------------------------------------- */
  async function refreshLibrary() {
    const [serverRes, localBooks] = await Promise.all([
      ReaderStorage.fetchServerBooks(),
      ReaderStorage.listLocalBooks().catch(() => [])
    ]);

    const sortedServerBooks = sortBooksByMostRecentlyOpened(serverRes.books);
    const sortedLocalBooks = sortBooksByMostRecentlyOpened(localBooks);

    dom.serverBooksGrid.innerHTML = "";
    dom.localBooksGrid.innerHTML = "";

    if (sortedServerBooks.length > 0) {
      dom.serverBooksSection.classList.remove("hidden");
      sortedServerBooks.forEach((b) => dom.serverBooksGrid.appendChild(createBookCard(b)));
    } else {
      dom.serverBooksSection.classList.add("hidden");
    }

    if (sortedLocalBooks.length > 0) {
      dom.localBooksSection.classList.remove("hidden");
      sortedLocalBooks.forEach((b) => dom.localBooksGrid.appendChild(createBookCard(b)));
    } else {
      dom.localBooksSection.classList.add("hidden");
    }

    const total = sortedServerBooks.length + sortedLocalBooks.length;
    dom.emptyLibraryMsg.classList.toggle("hidden", total > 0);
    await refreshStorageEstimate();
  }

  function createBookCard(book) {
    const card = document.createElement("div");
    card.className = "book-card";

    const prog = loadProgress(book.id);
    const pct = prog && book.duration_ms > 0
      ? Math.min(100, Math.round((prog.timeMs / book.duration_ms) * 100))
      : 0;

    const sizeLabel = (book.source === "local" && Number.isFinite(book.sizeBytes))
      ? formatBytes(book.sizeBytes)
      : "";

    card.innerHTML = `
      <div class="book-card-title">${escapeHtml(book.title)}</div>
      <div class="book-card-meta">
        <span>${formatTime(book.duration_ms)}</span>
        ${book.voice ? `<span>${escapeHtml(book.voice)}</span>` : ""}
        ${sizeLabel ? `<span>${escapeHtml(sizeLabel)}</span>` : ""}
      </div>
      <div class="book-card-progress"><div style="width:${pct}%"></div></div>
      <div class="book-card-footer">
        <span>${pct > 0 ? `${pct}% listened` : "New"}</span>
        ${book.source === "local" ? `<button class="small-btn btn-del-local" title="Delete from offline storage to free up space">Delete</button>` : `<span>Local PC</span>`}
      </div>
    `;

    card.addEventListener("click", (ev) => {
      if (ev.target.closest(".btn-del-local")) {
        ev.stopPropagation();
        const sizeNote = sizeLabel ? ` (${sizeLabel})` : "";
        const ok = window.confirm(`Delete "${book.title}"${sizeNote} from offline browser storage?`);
        if (!ok) return;
        ReaderStorage.deleteLocalBook(book.id).then(async () => {
          removeBookOpened(book.id);
          showToast(`Deleted "${book.title}" from offline storage.`);
          await refreshLibrary();
        });
        return;
      }
      openBook(book);
    });
    return card;
  }

  async function importFileList(fileList) {
    const files = Array.from(fileList || []);
    const syncFiles = files.filter((f) => f.name.toLowerCase().endsWith(".json"));
    const mp3Files = files.filter((f) => f.name.toLowerCase().endsWith(".mp3"));

    if (syncFiles.length === 0 || mp3Files.length === 0) {
      showToast("Select both an .mp3 and its matching _sync.json file.", 3400);
      return;
    }

    let imported = 0;
    let firstSaved = null;
    for (const jf of syncFiles) {
      try {
        const text = await jf.text();
        const data = JSON.parse(text);
        if (!data || data.schema_version !== 2 || !Array.isArray(data.chapters)) {
          continue;
        }
        const expectedName = (data.audio_file || "").toLowerCase();
        const stem = jf.name.replace(/_sync\.json$/i, "").toLowerCase();
        let matchMp3 = mp3Files.find((m) => m.name.toLowerCase() === expectedName);
        if (!matchMp3) {
          matchMp3 = mp3Files.find((m) => m.name.replace(/\.mp3$/i, "").toLowerCase() === stem);
        }
        if (!matchMp3 && mp3Files.length === 1 && syncFiles.length === 1) {
          matchMp3 = mp3Files[0];
        }
        if (!matchMp3) continue;

        const saved = await ReaderStorage.saveLocalBook(data, matchMp3, jf.size);
        imported++;
        if (!firstSaved) firstSaved = saved;
      } catch (err) {
        console.error("Failed importing sync pair:", err);
      }
    }

    if (imported > 0) {
      await ensurePersistentStorage();
      await refreshLibrary();
      if (syncFiles.length === 1 && imported === 1 && firstSaved) {
        openBook({
          id: firstSaved.id,
          title: firstSaved.title,
          voice: firstSaved.voice,
          speed: firstSaved.speed,
          duration_ms: firstSaved.duration_ms,
          chapter_count: firstSaved.chapter_count,
          source: "local"
        });
        showToast(`Imported "${firstSaved.title}" for offline reading.`);
      } else {
        showToast(`Imported ${imported} synced audiobook(s) offline.`);
      }
    } else {
      showToast("Could not match any valid v2 _sync.json + .mp3 pair.", 3400);
    }
  }

  /* -----------------------------------------------------------------------
   * Book Loading & DOM Rendering
   * ----------------------------------------------------------------------- */
  function showLibraryView() {
    closeAllDrawers();
    closeSearch();
    stopRafLoop();
    releaseWakeLock();
    dom.audio.pause();
    if (state.currentBook) {
      saveProgress(state.currentBook.id, dom.audio.currentTime * 1000, state.currentBook.duration_ms);
    }
    dom.readerView.classList.add("hidden");
    dom.playerBar.classList.add("hidden");
    dom.libraryView.classList.remove("hidden");
    dom.btnToggleChapters.disabled = true;
    dom.btnToggleSearch.disabled = true;
    dom.btnAddBookmark.disabled = true;
    dom.headerTitle.textContent = "aoAudiobook Synced Reader";
    dom.headerSubtitle.textContent = "Offline Word-Synced Player";
    refreshLibrary();
  }

  async function openBook(bookMeta) {
    try {
      showToast(`Loading "${bookMeta.title}"...`, 1600);
      let syncData = null;
      let audioSrc = null;

      if (state.audioObjectUrl) {
        URL.revokeObjectURL(state.audioObjectUrl);
        state.audioObjectUrl = null;
      }

      if (bookMeta.source === "server") {
        const resp = await fetch(bookMeta.sync_url, { cache: "no-store" });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        syncData = await resp.json();
        audioSrc = bookMeta.audio_url;
      } else {
        const rec = await ReaderStorage.getLocalBook(bookMeta.id);
        if (!rec) throw new Error("Local book record missing.");
        syncData = rec.syncData;
        state.audioObjectUrl = URL.createObjectURL(rec.audioBlob);
        audioSrc = state.audioObjectUrl;
      }

      state.currentBook = {
        id: bookMeta.id,
        title: syncData.book_title || bookMeta.title,
        voice: syncData.voice || bookMeta.voice || "",
        speed: syncData.speed || 1.0,
        duration_ms: syncData.duration_ms || bookMeta.duration_ms || 0,
        source: bookMeta.source
      };
      recordBookOpened(state.currentBook.id);
      state.syncData = syncData;
      state.activeWordIdx = -1;
      state.activeChapterIdx = -1;
      state.autoScroll = true;
      dom.btnResumeSync.classList.add("hidden");

      renderBookContent(syncData);
      renderChaptersList();
      renderBookmarksList();

      dom.audio.src = audioSrc;
      applyPlaybackRate();
      dom.audio.load();
      applyPlaybackRate();

      dom.headerTitle.textContent = state.currentBook.title;
      dom.headerSubtitle.textContent = `${state.currentBook.voice || "Kokoro"} • ${formatTime(state.currentBook.duration_ms)}`;
      dom.timeTotal.textContent = `/ ${formatTime(state.currentBook.duration_ms)}`;

      dom.libraryView.classList.add("hidden");
      dom.readerView.classList.remove("hidden");
      dom.playerBar.classList.remove("hidden");
      dom.btnToggleChapters.disabled = false;
      dom.btnToggleSearch.disabled = false;
      dom.btnAddBookmark.disabled = false;

      // Resume last saved position
      const saved = loadProgress(state.currentBook.id);
      if (saved && saved.timeMs > 1500 && saved.timeMs < state.currentBook.duration_ms - 3000) {
        const sec = saved.timeMs / 1000;
        const applyResume = () => {
          dom.audio.currentTime = sec;
          syncHighlightToTime(saved.timeMs, true);
          updateTimeUI(saved.timeMs, state.currentBook.duration_ms);
        };
        if (dom.audio.readyState >= 1) applyResume();
        else dom.audio.addEventListener("loadedmetadata", applyResume, { once: true });
      } else {
        updateTimeUI(0, state.currentBook.duration_ms);
        dom.readerView.scrollTop = 0;
      }

      setupMediaSession();
      updatePlayIcon();
      dom.readerView.focus();
    } catch (err) {
      console.error(err);
      showToast(`Failed to open book: ${err.message}`, 3500);
    }
  }

  function renderBookContent(syncData) {
    const frag = document.createDocumentFragment();
    state.words = [];
    state.chapters = [];

    const chapters = Array.isArray(syncData.chapters) ? syncData.chapters : [];
    chapters.forEach((ch, chIdx) => {
      const section = document.createElement("section");
      section.className = "chapter-block";
      section.dataset.chIdx = String(chIdx);

      const banner = document.createElement("div");
      banner.className = "chapter-banner";
      banner.textContent = ch.title || `Section ${chIdx + 1}`;
      section.appendChild(banner);

      state.chapters.push({
        index: chIdx,
        title: ch.title || `Section ${chIdx + 1}`,
        start_ms: ch.start_ms || 0,
        end_ms: ch.end_ms || 0,
        el: section
      });

      const paragraphs = Array.isArray(ch.paragraphs) ? ch.paragraphs : [];
      paragraphs.forEach((para) => {
        const pEl = document.createElement(para.is_heading ? "h2" : "p");
        pEl.className = para.is_heading ? "para para-heading" : "para";

        const words = Array.isArray(para.words) ? para.words : [];
        words.forEach((wObj) => {
          const span = document.createElement("span");
          span.className = "w";
          span.textContent = wObj.w;
          const idx = state.words.length;
          span.dataset.wi = String(idx);
          pEl.appendChild(span);

          if (wObj.ws) {
            pEl.appendChild(document.createTextNode(wObj.ws));
          }

          state.words.push({
            s: wObj.s,
            e: wObj.e,
            el: span,
            chIdx,
            text: wObj.w,
            norm: String(wObj.w || "").toLowerCase()
          });
        });

        section.appendChild(pEl);
      });

      frag.appendChild(section);
    });

    dom.readerContent.innerHTML = "";
    dom.readerContent.appendChild(frag);
  }

  /* Event delegation for word tap-to-seek */
  dom.readerContent.addEventListener("click", (ev) => {
    const span = ev.target.closest(".w");
    if (!span || !state.currentBook) return;
    const wi = Number(span.dataset.wi);
    const word = state.words[wi];
    if (!word) return;
    const targetSec = Math.max(0, (word.s - state.settings.syncOffsetMs) / 1000);
    dom.audio.currentTime = targetSec;
    setActiveWord(wi, false);
    updateTimeUI(word.s, state.currentBook.duration_ms);
    if (dom.audio.paused) {
      dom.audio.play().catch(() => {});
    }
  });

  /* -----------------------------------------------------------------------
   * 60fps Sync Engine — O(log N) Binary Search
   * ----------------------------------------------------------------------- */
  function findWordIndexAtMs(timeMs) {
    const words = state.words;
    const n = words.length;
    if (n === 0) return -1;
    if (timeMs < words[0].s) return 0;
    if (timeMs >= words[n - 1].s) return n - 1;

    let lo = 0;
    let hi = n - 1;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (words[mid].s <= timeMs) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  }

  function setActiveWord(idx, shouldScroll = true) {
    if (idx === state.activeWordIdx) return;
    if (state.activeWordIdx >= 0 && state.words[state.activeWordIdx]) {
      state.words[state.activeWordIdx].el.classList.remove("word-active");
    }
    state.activeWordIdx = idx;
    const word = state.words[idx];
    if (!word) return;
    word.el.classList.add("word-active");

    if (word.chIdx !== state.activeChapterIdx) {
      state.activeChapterIdx = word.chIdx;
      const ch = state.chapters[word.chIdx];
      if (ch) {
        updateChapterProgressPill();
        dom.chaptersList.querySelectorAll(".chapter-item").forEach((btn, i) =>
          btn.classList.toggle("active", i === word.chIdx)
        );
      }
    }

    if (shouldScroll && state.autoScroll) {
      scrollWordIntoView(word.el);
    }
  }

  function scrollWordIntoView(wordEl) {
    const container = dom.readerView;
    const cRect = container.getBoundingClientRect();
    const wRect = wordEl.getBoundingClientRect();
    const relTop = state.orientationFallbackLandscape
      ? (cRect.right - wRect.right)
      : (wRect.top - cRect.top);
    const viewH = state.orientationFallbackLandscape ? cRect.width : cRect.height;
    const usableH = Math.max(120, viewH - 140);
    // Keep active word comfortably in the middle third of the viewport
    if (relTop < usableH * 0.22 || relTop > usableH * 0.68) {
      const targetScroll = container.scrollTop + relTop - usableH * 0.36;
      state.programmaticScrollUntil = performance.now() + 650;
      container.scrollTo({ top: Math.max(0, targetScroll), behavior: "smooth" });
    }
  }

  function syncHighlightToTime(timeMs, forceScroll = false) {
    const adjusted = Math.max(0, timeMs + state.settings.syncOffsetMs);
    const idx = findWordIndexAtMs(adjusted);
    if (idx >= 0) setActiveWord(idx, forceScroll || state.autoScroll);
  }

  function tickSync() {
    if (!state.currentBook || dom.audio.paused) {
      state.rafId = null;
      return;
    }
    const nowMs = dom.audio.currentTime * 1000;
    const durMs = (Number.isFinite(dom.audio.duration) && dom.audio.duration > 0)
      ? dom.audio.duration * 1000
      : state.currentBook.duration_ms;

    syncHighlightToTime(nowMs);
    if (!state.isSeeking) {
      updateTimeUI(nowMs, durMs);
    }

    // End-of-chapter sleep check
    if (state.sleepEndOfChapter && state.activeChapterIdx >= 0) {
      const ch = state.chapters[state.activeChapterIdx];
      if (ch && ch.end_ms > 0 && nowMs >= ch.end_ms - 180) {
        dom.audio.pause();
        clearSleepTimer();
        showToast("Sleep timer paused at end of chapter.");
      }
    }

    const perfNow = performance.now();
    if (perfNow - state.lastProgressSave > 5000) {
      state.lastProgressSave = perfNow;
      saveProgress(state.currentBook.id, nowMs, durMs);
    }

    state.rafId = requestAnimationFrame(tickSync);
  }

  function startRafLoop() {
    if (state.rafId === null) {
      state.rafId = requestAnimationFrame(tickSync);
    }
  }

  function stopRafLoop() {
    if (state.rafId !== null) {
      cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
  }

  function updateChapterProgressPill(curMs, durMs) {
    const duration = Number.isFinite(durMs) && durMs > 0
      ? durMs
      : ((Number.isFinite(dom.audio.duration) && dom.audio.duration > 0)
        ? dom.audio.duration * 1000
        : (state.currentBook ? state.currentBook.duration_ms : 0));
    const current = Number.isFinite(curMs)
      ? curMs
      : (dom.audio.currentTime * 1000);
    const pct = duration > 0 ? Math.max(0, Math.min(100, (current / duration) * 100)) : 0;
    dom.currentChapterPill.textContent = `${pct.toFixed(1)}%`;
  }

  function updateTimeUI(curMs, durMs) {
    dom.timeCurrent.textContent = formatTime(curMs);
    const rem = Math.max(0, durMs - curMs);
    dom.timeRemaining.textContent = `\u2212${formatTime(rem)}`;
    dom.timeTotal.textContent = `/ ${formatTime(durMs)}`;
    if (!state.isSeeking && durMs > 0) {
      dom.seekBar.value = String(Math.min(1000, Math.round((curMs / durMs) * 1000)));
    }
    updateChapterProgressPill(curMs, durMs);
  }

  /* Detect manual scrolling to pause auto-scroll cleanly */
  const pauseAutoScrollOnUserAction = () => {
    if (!state.currentBook || dom.audio.paused) return;
    if (performance.now() < state.programmaticScrollUntil) return;
    if (state.autoScroll) {
      state.autoScroll = false;
      dom.btnResumeSync.classList.remove("hidden");
    }
  };
  dom.readerView.addEventListener("wheel", pauseAutoScrollOnUserAction, { passive: true });
  dom.readerView.addEventListener("touchmove", pauseAutoScrollOnUserAction, { passive: true });

  dom.btnResumeSync.addEventListener("click", () => {
    state.autoScroll = true;
    dom.btnResumeSync.classList.add("hidden");
    const w = state.words[state.activeWordIdx];
    if (w) scrollWordIntoView(w.el);
  });

  /* -----------------------------------------------------------------------
   * Audio Events & Controls
   * ----------------------------------------------------------------------- */
  function updatePlayIcon() {
    const playing = !dom.audio.paused && !dom.audio.ended;
    dom.iconPlay.classList.toggle("hidden", playing);
    dom.iconPause.classList.toggle("hidden", !playing);
  }

  dom.audio.addEventListener("loadedmetadata", () => {
    applyPlaybackRate();
  });

  dom.audio.addEventListener("play", () => {
    applyPlaybackRate();
    updatePlayIcon();
    startRafLoop();
    requestWakeLock();
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "playing";
  });

  dom.audio.addEventListener("playing", () => {
    applyPlaybackRate();
    requestWakeLock();
  });

  dom.audio.addEventListener("pause", () => {
    updatePlayIcon();
    stopRafLoop();
    releaseWakeLock();
    if (state.currentBook) {
      saveProgress(state.currentBook.id, dom.audio.currentTime * 1000, state.currentBook.duration_ms);
    }
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
  });

  dom.audio.addEventListener("ended", () => {
    updatePlayIcon();
    stopRafLoop();
    releaseWakeLock();
    if (state.currentBook) {
      saveProgress(state.currentBook.id, state.currentBook.duration_ms, state.currentBook.duration_ms);
    }
  });

  dom.audio.addEventListener("seeked", () => {
    const curMs = dom.audio.currentTime * 1000;
    syncHighlightToTime(curMs, true);
    updateTimeUI(curMs, state.currentBook ? state.currentBook.duration_ms : 0);
  });

  function togglePlayPause() {
    if (!state.currentBook) return;
    if (dom.audio.paused) dom.audio.play().catch((e) => showToast(`Playback blocked: ${e.message}`));
    else dom.audio.pause();
  }

  function seekDelta(sec) {
    if (!state.currentBook) return;
    const dur = dom.audio.duration || state.currentBook.duration_ms / 1000;
    dom.audio.currentTime = Math.max(0, Math.min(dur, dom.audio.currentTime + sec));
  }

  function jumpChapter(delta) {
    if (!state.currentBook || state.chapters.length === 0) return;
    const targetIdx = Math.max(0, Math.min(state.chapters.length - 1, state.activeChapterIdx + delta));
    const ch = state.chapters[targetIdx];
    if (!ch) return;
    dom.audio.currentTime = Math.max(0, ch.start_ms / 1000);
    state.autoScroll = true;
    dom.btnResumeSync.classList.add("hidden");
    syncHighlightToTime(ch.start_ms, true);
  }

  el("btnPlayPause").addEventListener("click", togglePlayPause);
  el("btnSeekBack5m").addEventListener("click", () => seekDelta(-300));
  el("btnSeekBack").addEventListener("click", () => seekDelta(-15));
  el("btnSeekFwd").addEventListener("click", () => seekDelta(30));
  el("btnSeekFwd5m").addEventListener("click", () => seekDelta(300));

  dom.seekBar.addEventListener("input", () => {
    state.isSeeking = true;
    if (!state.currentBook) return;
    const durMs = state.currentBook.duration_ms || dom.audio.duration * 1000;
    const targetMs = (Number(dom.seekBar.value) / 1000) * durMs;
    updateTimeUI(targetMs, durMs);
  });

  dom.seekBar.addEventListener("change", () => {
    state.isSeeking = false;
    if (!state.currentBook) return;
    const durSec = dom.audio.duration || state.currentBook.duration_ms / 1000;
    dom.audio.currentTime = (Number(dom.seekBar.value) / 1000) * durSec;
  });

  dom.speedSelect.addEventListener("change", () => {
    state.settings.playbackRate = Number(dom.speedSelect.value);
    applyPlaybackRate();
    saveSettings(state.settings);
  });

  /* Sleep Timer */
  function clearSleepTimer() {
    clearInterval(state.sleepIntervalId);
    state.sleepIntervalId = null;
    state.sleepTimerEnd = 0;
    state.sleepEndOfChapter = false;
    dom.sleepSelect.value = "0";
    dom.sleepBadge.classList.add("hidden");
  }

  dom.sleepSelect.addEventListener("change", () => {
    clearInterval(state.sleepIntervalId);
    state.sleepEndOfChapter = false;
    const val = dom.sleepSelect.value;
    if (val === "0") {
      clearSleepTimer();
      return;
    }
    if (val === "chapter") {
      state.sleepEndOfChapter = true;
      dom.sleepBadge.textContent = "End Ch.";
      dom.sleepBadge.classList.remove("hidden");
      showToast("Sleep timer set for end of chapter.");
      return;
    }
    const mins = Number(val);
    state.sleepTimerEnd = Date.now() + mins * 60000;
    dom.sleepBadge.classList.remove("hidden");
    const updateBadge = () => {
      const remMs = state.sleepTimerEnd - Date.now();
      if (remMs <= 0) {
        dom.audio.pause();
        clearSleepTimer();
        showToast("Sleep timer paused playback.");
        return;
      }
      dom.sleepBadge.textContent = formatTime(remMs);
    };
    updateBadge();
    state.sleepIntervalId = setInterval(updateBadge, 1000);
    showToast(`Sleep timer set for ${mins} minutes.`);
  });

  /* Media Session API (OS media keys / Android lockscreen) */
  function setupMediaSession() {
    if (!("mediaSession" in navigator) || !state.currentBook) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: state.currentBook.title,
      artist: state.currentBook.voice || "aoEbookToAudiobook v2",
      album: "Synced Audiobook",
      artwork: [{ src: "./icons/icon-512.png", sizes: "512x512", type: "image/png" }]
    });
    navigator.mediaSession.setActionHandler("play", () => dom.audio.play().catch(() => {}));
    navigator.mediaSession.setActionHandler("pause", () => dom.audio.pause());
    navigator.mediaSession.setActionHandler("seekbackward", () => seekDelta(-15));
    navigator.mediaSession.setActionHandler("seekforward", () => seekDelta(30));
    navigator.mediaSession.setActionHandler("previoustrack", () => jumpChapter(-1));
    navigator.mediaSession.setActionHandler("nexttrack", () => jumpChapter(1));
  }

  /* -----------------------------------------------------------------------
   * Drawers: Chapters, Bookmarks, Settings
   * ----------------------------------------------------------------------- */
  function renderChaptersList() {
    dom.chaptersList.innerHTML = "";
    state.chapters.forEach((ch) => {
      const btn = document.createElement("button");
      btn.className = "chapter-item" + (ch.index === state.activeChapterIdx ? " active" : "");
      const dur = Math.max(0, ch.end_ms - ch.start_ms);
      btn.innerHTML = `
        <span class="chapter-item-title">${escapeHtml(ch.title)}</span>
        <span class="chapter-item-meta"><span>Starts ${formatTime(ch.start_ms)}</span><span>${formatTime(dur)}</span></span>
      `;
      btn.addEventListener("click", () => {
        dom.audio.currentTime = Math.max(0, ch.start_ms / 1000);
        state.autoScroll = true;
        dom.btnResumeSync.classList.add("hidden");
        syncHighlightToTime(ch.start_ms, true);
        closeAllDrawers();
      });
      dom.chaptersList.appendChild(btn);
    });
  }

  function renderBookmarksList() {
    dom.bookmarksList.innerHTML = "";
    if (!state.currentBook) return;
    const list = loadBookmarks(state.currentBook.id);
    if (list.length === 0) {
      dom.bookmarksList.innerHTML = `<div class="empty-msg" style="margin:12px 4px;padding:18px;">No bookmarks yet. Tap the bookmark icon or press <kbd>B</kbd>.</div>`;
      return;
    }
    list.forEach((bm, idx) => {
      const row = document.createElement("div");
      row.className = "bookmark-row";
      row.innerHTML = `
        <button class="bookmark-item">
          <span class="chapter-item-title">${escapeHtml(bm.label)}</span>
          <span class="chapter-item-meta"><span>${escapeHtml(bm.chapter || "")}</span><span>${formatTime(bm.timeMs)}</span></span>
        </button>
        <button class="bookmark-del" title="Delete bookmark">&#10005;</button>
      `;
      row.querySelector(".bookmark-item").addEventListener("click", () => {
        dom.audio.currentTime = Math.max(0, bm.timeMs / 1000);
        state.autoScroll = true;
        dom.btnResumeSync.classList.add("hidden");
        syncHighlightToTime(bm.timeMs, true);
        closeAllDrawers();
      });
      row.querySelector(".bookmark-del").addEventListener("click", () => {
        const updated = loadBookmarks(state.currentBook.id);
        updated.splice(idx, 1);
        saveBookmarks(state.currentBook.id, updated);
        renderBookmarksList();
      });
      dom.bookmarksList.appendChild(row);
    });
  }

  function addBookmark() {
    if (!state.currentBook) return;
    const timeMs = Math.round(dom.audio.currentTime * 1000);
    const wi = Math.max(0, state.activeWordIdx);
    const snippet = state.words.slice(wi, wi + 7).map((w) => w.text).join(" ");
    const ch = state.chapters[state.activeChapterIdx];
    const list = loadBookmarks(state.currentBook.id);
    list.unshift({
      timeMs,
      chapter: ch ? ch.title : "",
      label: snippet ? `\u201c${snippet}\u2026\u201d` : `Bookmark at ${formatTime(timeMs)}`
    });
    saveBookmarks(state.currentBook.id, list.slice(0, 100));
    renderBookmarksList();
    showToast(`Bookmarked at ${formatTime(timeMs)}`);
  }

  function closeAllDrawers() {
    dom.chaptersDrawer.classList.add("hidden");
    dom.settingsDrawer.classList.add("hidden");
    dom.drawerBackdrop.classList.add("hidden");
  }

  function openChaptersDrawer() {
    dom.settingsDrawer.classList.add("hidden");
    dom.chaptersDrawer.classList.remove("hidden");
    dom.drawerBackdrop.classList.remove("hidden");
  }

  function openSettingsDrawer() {
    dom.chaptersDrawer.classList.add("hidden");
    dom.settingsDrawer.classList.remove("hidden");
    dom.drawerBackdrop.classList.remove("hidden");
  }

  dom.btnToggleChapters.addEventListener("click", () => {
    if (dom.chaptersDrawer.classList.contains("hidden")) openChaptersDrawer();
    else closeAllDrawers();
  });
  el("btnToggleSettings").addEventListener("click", () => {
    if (dom.settingsDrawer.classList.contains("hidden")) openSettingsDrawer();
    else closeAllDrawers();
  });
  el("btnCloseChapters").addEventListener("click", closeAllDrawers);
  el("btnCloseSettings").addEventListener("click", closeAllDrawers);
  dom.drawerBackdrop.addEventListener("click", closeAllDrawers);
  el("btnOpenLibrary").addEventListener("click", showLibraryView);
  el("btnAddBookmark").addEventListener("click", addBookmark);
  if (dom.btnToggleFullscreen) {
    dom.btnToggleFullscreen.addEventListener("click", toggleFullscreen);
  }
  if (dom.btnToggleOrientation) {
    dom.btnToggleOrientation.addEventListener("click", toggleOrientation);
  }

  dom.tabChapters.addEventListener("click", () => {
    dom.tabChapters.classList.add("active");
    dom.tabBookmarks.classList.remove("active");
    dom.chaptersList.classList.remove("hidden");
    dom.bookmarksList.classList.add("hidden");
  });
  dom.tabBookmarks.addEventListener("click", () => {
    dom.tabBookmarks.classList.add("active");
    dom.tabChapters.classList.remove("active");
    dom.bookmarksList.classList.remove("hidden");
    dom.chaptersList.classList.add("hidden");
    renderBookmarksList();
  });

  /* -----------------------------------------------------------------------
   * In-Book Search
   * ----------------------------------------------------------------------- */
  function clearSearchHighlights() {
    state.searchHits.forEach((idx) => {
      const w = state.words[idx];
      if (w) w.el.classList.remove("search-hit", "search-current");
    });
    state.searchHits = [];
    state.searchPos = -1;
    dom.searchCount.textContent = "0 / 0";
  }

  function runSearch(query) {
    clearSearchHighlights();
    const q = query.trim().toLowerCase();
    if (!q || q.length < 2) return;
    for (let i = 0; i < state.words.length; i++) {
      if (state.words[i].norm.includes(q)) {
        state.searchHits.push(i);
        state.words[i].el.classList.add("search-hit");
      }
    }
    if (state.searchHits.length > 0) {
      jumpToSearchHit(0);
    } else {
      dom.searchCount.textContent = "0 / 0";
    }
  }

  function jumpToSearchHit(pos) {
    if (state.searchHits.length === 0) return;
    if (state.searchPos >= 0) {
      const prev = state.words[state.searchHits[state.searchPos]];
      if (prev) prev.el.classList.remove("search-current");
    }
    state.searchPos = ((pos % state.searchHits.length) + state.searchHits.length) % state.searchHits.length;
    const wi = state.searchHits[state.searchPos];
    const word = state.words[wi];
    dom.searchCount.textContent = `${state.searchPos + 1} / ${state.searchHits.length}`;
    if (word) {
      word.el.classList.add("search-current");
      state.programmaticScrollUntil = performance.now() + 600;
      word.el.scrollIntoView({ behavior: "smooth", block: "center" });
      dom.audio.currentTime = Math.max(0, (word.s - state.settings.syncOffsetMs) / 1000);
      setActiveWord(wi, false);
    }
  }

  function openSearch() {
    if (!state.currentBook) return;
    dom.searchBar.classList.remove("hidden");
    dom.searchInput.focus();
    dom.searchInput.select();
  }

  function closeSearch() {
    dom.searchBar.classList.add("hidden");
    clearSearchHighlights();
    dom.searchInput.value = "";
  }

  dom.btnToggleSearch.addEventListener("click", () => {
    if (dom.searchBar.classList.contains("hidden")) openSearch();
    else closeSearch();
  });
  el("btnCloseSearch").addEventListener("click", closeSearch);
  el("btnSearchPrev").addEventListener("click", () => jumpToSearchHit(state.searchPos - 1));
  el("btnSearchNext").addEventListener("click", () => jumpToSearchHit(state.searchPos + 1));

  let searchDebounce = null;
  dom.searchInput.addEventListener("input", () => {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => runSearch(dom.searchInput.value), 160);
  });
  dom.searchInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      jumpToSearchHit(state.searchPos + (ev.shiftKey ? -1 : 1));
    } else if (ev.key === "Escape") {
      closeSearch();
    }
  });

  /* -----------------------------------------------------------------------
   * Settings Controls
   * ----------------------------------------------------------------------- */
  document.querySelectorAll("[data-theme-opt]").forEach((btn) =>
    btn.addEventListener("click", () => {
      state.settings.theme = btn.dataset.themeOpt;
      applySettings();
    })
  );
  document.querySelectorAll("[data-font-opt]").forEach((btn) =>
    btn.addEventListener("click", () => {
      state.settings.fontFamily = btn.dataset.fontOpt;
      applySettings();
    })
  );
  document.querySelectorAll("[data-hl-opt]").forEach((btn) =>
    btn.addEventListener("click", () => {
      state.settings.highlightStyle = btn.dataset.hlOpt;
      applySettings();
    })
  );
  document.querySelectorAll("[data-wakelock-opt]").forEach((btn) =>
    btn.addEventListener("click", () => {
      state.settings.keepScreenOn = btn.dataset.wakelockOpt === "on";
      applySettings();
      showToast(state.settings.keepScreenOn ? "Keep Screen On enabled." : "Keep Screen On disabled.");
    })
  );

  el("fontSizeSlider").addEventListener("input", (ev) => {
    state.settings.fontSize = Number(ev.target.value);
    applySettings();
  });
  el("lineHeightSlider").addEventListener("input", (ev) => {
    state.settings.lineHeight = Number(ev.target.value);
    applySettings();
  });
  el("maxWidthSlider").addEventListener("input", (ev) => {
    state.settings.maxWidth = Number(ev.target.value);
    applySettings();
  });
  el("syncOffsetSlider").addEventListener("input", (ev) => {
    state.settings.syncOffsetMs = Number(ev.target.value);
    applySettings();
  });
  el("btnResetOffset").addEventListener("click", () => {
    state.settings.syncOffsetMs = 0;
    applySettings();
  });

  /* File Picker & Drag-and-Drop */
  el("btnPickFolder").addEventListener("click", () => dom.folderInput.click());
  el("btnRefreshServer").addEventListener("click", refreshLibrary);
  dom.folderInput.addEventListener("change", (ev) => {
    importFileList(ev.target.files);
    ev.target.value = "";
  });

  ["dragenter", "dragover"].forEach((name) => {
    dom.libraryView.addEventListener(name, (ev) => {
      ev.preventDefault();
      dom.libraryView.classList.add("dragover");
    });
  });
  dom.libraryView.addEventListener("dragleave", (ev) => {
    if (!dom.libraryView.contains(ev.relatedTarget)) {
      dom.libraryView.classList.remove("dragover");
    }
  });
  dom.libraryView.addEventListener("drop", (ev) => {
    ev.preventDefault();
    dom.libraryView.classList.remove("dragover");
    if (ev.dataTransfer && ev.dataTransfer.files) {
      importFileList(ev.dataTransfer.files);
    }
  });

  /* Global Keyboard Shortcuts */
  document.addEventListener("keydown", (ev) => {
    const tag = (ev.target && ev.target.tagName) || "";
    const inInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";

    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "f" && state.currentBook) {
      ev.preventDefault();
      openSearch();
      return;
    }
    if (ev.key === "Escape") {
      if (!dom.searchBar.classList.contains("hidden")) closeSearch();
      else closeAllDrawers();
      return;
    }
    if (inInput || !state.currentBook) return;

    if (ev.code === "Space") {
      ev.preventDefault();
      togglePlayPause();
    } else if (ev.key === "ArrowLeft") {
      ev.preventDefault();
      seekDelta(-15);
    } else if (ev.key === "ArrowRight") {
      ev.preventDefault();
      seekDelta(30);
    } else if (ev.key === "[") {
      jumpChapter(-1);
    } else if (ev.key === "]") {
      jumpChapter(1);
    } else if (ev.key.toLowerCase() === "b") {
      addBookmark();
    } else if (ev.key.toLowerCase() === "c") {
      if (dom.chaptersDrawer.classList.contains("hidden")) openChaptersDrawer();
      else closeAllDrawers();
    } else if (ev.key.toLowerCase() === "f") {
      toggleFullscreen();
    }
  });

  /* Service Worker Registration */
  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" }).catch(() => {});
    });
  }

  /* Init */
  applySettings();
  updateFullscreenUI();
  updateOrientationUI();
  checkStoragePersistence();
  refreshLibrary();
})();
