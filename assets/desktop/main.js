(function () {
  const Apps = window.DesktopApps;
  const Terminal = window.DesktopTerminal;
  const WORKSPACE_COUNT = 9;
  const MIN_WINDOW_WIDTH = 180;
  const MIN_WINDOW_HEIGHT = 120;
  const TOAST_TICK_MS = 200;
  const DESKTOP_STORAGE_KEY = "tozz-desktop:v1";
  const SAVE_DEBOUNCE_MS = 200;
  const MAX_PERSISTED_TERMINAL_LINES = 200;
  const SITE_HOST_ALIASES = new Set(["moe.st", "www.moe.st", "tsuki.su", "www.tsuki.su"]);
  const ALLOWED_URL_PROTOCOLS = new Set(["http:", "https:", "file:"]);

  let core = null;
  let view = null;
  const windows = new Map();
  const elements = {};
  const windowElements = new Map();
  const stripScrollbarElements = new Map();
  const splitHandleElements = new Map();
  const splitHandleStates = new Map();
  const lastFocusedOrder = new Map();
  const lastStripOffsets = new Map();
  const trappedSameOriginDocs = new WeakSet();
  let lastActiveWindowId = null;
  let focusClock = 0;
  let stripHintShown = false;
  let splitDrag = null;
  let shieldTimer = 0;
  let rofiOpen = false;
  let rofiMode = "launch";
  let rofiTargetWindowId = null;
  let idCounter = 0;
  let bootReady = false;
  let saveTimer = 0;

  function initElements() {
    document.documentElement.classList.add("js-booted");
    elements.workspaceBar = document.getElementById("workspaceBar");
    elements.windowTitle = document.getElementById("windowTitle");
    elements.appsButton = document.getElementById("appsButton");
    elements.helpButton = document.getElementById("helpButton");
    elements.splitMode = document.getElementById("splitMode");
    elements.stripStatus = document.getElementById("stripStatus");
    elements.networkStatus = document.getElementById("networkStatus");
    elements.batteryStatus = document.getElementById("batteryStatus");
    elements.clock = document.getElementById("clock");
    elements.desktop = document.getElementById("desktop");
    elements.emptyState = document.getElementById("emptyState");
    elements.windowsLayer = document.getElementById("windowsLayer");
    elements.splitHandles = document.getElementById("splitHandles");
    elements.stripScrollbars = document.getElementById("stripScrollbars");
    elements.interactionShield = document.getElementById("interactionShield");
    elements.rofiOverlay = document.getElementById("rofiOverlay");
    elements.rofiInput = document.getElementById("rofiInput");
    elements.rofiList = document.getElementById("rofiList");
    elements.rofiHint = document.getElementById("rofiHint");
    elements.toastRegion = document.getElementById("toastRegion");
  }

  async function boot() {
    initElements();
    try {
      core = await window.TozzWm.load();
    } catch (error) {
      document.documentElement.classList.remove("js-booted");
      elements.windowTitle.textContent = "tozz-wm unavailable";
      console.error("tozz-wm wasm failed to load", error);
      return;
    }
    core.init({ workspaces: WORKSPACE_COUNT, viewport: viewportPayload() });
    core.rofiSetCatalog(Apps.APP_REGISTRY.map((app) => ({
      id: app.id,
      label: app.title,
      keywords: app.aliases || [],
      payload: app.id,
    })));
    bindEvents();
    startSystemStatus();
    setInterval(expireToasts, TOAST_TICK_MS);
    const restored = restoreDesktop();
    if (!restored) {
      launchApp(Apps.getApp(Apps.DEFAULT_APP_ID), { intent: "open", placement: "split", silent: true });
    }
    render();
    openDeepLink();
    bootReady = true;
    scheduleSaveDesktop();
    window.addEventListener("pagehide", saveDesktopNow);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") saveDesktopNow();
    });
  }

  function restoreDesktop() {
    let data;
    try {
      const raw = localStorage.getItem(DESKTOP_STORAGE_KEY);
      if (!raw) return false;
      data = JSON.parse(raw);
    } catch (error) {
      clearDesktopStorage();
      return false;
    }
    if (!data || data.version !== 1 || !data.snapshot || !Array.isArray(data.windows)) {
      clearDesktopStorage();
      return false;
    }
    const records = new Map();
    for (const item of data.windows) {
      if (!item || typeof item.window_id !== "string" || !item.window_id) continue;
      const payload = normalizeStoredWindow(item);
      if (payload) records.set(item.window_id, payload);
    }
    try {
      const result = core.restore({
        viewport: viewportPayload(),
        snapshot: data.snapshot,
        windows: [...records.entries()].map(([windowId, payload]) => ({
          window_id: windowId,
          title: payload.title,
        })),
      });
      windows.clear();
      lastFocusedOrder.clear();
      lastActiveWindowId = null;
      for (const windowId of result.windowIds || []) {
        const payload = records.get(windowId);
        if (payload) windows.set(windowId, payload);
      }
      if (windows.size !== (result.windowIds || []).length) {
        throw new Error("restored window payloads are incomplete");
      }
      return true;
    } catch (error) {
      console.warn("tozz-wm desktop restore rejected", error);
      clearDesktopStorage();
      windows.clear();
      lastFocusedOrder.clear();
      lastActiveWindowId = null;
      try {
        core.init({ workspaces: WORKSPACE_COUNT, viewport: viewportPayload() });
        core.rofiSetCatalog(Apps.APP_REGISTRY.map((app) => ({
          id: app.id,
          label: app.title,
          keywords: app.aliases || [],
          payload: app.id,
        })));
      } catch (resetError) {
        console.error("tozz-wm reset after failed restore failed", resetError);
      }
      return false;
    }
  }

  function normalizeStoredWindow(item) {
    if (typeof item.appId !== "string" || typeof item.title !== "string") return null;
    const rawIframeUrl = typeof item.iframeUrl === "string" ? item.iframeUrl : "";
    const iframeUrl = sanitizeStoredUrl(rawIframeUrl);
    if (rawIframeUrl.trim() && !iframeUrl) return null;
    return {
      title: item.title,
      appId: item.appId,
      appType: typeof item.appType === "string" ? item.appType : "browser",
      icon: typeof item.icon === "string" ? item.icon : "AP",
      iframeUrl,
      externalUrl: "",
      terminalLines: Array.isArray(item.terminalLines) ? item.terminalLines.filter((line) => line && typeof line === "object") : [],
      terminalCwd: typeof item.terminalCwd === "string" ? item.terminalCwd : "/",
      terminalRevision: 0,
    };
  }

  function isAllowedUrlObject(url) {
    return Boolean(url && ALLOWED_URL_PROTOCOLS.has(url.protocol));
  }

  function parseAllowedUrl(rawUrl, baseUrl) {
    if (rawUrl === null || rawUrl === undefined) return null;
    const value = String(rawUrl).trim();
    if (!value) return null;
    try {
      const parsed = new URL(value, baseUrl || window.location.href);
      return isAllowedUrlObject(parsed) ? parsed : null;
    } catch (error) {
      return null;
    }
  }

  function sanitizeStoredUrl(rawUrl) {
    if (typeof rawUrl !== "string" || !rawUrl) return "";
    const parsed = parseAllowedUrl(rawUrl, window.location.href);
    return parsed ? parsed.href : "";
  }

  function serializeWindowPayload(windowId, payload) {
    return {
      window_id: windowId,
      title: payload.title,
      appId: payload.appId,
      appType: payload.appType,
      icon: payload.icon,
      iframeUrl: payload.iframeUrl || "",
      terminalCwd: payload.terminalCwd || "/",
      terminalLines: Array.isArray(payload.terminalLines)
        ? payload.terminalLines.slice(-MAX_PERSISTED_TERMINAL_LINES)
        : [],
    };
  }

  function scheduleSaveDesktop() {
    if (!bootReady || !core) return;
    clearTimeout(saveTimer);
    saveTimer = window.setTimeout(saveDesktopNow, SAVE_DEBOUNCE_MS);
  }

  function saveDesktopNow() {
    if (!bootReady || !core) return;
    clearTimeout(saveTimer);
    try {
      const snapshot = core.snapshot();
      const records = [...windows.entries()].map(([windowId, payload]) => serializeWindowPayload(windowId, payload));
      localStorage.setItem(DESKTOP_STORAGE_KEY, JSON.stringify({
        version: 1,
        snapshot,
        windows: records,
      }));
    } catch (error) {
      console.warn("tozz-wm desktop snapshot failed", error);
    }
  }

  function clearDesktopStorage() {
    try {
      localStorage.removeItem(DESKTOP_STORAGE_KEY);
    } catch (error) {
      // Storage may be unavailable in private contexts.
    }
  }

  function openDeepLink() {
    const params = new URLSearchParams(window.location.search);
    const app = Apps.APP_REGISTRY.find((item) => item.id === params.get("app"));
    if (!app || app.kind !== "iframe") return;
    const path = params.get("path") || "";
    const validPath = /^\/(?!\/)[\w\-./%~]*$/.test(path);
    const iframeUrl = validPath ? new URL(path, window.location.href).href : app.iframeUrl;
    const existing = app.reuseOnActivate !== false ? findReusableAppWindow(app) : null;
    if (existing) {
      let navigated = true;
      if (validPath) navigated = navigateWindow(existing.id, iframeUrl);
      if (navigated) {
        focusWorkspaceWindow(existing.workspace, existing.id);
        return;
      }
    }
    launchApp({ ...app, iframeUrl }, { intent: "open", placement: "split", silent: true });
  }

  function bindEvents() {
    window.addEventListener("keydown", handleGlobalKeydown, true);
    window.addEventListener("resize", syncViewport);
    window.addEventListener("online", updateNetworkStatus);
    window.addEventListener("offline", updateNetworkStatus);
    window.addEventListener("pointermove", handleSplitPointerMove, { passive: false });
    window.addEventListener("pointerup", handleSplitPointerUp);
    window.addEventListener("pointercancel", handleSplitPointerUp);
    window.addEventListener("blur", handleWindowBlur);

    elements.workspaceBar.addEventListener("click", (event) => {
      const button = event.target.closest("[data-workspace]");
      if (!button) return;
      switchWorkspace(Number(button.dataset.workspace));
    });

    elements.appsButton.addEventListener("click", () => openRofi("launch"));
    elements.helpButton.addEventListener("click", openHelpTerminal);

    elements.windowsLayer.addEventListener("mousedown", (event) => {
      if (event.target.closest("[data-action]")) return;
      const frame = event.target.closest(".window-frame");
      if (!frame) return;
      focusWindow(frame.dataset.windowId);
    });

    elements.windowsLayer.addEventListener("click", handleWindowClick);
    elements.windowsLayer.addEventListener("submit", handleWindowSubmit);
    elements.windowsLayer.addEventListener("keydown", handleTerminalKeydown);
    elements.windowsLayer.addEventListener("wheel", handleStripWheel, { passive: false });

    if (elements.stripScrollbars) {
      elements.stripScrollbars.addEventListener("input", (event) => {
        const input = event.target.closest ? event.target.closest("input[data-strip-id]") : null;
        if (!input || !core) return;
        try {
          core.setStripScroll(input.dataset.stripId, Number(input.value));
        } catch (error) {
          return;
        }
        render();
      });
    }

    elements.rofiOverlay.addEventListener("mousedown", (event) => {
      if (event.target === elements.rofiOverlay) closeRofi();
    });

    elements.rofiInput.addEventListener("input", rofiQueryChanged);
    elements.rofiInput.addEventListener("keydown", handleRofiKeydown);

    elements.rofiList.addEventListener("click", (event) => {
      const row = event.target.closest("[data-rofi-index]");
      if (!row) return;
      core.rofiSelectIndex(Number(row.dataset.rofiIndex));
      chooseRofiSelection({ newInstance: event.ctrlKey || event.metaKey || event.shiftKey });
    });
  }

  function generateId(prefix) {
    idCounter += 1;
    return `${prefix}-${Date.now().toString(36)}-${idCounter.toString(36)}`;
  }

  function isMobileLayout() {
    return window.matchMedia("(max-width: 760px)").matches;
  }

  function getDesktopRect() {
    return {
      x: 0,
      y: 0,
      width: Math.max(1, elements.desktop.clientWidth || window.innerWidth),
      height: Math.max(1, elements.desktop.clientHeight || window.innerHeight - 32),
    };
  }

  function viewportPayload() {
    const rect = getDesktopRect();
    return {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      min_width: MIN_WINDOW_WIDTH,
      min_height: MIN_WINDOW_HEIGHT,
      mode: isMobileLayout() ? "single" : "tiling",
    };
  }

  function syncViewport() {
    if (!core) return;
    try {
      core.setViewport(viewportPayload());
    } catch (error) {
      console.error("tozz-wm setViewport failed", error);
    }
    render();
  }

  // ---- 系统状态栏（宿主时钟/网络/电池；布局与工作区来自 Polybar） ----

  function startSystemStatus() {
    updateClock();
    setInterval(updateClock, 1000);
    updateNetworkStatus();
    setupBatteryStatus();
  }

  function updateClock() {
    const now = new Date();
    const value = [
      now.getFullYear(),
      pad(now.getMonth() + 1),
      pad(now.getDate()),
    ].join("-") + " " + [
      pad(now.getHours()),
      pad(now.getMinutes()),
      pad(now.getSeconds()),
    ].join(":");
    elements.clock.textContent = value;
    elements.clock.dateTime = now.toISOString();
  }

  function pad(value) {
    return String(value).padStart(2, "0");
  }

  function updateNetworkStatus() {
    const online = navigator.onLine;
    elements.networkStatus.textContent = online ? "Online" : "Offline";
    elements.networkStatus.classList.toggle("is-offline", !online);
  }

  function setupBatteryStatus() {
    if (!("getBattery" in navigator)) {
      elements.batteryStatus.textContent = "Battery --";
      return;
    }

    navigator.getBattery().then((battery) => {
      const renderBattery = () => {
        const level = Math.round(battery.level * 100);
        elements.batteryStatus.textContent = `${battery.charging ? "Charging" : "Battery"} ${level}%`;
        elements.batteryStatus.classList.toggle("is-warn", !battery.charging && level <= 20);
      };
      renderBattery();
      battery.addEventListener("levelchange", renderBattery);
      battery.addEventListener("chargingchange", renderBattery);
    }).catch(() => {
      elements.batteryStatus.textContent = "Battery --";
    });
  }

  // ---- 宿主输入（按键/点击；窗口状态由 tozz-wm 裁决） ----

  function activeWindowId() {
    return view ? view.active_window : null;
  }

  function shortcutCode(event) {
    if (event.code) return event.code;
    const key = String(event.key || "");
    if (/^[1-9]$/.test(key)) return `Digit${key}`;
    if (key === ",") return "Comma";
    if (key === ".") return "Period";
    if (/^[a-z]$/i.test(key)) return `Key${key.toUpperCase()}`;
    return key;
  }

  function workspaceFromCode(code) {
    const match = /^(?:Digit|Numpad)([1-9])$/.exec(code || "");
    return match ? Number(match[1]) : 0;
  }

  function handleWindowBlur() {
    if (splitDrag) finishSplitDrag();
    window.setTimeout(() => {
      if (!document.hasFocus()) {
        if (!rofiOpen) activateShield(700);
        return;
      }
      const active = document.activeElement;
      if (active && active.tagName === "IFRAME") {
        const frame = active.closest(".window-frame");
        const windowId = frame ? frame.dataset.windowId : "";
        if (windowId && windowId !== activeWindowId()) focusWindow(windowId);
      }
    }, 0);
  }

  function handleGlobalKeydown(event) {
    if (rofiOpen) {
      if (event.key === "Escape") {
        event.preventDefault();
        closeRofi();
      }
      return;
    }

    if (!event.altKey) return;
    const code = shortcutCode(event);
    const workspaceNumber = workspaceFromCode(code);

    if (workspaceNumber) {
      event.preventDefault();
      event.stopPropagation();
      if (event.shiftKey) {
        moveActiveWindowToWorkspace(workspaceNumber);
      } else {
        switchWorkspace(workspaceNumber);
      }
      activateShield();
      return;
    }

    if (!event.shiftKey) return;

    const handled = {
      Enter: () => launchApp(Apps.getApp("terminal"), { intent: "open", placement: "split" }),
      KeyF: () => openRofi("launch"),
      KeyT: () => openRofi("tab"),
      KeyS: () => openRofi("strip"),
      KeyQ: () => killWindow(activeWindowId()),
      KeyG: () => setSplitDirection("horizontal"),
      KeyV: () => setSplitDirection("vertical"),
      KeyH: () => focusByDirection("left"),
      KeyL: () => focusByDirection("right"),
      KeyJ: () => focusByDirection("down"),
      KeyK: () => focusByDirection("up"),
      Comma: () => cycleActiveTab(-1),
      Period: () => cycleActiveTab(1),
    }[code];

    if (!handled) return;
    event.preventDefault();
    event.stopPropagation();
    handled();
    activateShield();
  }

  function handleRofiKeydown(event) {
    const code = event.code || event.key;
    if (code === "ArrowDown") {
      event.preventDefault();
      moveRofiCursor(1);
    } else if (code === "ArrowUp") {
      event.preventDefault();
      moveRofiCursor(-1);
    } else if (code === "Enter") {
      event.preventDefault();
      chooseRofiSelection({ newInstance: event.ctrlKey || event.metaKey });
    } else if (code === "Escape") {
      event.preventDefault();
      closeRofi();
    }
  }

  function handleWindowClick(event) {
    const actionElement = event.target.closest("[data-action]");
    if (!actionElement) return;

    const action = actionElement.dataset.action;
    const frame = event.target.closest(".window-frame");
    const windowId = frame ? frame.dataset.windowId : "";

    if (action === "close-window") {
      event.preventDefault();
      killWindow(windowId);
    } else if (action === "focus-tab") {
      event.preventDefault();
      focusWindow(actionElement.dataset.windowId);
    } else if (action === "open-tab") {
      event.preventDefault();
      openRofi("tab", actionElement.dataset.windowId || windowId);
    } else if (action === "open-strip") {
      event.preventDefault();
      openRofi("strip", actionElement.dataset.windowId || windowId);
    } else if (action === "launch-app") {
      event.preventDefault();
      launchApp(Apps.getApp(actionElement.dataset.appId));
    }
  }

  function handleWindowSubmit(event) {
    const form = event.target.closest("form[data-action]");
    if (!form) return;
    event.preventDefault();
    if (form.dataset.action === "terminal-form") {
      const frame = form.closest(".window-frame");
      const input = form.querySelector(".terminal-input");
      if (!frame || !input) return;
      const command = input.value;
      input.value = "";
      Terminal.execute(terminalContext, frame.dataset.windowId, command);
    }
  }

  async function handleTerminalKeydown(event) {
    if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const input = event.target.closest ? event.target.closest(".terminal-input") : null;
    if (!input) return;
    event.preventDefault();
    const frame = input.closest(".window-frame");
    const windowId = frame ? frame.dataset.windowId : "";
    if (!windowId) return;
    const result = await Terminal.complete(terminalContext, windowId, input.value);
    if (!result) return;
    if (typeof result.value === "string" && input.isConnected) input.value = result.value;
    if (result.lines) appendTerminalLines(windowId, result.lines);
  }

  // ---- 应用生命周期（业务载荷在宿主；窗口树/焦点/最小尺寸在 tozz-wm） ----

  function createWindowPayload(app) {
    return {
      title: app.title,
      appId: app.id,
      appType: app.appType,
      icon: app.icon,
      iframeUrl: app.iframeUrl || "",
      externalUrl: app.externalUrl || "",
      terminalLines: app.kind === "terminal" ? Terminal.initialLines() : [],
      terminalCwd: "/",
      terminalRevision: 0,
    };
  }

  function stripColumnWidth() {
    const rect = getDesktopRect();
    return Math.round(Math.max(260, Math.min(420, rect.width * 0.34)));
  }

  function findReusableAppWindow(app) {
    let windowIds = [];
    try {
      windowIds = core.windowsForApp(app.appType, app.id) || [];
    } catch (error) {
      windowIds = [];
    }
    const candidates = [];
    for (const windowId of windowIds) {
      if (!windows.has(windowId)) continue;
      let info = null;
      try {
        info = core.findWindow(windowId);
      } catch (error) {
        info = null;
      }
      if (!info || !info.found) continue;
      candidates.push({
        id: windowId,
        workspace: info.workspace,
        order: lastFocusedOrder.get(windowId) || 0,
      });
    }
    if (!candidates.length) return null;
    const currentWorkspace = view ? view.current_workspace : null;
    const inCurrent = candidates.filter((candidate) => candidate.workspace === currentWorkspace);
    const pool = inCurrent.length ? inCurrent : candidates;
    pool.sort((a, b) => b.order - a.order);
    return pool[0];
  }

  function launchApp(app, options) {
    const settings = options || {};
    if (!app) return null;
    const placement = settings.placement === "tab" || settings.placement === "strip" ? settings.placement : "split";
    const intent = settings.intent === "open" ? "open" : "activate";
    const target = settings.target || activeWindowId();

    if (app.kind === "external") {
      window.open(app.externalUrl, "_blank", "noopener");
      if (!settings.silent) showToast(`${app.title} opened externally`);
      return null;
    }

    if (placement !== "split") {
      if (isMobileLayout()) {
        showToast("Available on desktop layout", "alert");
        return null;
      }
      if (!target) {
        showToast("No active window", "alert");
        return null;
      }
    }

    if (placement === "split" && intent === "activate" && app.reuseOnActivate !== false) {
      const existing = findReusableAppWindow(app);
      if (existing) {
        focusWorkspaceWindow(existing.workspace, existing.id);
        if (!settings.silent) showToast(`${app.title} focused`);
        return existing.id;
      }
    }

    let windowId;
    try {
      if (placement === "tab") {
        windowId = core.openTab({
          target,
          title: app.title,
          appType: app.appType,
          appId: app.id,
        });
      } else if (placement === "strip") {
        windowId = core.openStripWindow({
          target,
          title: app.title,
          appType: app.appType,
          appId: app.id,
          columnWidth: stripColumnWidth(),
          share: true,
        });
      } else {
        windowId = core.openWindow({ title: app.title, appType: app.appType, appId: app.id });
      }
    } catch (error) {
      if (error.code === "screen_space") {
        showToast("Screen space insufficient", "alert");
        return null;
      }
      if (error.code === "window_not_found" || error.code === "window_not_visible") {
        showToast("No active window", "alert");
        return null;
      }
      console.error("tozz-wm open failed", error);
      return null;
    }
    windows.set(windowId, createWindowPayload(app));
    render();
    return windowId;
  }

  function spawnCustomUrl(rawUrl, placement, target) {
    const url = normalizeUserUrl(rawUrl);
    if (!url) return;
    const parsed = parseAllowedUrl(url, window.location.href);
    if (!parsed) {
      showToast("Unsupported URL scheme", "alert");
      return;
    }
    const targetPlacement = placement === "tab" || placement === "strip" ? placement : "split";
    launchApp({
      id: `url-${generateId("custom")}`,
      title: parsed.hostname || parsed.pathname || "Browser",
      appType: "browser",
      aliases: [parsed.href],
      reuseOnActivate: false,
      icon: "URL",
      kind: "iframe",
      iframeUrl: parsed.href,
    }, { intent: "open", placement: targetPlacement, target });
  }

  function killWindow(windowId) {
    if (!windowId) return;
    let closed = false;
    try {
      closed = core.closeWindow(windowId);
    } catch (error) {
      closed = false;
    }
    if (!closed) return;
    windows.delete(windowId);
    lastFocusedOrder.delete(windowId);
    render();
  }

  function focusWindow(windowId, options) {
    if (!windowId) return;
    let focused = false;
    try {
      focused = core.focusWindow(windowId);
    } catch (error) {
      if (error.code === "screen_space") showToast("Screen space insufficient", "alert");
      focused = false;
    }
    if (!focused) return;
    if (!options || options.renderNow !== false) render();
  }

  function focusWorkspaceWindow(workspace, windowId) {
    try {
      core.focusWorkspaceWindow(workspace, windowId);
    } catch (error) {
      if (error.code === "screen_space") showToast("Screen space insufficient", "alert");
      return;
    }
    render();
    activateShield();
  }

  function switchWorkspace(workspace) {
    if (!Number.isInteger(workspace) || workspace < 1 || workspace > WORKSPACE_COUNT) return;
    if (view && view.current_workspace === workspace) return;
    try {
      core.switchWorkspace(workspace);
    } catch (error) {
      return;
    }
    render();
    activateShield();
  }

  function moveActiveWindowToWorkspace(targetWorkspace) {
    if (!view || !view.active_window) return;
    if (!Number.isInteger(targetWorkspace) || targetWorkspace < 1 || targetWorkspace > WORKSPACE_COUNT) return;
    if (targetWorkspace === view.current_workspace) return;
    try {
      core.moveActiveWindowToWorkspace(targetWorkspace);
    } catch (error) {
      if (error.code === "screen_space") showToast("Screen space insufficient", "alert");
      return;
    }
    render();
  }

  function setSplitDirection(direction) {
    const axis = core.setSplitAxis(direction);
    elements.splitMode.textContent = axis;
    showToast(direction === "horizontal" ? "Horizontal split" : "Vertical split");
  }

  function focusByDirection(direction) {
    let neighbor = null;
    try {
      neighbor = core.focusByDirection(direction);
    } catch (error) {
      neighbor = null;
    }
    if (!neighbor) return;
    render();
  }

  function cycleActiveTab(delta) {
    const active = activeWindowId();
    if (!active) return;
    let list = null;
    try {
      list = core.tabList(active);
    } catch (error) {
      list = null;
    }
    if (!list || !Array.isArray(list.entries) || list.entries.length < 2) return;
    let windowId = null;
    try {
      windowId = core.cycleTab(delta);
    } catch (error) {
      windowId = null;
    }
    if (!windowId) {
      showToast("Screen space insufficient", "alert");
      return;
    }
    render();
    activateShield();
  }

  function handleStripWheel(event) {
    if (!event.shiftKey || !core) return;
    const frame = event.target.closest ? event.target.closest(".window-frame") : null;
    if (!frame || !frame.dataset.stripIds) return;
    const stripIds = frame.dataset.stripIds.split(",").filter(Boolean);
    if (!stripIds.length) return;
    event.preventDefault();
    const rawDelta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    const delta = event.deltaMode === 1 ? rawDelta * 16 : rawDelta;
    try {
      core.scrollStrip(stripIds[stripIds.length - 1], delta);
    } catch (error) {
      return;
    }
    render();
  }

  function navigateWindow(windowId, rawUrl) {
    const node = windows.get(windowId);
    if (!node || !node.iframeUrl) return false;

    let targetUrl;
    try {
      const parsed = parseAllowedUrl(normalizeUserUrl(rawUrl), node.iframeUrl);
      if (!parsed) {
        showToast("Unsupported URL scheme", "alert");
        return false;
      }
      targetUrl = normalizeNestedTargetUrl(parsed, node.iframeUrl);
      if (!isAllowedUrlObject(targetUrl)) {
        showToast("Unsupported URL scheme", "alert");
        return false;
      }
    } catch (error) {
      showToast("Invalid URL", "alert");
      return false;
    }

    const currentUrl = parseAllowedUrl(node.iframeUrl, window.location.href);
    if (!currentUrl || !isSameDomain(currentUrl, targetUrl)) {
      showToast("Cross-origin nesting is not allowed", "alert");
      return false;
    }

    windows.set(windowId, { ...node, iframeUrl: targetUrl.href });
    render();
    return true;
  }

  function updateWindowPayload(windowId, updater) {
    const current = windows.get(windowId);
    if (!current) return null;
    const next = typeof updater === "function" ? updater(current) : { ...current, ...updater };
    windows.set(windowId, next);
    return next;
  }

  function setTerminalLines(windowId, lines, options) {
    const node = windows.get(windowId);
    if (!node) return;
    windows.set(windowId, {
      ...node,
      terminalLines: lines,
      terminalRevision: (node.terminalRevision || 0) + 1,
    });
    if (!options || options.renderNow !== false) render();
  }

  function appendTerminalLines(windowId, lines) {
    const node = windows.get(windowId);
    if (!node) return;
    setTerminalLines(windowId, [...(node.terminalLines || []), ...lines]);
  }

  function normalizeUserUrl(rawUrl) {
    const value = String(rawUrl || "").trim();
    if (!value) return "";
    if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith("/") || value.startsWith("./") || value.startsWith("../")) {
      return value;
    }
    if (value.includes(".") || value.includes("localhost")) return `https://${value}`;
    return value;
  }

  function looksLikeUrl(value) {
    const query = String(value || "").trim();
    return /^[a-z][a-z0-9+.-]*:/i.test(query) || query.startsWith("/") || query.startsWith("./") || query.startsWith("../") || query.includes(".");
  }

  function isSameDomain(currentUrl, targetUrl) {
    if (!isAllowedUrlObject(currentUrl) || !isAllowedUrlObject(targetUrl)) return false;
    if (currentUrl.protocol === "file:" || targetUrl.protocol === "file:") {
      return currentUrl.protocol === targetUrl.protocol && currentUrl.hostname === targetUrl.hostname;
    }
    if (!currentUrl.hostname && !targetUrl.hostname) return true;
    return getCanonicalHost(currentUrl.hostname) === getCanonicalHost(targetUrl.hostname);
  }

  function getCanonicalHost(hostname) {
    return SITE_HOST_ALIASES.has(hostname) ? "moe.st" : hostname;
  }

  function normalizeNestedTargetUrl(targetUrl, baseUrl) {
    const candidate = new URL(targetUrl.href);
    const base = new URL(baseUrl, window.location.href);
    if (!SITE_HOST_ALIASES.has(candidate.hostname)) return candidate;
    if (base.hostname === candidate.hostname) return candidate;
    if (base.protocol === "file:" || isLocalDevHost(base.hostname)) {
      return new URL(`.${candidate.pathname}${candidate.search}${candidate.hash}`, window.location.href);
    }
    return candidate;
  }

  function isLocalDevHost(hostname) {
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "";
  }

  // ---- Rofi 启动器（匹配/选择/关闭由 tozz-wm 维护，宿主提供应用目录与 URL 规则） ----

  function openHelpTerminal() {
    const terminalId = launchApp(Apps.getApp("terminal"));
    if (terminalId) Terminal.execute(terminalContext, terminalId, "help", { synthetic: true });
  }

  function openRofi(mode, targetWindowId) {
    const nextMode = mode === "tab" || mode === "strip" ? mode : "launch";
    if (nextMode !== "launch") {
      if (isMobileLayout()) {
        showToast("Available on desktop layout", "alert");
        return;
      }
      if (!targetWindowId && !activeWindowId()) {
        showToast("No active window", "alert");
        return;
      }
    }
    let snapshot;
    try {
      snapshot = core.rofiOpen();
    } catch (error) {
      console.error("tozz-wm rofiOpen failed", error);
      return;
    }
    rofiOpen = true;
    rofiMode = nextMode;
    rofiTargetWindowId = targetWindowId || activeWindowId();
    elements.rofiOverlay.hidden = false;
    elements.rofiInput.value = "";
    elements.rofiInput.placeholder = nextMode === "tab"
      ? "open app / url as tab"
      : nextMode === "strip"
        ? "open app / url in strip column"
        : "app / alias / url";
    if (elements.rofiHint) {
      elements.rofiHint.textContent = nextMode === "tab"
        ? "Enter: open in new tab · Esc: cancel"
        : nextMode === "strip"
          ? "Enter: open in new strip column · Esc: cancel"
          : "Enter: activate / focus · Ctrl+Enter: new window · Shift+Click: new window";
    }
    renderRofiList(snapshot);
    requestAnimationFrame(() => elements.rofiInput.focus());
    activateShield(500);
  }

  function closeRofi() {
    try {
      core.rofiClose();
    } catch (error) {
      // Rofi state is advisory once the overlay is hidden.
    }
    hideRofiOverlay();
  }

  function hideRofiOverlay() {
    rofiOpen = false;
    rofiMode = "launch";
    rofiTargetWindowId = null;
    elements.rofiOverlay.hidden = true;
    elements.rofiInput.value = "";
    elements.rofiInput.placeholder = "app / alias / url";
    if (elements.rofiHint) elements.rofiHint.textContent = "";
  }

  function rofiQueryChanged() {
    const rawQuery = elements.rofiInput.value;
    const trimmed = rawQuery.trim();
    const lowered = trimmed.toLowerCase();
    const urlItem = trimmed && looksLikeUrl(lowered)
      ? { id: "__url__", label: trimmed, keywords: ["url"], payload: trimmed }
      : null;
    let snapshot;
    try {
      snapshot = core.rofiSetQuery(rawQuery, urlItem);
    } catch (error) {
      console.error("tozz-wm rofiSetQuery failed", error);
      return;
    }
    renderRofiList(snapshot);
  }

  function renderRofiList(snapshot) {
    const rows = (snapshot.rows || []).map((row, index) => {
      const isUrl = row.source === "query_action";
      const app = isUrl ? null : Apps.getApp(row.item.payload);
      const icon = isUrl ? "URL" : ((app && app.icon) || "AP");
      const aliases = isUrl ? ["url"] : (row.item.keywords || []);
      const kind = isUrl ? "url" : ((app && app.appType) || "app");
      const button = document.createElement("button");
      button.type = "button";
      button.className = `rofi-row${index === snapshot.selected ? " is-selected" : ""}`;
      button.dataset.rofiIndex = String(index);
      button.setAttribute("role", "option");
      button.setAttribute("aria-selected", index === snapshot.selected ? "true" : "false");
      button.innerHTML = `
        <span class="rofi-icon"></span>
        <span class="rofi-text">
          <span class="rofi-title"></span>
          <span class="rofi-alias"></span>
        </span>
        <span class="rofi-kind"></span>
      `;
      renderIcon(button.querySelector(".rofi-icon"), icon, "AP");
      button.querySelector(".rofi-title").textContent = row.item.label;
      button.querySelector(".rofi-alias").textContent = aliases.slice(0, 4).join(" · ");
      button.querySelector(".rofi-kind").textContent = kind;
      return button;
    });
    elements.rofiList.replaceChildren(...rows);
  }

  function moveRofiCursor(delta) {
    let snapshot;
    try {
      snapshot = core.rofiMoveSelection(delta);
    } catch (error) {
      return;
    }
    renderRofiList(snapshot);
  }

  function chooseRofiSelection(options) {
    const settings = options || {};
    let result;
    try {
      result = core.rofiChoose();
    } catch (error) {
      return;
    }
    if (!result.choice) return;
    const mode = rofiMode;
    const target = rofiTargetWindowId;
    const placement = mode === "tab" ? "tab" : mode === "strip" ? "strip" : "split";
    const intent = placement === "split" && !settings.newInstance ? "activate" : "open";
    hideRofiOverlay();
    if (result.choice.source === "query_action") {
      openUrlFromRofi(result.choice.item.payload, placement, target);
    } else {
      launchApp(Apps.getApp(result.choice.item.payload), { intent, placement, target });
    }
  }

  function openUrlFromRofi(rawUrl, placement, target) {
    spawnCustomUrl(rawUrl, placement, target);
  }

  // ---- 渲染（只读 tozz-wm 快照 + 宿主载荷） ----

  function render() {
    if (!core) return;
    let snapshot;
    try {
      snapshot = core.state();
    } catch (error) {
      console.error("tozz-wm state failed", error);
      return;
    }
    view = snapshot;
    const activeWindow = snapshot.active_window || null;
    if (activeWindow && activeWindow !== lastActiveWindowId) {
      focusClock += 1;
      lastFocusedOrder.set(activeWindow, focusClock);
    }
    lastActiveWindowId = activeWindow;
    renderWorkspaces(snapshot.polybar);
    renderStatus(snapshot);
    renderStripStatus(snapshot);
    renderWindows(snapshot);
    renderSplitHandles(snapshot.split_handles || []);
    renderStripScrollbars(snapshot.strips || []);
    scheduleSaveDesktop();
  }

  function renderWorkspaces(polybar) {
    const tabs = polybar.tabs || [];
    const signature = tabs
      .map((tab) => `${tab.workspace}:${tab.label}:${tab.active ? 1 : 0}:${tab.occupied ? 1 : 0}`)
      .join("|");
    if (elements.workspaceBar.dataset.signature === signature) return;
    elements.workspaceBar.dataset.signature = signature;
    const buttons = tabs.map((tab) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = [
        "workspace-button",
        tab.active ? "is-active" : "",
        tab.occupied ? "is-occupied" : "",
      ].filter(Boolean).join(" ");
      button.dataset.workspace = String(tab.workspace);
      button.textContent = tab.label;
      button.setAttribute("aria-label", `Workspace ${tab.workspace}`);
      return button;
    });
    elements.workspaceBar.replaceChildren(...buttons);
  }

  function renderStatus(snapshot) {
    const current = snapshot.current_workspace;
    const title = snapshot.polybar.focused_title || `Workspace ${current} - Empty`;
    elements.windowTitle.textContent = title;
    elements.emptyState.querySelector(".empty-title").textContent = `Workspace ${current} - Empty`;
    renderSplitMode(snapshot);
  }

  function renderSplitMode(snapshot) {
    const capsule = (snapshot.polybar.capsules || []).find((item) => item.id === "split");
    elements.splitMode.textContent = capsule ? capsule.label : snapshot.split_axis;
    elements.splitMode.classList.toggle("is-warn", Boolean(capsule && capsule.tone === "alert"));
  }

  function renderStripStatus(snapshot) {
    if (!elements.stripStatus) return;
    const overflowing = (snapshot.strips || []).filter((strip) => Number(strip.max_scroll) > 0.5);
    if (!overflowing.length) {
      elements.stripStatus.hidden = true;
      elements.stripStatus.textContent = "";
      delete elements.stripStatus.dataset.percent;
      lastStripOffsets.clear();
      return;
    }
    const primary = overflowing[0];
    const percent = primary.max_scroll > 0
      ? Math.round((primary.offset / primary.max_scroll) * 100)
      : 0;
    elements.stripStatus.hidden = false;
    elements.stripStatus.textContent = `Strip ${percent}% ↔`;
    elements.stripStatus.dataset.percent = String(percent);
    elements.stripStatus.title = "Strip columns overflow horizontally — drag the bottom bar or Shift+wheel";
    let offsetChanged = false;
    for (const strip of overflowing) {
      const previous = lastStripOffsets.get(strip.strip_id);
      if (previous !== undefined && Math.abs(previous - strip.offset) > 0.5) {
        offsetChanged = true;
      }
    }
    lastStripOffsets.clear();
    for (const strip of overflowing) {
      lastStripOffsets.set(strip.strip_id, strip.offset);
    }
    if (offsetChanged && !stripHintShown) {
      stripHintShown = true;
      showToast("Strip columns hidden — drag the bottom bar or Shift+wheel");
    }
  }

  function renderWindows(snapshot) {
    const layouts = snapshot.layouts || [];
    const logicalMap = new Map((snapshot.logical_layouts || []).map((item) => [item.window_id, item]));
    const tabGroups = snapshot.tab_groups || [];
    const visibleIds = new Set(layouts.map((item) => item.window_id));

    elements.emptyState.hidden = visibleIds.size !== 0;

    for (const [windowId, frame] of windowElements.entries()) {
      if (!windows.has(windowId)) {
        frame.remove();
        windowElements.delete(windowId);
      }
    }
    for (const [windowId, frame] of windowElements.entries()) {
      if (!visibleIds.has(windowId)) {
        frame.hidden = true;
        frame.style.clipPath = "";
      }
    }
    for (const placement of layouts) {
      const payload = windows.get(placement.window_id);
      if (!payload) continue;
      let frame = windowElements.get(placement.window_id);
      if (!frame) {
        frame = createWindowFrame();
        windowElements.set(placement.window_id, frame);
        elements.windowsLayer.appendChild(frame);
      }
      frame.hidden = false;
      updateWindowFrame(frame, placement, payload, snapshot, logicalMap.get(placement.window_id), tabGroups);
    }
  }

  function createWindowFrame() {
    const frame = document.createElement("article");
    frame.className = "window-frame";
    frame.innerHTML = `
      <div class="window-tabs" role="tablist" hidden></div>
      <header class="window-header">
        <span class="window-icon"></span>
        <div class="window-caption"></div>
        <div class="window-tools">
          <button class="window-button is-tool" type="button" data-action="open-tab" title="Open app in tab">+T</button>
          <button class="window-button is-tool" type="button" data-action="open-strip" title="Open app in strip column">+C</button>
        </div>
        <button class="window-button is-danger" type="button" data-action="close-window" title="Close">×</button>
      </header>
      <div class="window-content"></div>
    `;
    return frame;
  }

  function updateWindowFrame(frame, placement, payload, snapshot, logical, tabGroups) {
    const activeWindow = snapshot.active_window;
    const fullscreen = snapshot.fullscreen_window === placement.window_id;
    const useLogical = snapshot.layout_mode !== "single" && !fullscreen && Boolean(logical);
    const targetRect = useLogical ? logical : placement;
    const stripIds = Array.isArray(placement.strip_ids) ? placement.strip_ids : [];

    frame.dataset.windowId = placement.window_id;
    frame.style.left = `${targetRect.x}px`;
    frame.style.top = `${targetRect.y}px`;
    frame.style.width = `${targetRect.width}px`;
    frame.style.height = `${targetRect.height}px`;
    frame.classList.toggle("is-active", placement.window_id === activeWindow);
    frame.classList.toggle("is-stripped", stripIds.length > 0);
    if (stripIds.length) {
      frame.dataset.stripIds = stripIds.join(",");
    } else {
      delete frame.dataset.stripIds;
    }
    if (useLogical) {
      const top = Math.max(0, placement.y - logical.y);
      const left = Math.max(0, placement.x - logical.x);
      const right = Math.max(0, logical.x + logical.width - (placement.x + placement.width));
      const bottom = Math.max(0, logical.y + logical.height - (placement.y + placement.height));
      frame.style.clipPath = top > 0.01 || left > 0.01 || right > 0.01 || bottom > 0.01
        ? `inset(${top}px ${right}px ${bottom}px ${left}px)`
        : "";
    } else {
      frame.style.clipPath = "";
    }

    renderIcon(frame.querySelector(".window-icon"), payload.icon || "AP", "AP");
    frame.querySelector(".window-caption").textContent = payload.title;
    renderWindowTabs(frame, placement.window_id, tabGroups);

    const content = frame.querySelector(".window-content");
    if (payload.iframeUrl) {
      renderIframeContent(content, payload, placement.window_id);
    } else {
      renderTerminalContent(content, payload, placement.window_id);
    }
  }

  function renderWindowTabs(frame, windowId, tabGroups) {
    const bar = frame.querySelector(".window-tabs");
    const group = (tabGroups || []).find((item) =>
      Array.isArray(item.entries) && item.entries.includes(windowId)
    );
    if (!group || group.entries.length < 2) {
      if (!bar.hidden) bar.hidden = true;
      if (bar.childElementCount) bar.replaceChildren();
      delete bar.dataset.signature;
      return;
    }
    bar.hidden = false;
    const signature = [
      group.tabs_node_id,
      group.active,
      group.entries.join("|"),
      group.entries.map((entryId) => (windows.get(entryId) || {}).title || "").join("|"),
    ].join(":");
    if (bar.dataset.signature === signature) return;
    bar.dataset.signature = signature;
    const nodes = group.entries.map((entryId, index) => {
      const entryPayload = windows.get(entryId);
      const button = document.createElement("button");
      button.type = "button";
      button.className = `window-tab${index === group.active ? " is-active" : ""}`;
      button.dataset.action = "focus-tab";
      button.dataset.windowId = entryId;
      button.title = entryPayload ? entryPayload.title : entryId;
      button.setAttribute("role", "tab");
      button.setAttribute("aria-selected", index === group.active ? "true" : "false");
      button.textContent = entryPayload ? entryPayload.title : entryId;
      return button;
    });
    const addButton = document.createElement("button");
    addButton.type = "button";
    addButton.className = "window-tab-add";
    addButton.dataset.action = "open-tab";
    addButton.dataset.windowId = windowId;
    addButton.title = "Open app in tab";
    addButton.textContent = "+";
    bar.replaceChildren(...nodes, addButton);
  }

  function renderSplitHandles(handles) {
    if (!elements.splitHandles) return;
    const activeKeys = new Set();
    for (const handle of handles || []) {
      const key = `${handle.split_id}:${handle.index}`;
      activeKeys.add(key);
      splitHandleStates.set(key, handle);
      let button = splitHandleElements.get(key);
      if (!button) {
        button = document.createElement("button");
        button.type = "button";
        button.className = "split-handle";
        button.dataset.key = key;
        button.setAttribute("role", "separator");
        button.title = "Drag to resize";
        button.addEventListener("pointerdown", handleSplitPointerDown);
        button.addEventListener("keydown", handleSplitKeydown);
        elements.splitHandles.appendChild(button);
        splitHandleElements.set(key, button);
      }
      const horizontal = handle.axis === "horizontal";
      button.className = `split-handle ${horizontal ? "is-horizontal" : "is-vertical"}`;
      button.setAttribute("aria-orientation", horizontal ? "vertical" : "horizontal");
      button.setAttribute("aria-label", horizontal ? "Resize horizontal split" : "Resize vertical split");
      button.setAttribute("aria-valuenow", String(Math.round(handle.ratio * 100)));
      button.setAttribute("aria-valuemin", String(Math.round(handle.min_ratio * 100)));
      button.setAttribute("aria-valuemax", String(Math.round(handle.max_ratio * 100)));
      button.style.left = `${handle.x}px`;
      button.style.top = `${handle.y}px`;
      button.style.width = `${handle.width}px`;
      button.style.height = `${handle.height}px`;
    }
    for (const [key, button] of splitHandleElements.entries()) {
      if (!activeKeys.has(key)) {
        button.remove();
        splitHandleElements.delete(key);
        splitHandleStates.delete(key);
      }
    }
  }

  function handleSplitPointerDown(event) {
    if (event.button !== 0 || !core) return;
    const button = event.currentTarget;
    const handle = splitHandleStates.get(button.dataset.key);
    if (!handle) return;
    event.preventDefault();
    const desktopRect = elements.desktop.getBoundingClientRect();
    splitDrag = {
      splitId: handle.split_id,
      index: handle.index,
      axis: handle.axis,
      desktopLeft: desktopRect.left,
      desktopTop: desktopRect.top,
      startPointer: handle.axis === "horizontal"
        ? event.clientX - desktopRect.left
        : event.clientY - desktopRect.top,
      startDivider: handle.divider,
      rect: {
        x: handle.split_x,
        y: handle.split_y,
        width: handle.split_width,
        height: handle.split_height,
      },
      minRatio: handle.min_ratio,
      maxRatio: handle.max_ratio,
      lastRatio: handle.ratio,
      pointerId: event.pointerId,
      captureTarget: null,
      pendingClient: null,
      frame: 0,
    };
    try {
      button.setPointerCapture(event.pointerId);
      splitDrag.captureTarget = button;
    } catch (error) {
      // Pointer capture is best effort for synthetic or unsupported events.
    }
    clearTimeout(shieldTimer);
    elements.interactionShield.classList.add("is-active");
    document.body.classList.add("is-resizing", handle.axis === "horizontal" ? "is-resizing-col" : "is-resizing-row");
  }

  function handleSplitPointerMove(event) {
    if (!splitDrag || !core) return;
    if (splitDrag.pointerId !== undefined && event.pointerId !== undefined && event.pointerId !== splitDrag.pointerId) return;
    event.preventDefault();
    splitDrag.pendingClient = { x: event.clientX, y: event.clientY };
    if (splitDrag.frame) return;
    splitDrag.frame = requestAnimationFrame(applySplitDrag);
  }

  function applySplitDrag() {
    if (!splitDrag || !core) return;
    splitDrag.frame = 0;
    const pending = splitDrag.pendingClient;
    if (!pending) return;
    splitDrag.pendingClient = null;
    const pointer = splitDrag.axis === "horizontal"
      ? pending.x - splitDrag.desktopLeft
      : pending.y - splitDrag.desktopTop;
    const divider = splitDrag.startDivider + (pointer - splitDrag.startPointer);
    const origin = splitDrag.axis === "horizontal" ? splitDrag.rect.x : splitDrag.rect.y;
    const extent = splitDrag.axis === "horizontal" ? splitDrag.rect.width : splitDrag.rect.height;
    if (!(extent > 0)) return;
    const ratio = Math.min(splitDrag.maxRatio, Math.max(splitDrag.minRatio, (divider - origin) / extent));
    if (Math.abs(ratio - splitDrag.lastRatio) < 1e-6) return;
    let changed = false;
    try {
      changed = core.setSplitRatio(splitDrag.splitId, splitDrag.index, ratio);
    } catch (error) {
      changed = false;
    }
    if (!changed) return;
    splitDrag.lastRatio = ratio;
    render();
  }

  function handleSplitPointerUp(event) {
    if (!splitDrag) return;
    if (splitDrag.pointerId !== undefined && event && event.pointerId !== undefined && event.pointerId !== splitDrag.pointerId) return;
    if (splitDrag.frame) {
      cancelAnimationFrame(splitDrag.frame);
      splitDrag.frame = 0;
      applySplitDrag();
    }
    finishSplitDrag();
  }

  function finishSplitDrag() {
    if (!splitDrag) return;
    if (splitDrag.frame) cancelAnimationFrame(splitDrag.frame);
    const captureTarget = splitDrag.captureTarget;
    const pointerId = splitDrag.pointerId;
    splitDrag = null;
    if (captureTarget && pointerId !== undefined) {
      try {
        if (captureTarget.hasPointerCapture(pointerId)) captureTarget.releasePointerCapture(pointerId);
      } catch (error) {
        // Ignore capture cleanup failures.
      }
    }
    deactivateShield();
    document.body.classList.remove("is-resizing", "is-resizing-col", "is-resizing-row");
  }

  function handleSplitKeydown(event) {
    const button = event.currentTarget;
    const handle = splitHandleStates.get(button.dataset.key);
    if (!handle || !core) return;
    let delta = 0;
    if (handle.axis === "horizontal") {
      if (event.key === "ArrowLeft") delta = -0.04;
      else if (event.key === "ArrowRight") delta = 0.04;
    } else if (event.key === "ArrowUp") delta = -0.04;
    else if (event.key === "ArrowDown") delta = 0.04;
    if (!delta) return;
    event.preventDefault();
    event.stopPropagation();
    const ratio = Math.min(handle.max_ratio, Math.max(handle.min_ratio, handle.ratio + delta));
    if (Math.abs(ratio - handle.ratio) < 1e-6) return;
    let changed = false;
    try {
      changed = core.setSplitRatio(handle.split_id, handle.index, ratio);
    } catch (error) {
      changed = false;
    }
    if (changed) render();
  }

  function renderStripScrollbars(strips) {
    if (!elements.stripScrollbars) return;
    const activeIds = new Set();
    for (const strip of strips || []) {
      if (!(Number(strip.max_scroll) > 0.5)) continue;
      const stripId = strip.strip_id;
      activeIds.add(stripId);
      let wrapper = stripScrollbarElements.get(stripId);
      if (!wrapper) {
        wrapper = document.createElement("div");
        wrapper.className = "strip-scrollbar";
        wrapper.dataset.stripId = stripId;
        wrapper.title = "Drag to scroll strip columns (Shift+wheel over a column also scrolls)";
        const label = document.createElement("span");
        label.className = "strip-scrollbar-label";
        label.setAttribute("aria-hidden", "true");
        label.textContent = "↔";
        const input = document.createElement("input");
        input.type = "range";
        input.min = "0";
        input.step = "1";
        input.dataset.stripId = stripId;
        input.setAttribute("aria-label", "Scroll strip columns");
        wrapper.append(label, input);
        elements.stripScrollbars.appendChild(wrapper);
        stripScrollbarElements.set(stripId, wrapper);
      }
      wrapper.style.left = `${strip.x}px`;
      wrapper.style.top = `${Math.max(0, strip.y + strip.height - 22)}px`;
      wrapper.style.width = `${Math.max(48, strip.width)}px`;
      const input = wrapper.querySelector("input");
      const max = Math.max(0, Math.round(strip.max_scroll));
      input.max = String(max);
      const percent = strip.max_scroll > 0
        ? Math.round((strip.offset / strip.max_scroll) * 100)
        : 0;
      input.setAttribute("aria-valuetext", `${percent}%`);
      if (document.activeElement !== input) {
        input.value = String(Math.min(max, Math.max(0, Math.round(strip.offset))));
      }
    }
    for (const [stripId, wrapper] of stripScrollbarElements.entries()) {
      if (!activeIds.has(stripId)) {
        wrapper.remove();
        stripScrollbarElements.delete(stripId);
      }
    }
  }

  function renderIframeContent(content, payload, windowId) {
    let iframe = content.querySelector("iframe");
    if (!iframe) {
      delete content.dataset.terminalSignature;
      content.replaceChildren();
      iframe = document.createElement("iframe");
      iframe.loading = "eager";
      iframe.referrerPolicy = "no-referrer-when-downgrade";
      iframe.setAttribute("allow", "fullscreen; clipboard-read; clipboard-write");
      iframe.addEventListener("load", () => trapSameOriginLinks(iframe, windowId));
      content.appendChild(iframe);
    }
    if (iframe.dataset.src !== payload.iframeUrl) {
      iframe.dataset.src = payload.iframeUrl;
      iframe.src = payload.iframeUrl;
    }
  }

  function createTerminalLineElement(line) {
    const row = document.createElement("p");
    row.className = `terminal-line terminal-${line.kind || "output"}`;
    if (line.parts) {
      for (const part of line.parts) {
        const span = document.createElement("span");
        if (part.kind) span.className = `terminal-${part.kind}`;
        span.textContent = part.text;
        row.appendChild(span);
      }
    } else {
      row.textContent = line.text;
    }
    return row;
  }

  function createTerminalBody() {
    const terminal = document.createElement("div");
    terminal.className = "terminal-body";
    terminal.innerHTML = `
      <div class="terminal-scroll">
        <div class="terminal-output" aria-live="polite"></div>
        <div class="terminal-spacer" aria-hidden="true"></div>
        <div class="terminal-grid"></div>
      </div>
      <form class="terminal-form" data-action="terminal-form">
        <span class="terminal-prompt"></span>
        <input class="terminal-input" type="text" autocomplete="off" spellcheck="false" aria-label="Terminal command">
      </form>
    `;
    const grid = terminal.querySelector(".terminal-grid");
    const apps = Apps.APP_REGISTRY.filter((app) => app.kind !== "external");
    for (const app of apps) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "terminal-app";
      button.dataset.action = "launch-app";
      button.dataset.appId = app.id;
      button.innerHTML = `<span class="rofi-icon"></span><span></span>`;
      renderIcon(button.querySelector(".rofi-icon"), app.icon, "AP");
      button.querySelector("span:last-child").textContent = app.title;
      grid.appendChild(button);
    }
    terminal.__wmRenderedLines = [];
    return terminal;
  }

  function renderTerminalContent(content, payload, windowId) {
    const cwd = payload.terminalCwd || "/";
    const revision = String(payload.terminalRevision || 0);
    const signature = `${revision}|${cwd}`;
    let terminal = content.querySelector(".terminal-body");
    if (terminal && content.dataset.terminalSignature === signature) return;
    content.dataset.terminalSignature = signature;

    const fresh = !terminal;
    if (fresh) {
      terminal = createTerminalBody();
      content.replaceChildren(terminal);
    }

    const scroll = terminal.querySelector(".terminal-scroll");
    const output = terminal.querySelector(".terminal-output");
    const prompt = terminal.querySelector(".terminal-form .terminal-prompt");
    const input = terminal.querySelector(".terminal-input");
    const expectedPrompt = `${cwd} $`;
    if (prompt.textContent !== expectedPrompt) prompt.textContent = expectedPrompt;

    const lines = Array.isArray(payload.terminalLines) ? payload.terminalLines : [];
    const previousLines = terminal.__wmRenderedLines || [];
    let outputChanged = false;
    if (lines !== previousLines || output.childElementCount !== previousLines.length) {
      let commonPrefix = 0;
      while (
        commonPrefix < previousLines.length &&
        commonPrefix < lines.length &&
        previousLines[commonPrefix] === lines[commonPrefix]
      ) {
        commonPrefix += 1;
      }
      if (output.childElementCount !== previousLines.length) {
        output.replaceChildren();
        commonPrefix = 0;
      }
      if (output.childElementCount > commonPrefix) {
        while (output.childElementCount > commonPrefix) {
          output.lastElementChild.remove();
        }
        outputChanged = true;
      }
      if (commonPrefix < lines.length) {
        const fragment = document.createDocumentFragment();
        for (let index = commonPrefix; index < lines.length; index += 1) {
          fragment.appendChild(createTerminalLineElement(lines[index]));
        }
        output.appendChild(fragment);
        outputChanged = true;
      }
      terminal.__wmRenderedLines = lines;
    }

    if (fresh || outputChanged) {
      requestAnimationFrame(() => {
        if (!scroll.isConnected) return;
        scroll.scrollTop = Math.max(0, output.offsetTop + output.scrollHeight - scroll.clientHeight);
        if (fresh && !rofiOpen && windowId === activeWindowId() && input.isConnected) {
          input.focus();
        }
      });
    }
  }

  function trapSameOriginLinks(iframe, windowId) {
    try {
      const doc = iframe.contentDocument;
      if (!doc || trappedSameOriginDocs.has(doc)) return;
      trappedSameOriginDocs.add(doc);
      doc.addEventListener("click", (event) => {
        const anchor = event.target && event.target.closest ? event.target.closest("a[href]") : null;
        if (!anchor) return;
        const target = (anchor.getAttribute("target") || "_self").toLowerCase();
        if (target && target !== "_self") return;
        const rawHref = anchor.getAttribute("href") || "";
        if (!rawHref || rawHref.startsWith("#")) return;
        const baseUri = doc.baseURI || iframe.src;
        const currentUrl = parseAllowedUrl(baseUri, window.location.href);
        if (!currentUrl) return;
        let targetUrl;
        try {
          const parsed = parseAllowedUrl(rawHref, baseUri);
          if (!parsed) return;
          targetUrl = normalizeNestedTargetUrl(parsed, baseUri);
        } catch (error) {
          return;
        }
        if (!isSameDomain(currentUrl, targetUrl)) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        navigateWindow(windowId, targetUrl.href);
      }, true);
    } catch (error) {
      // Cross-origin frames cannot be inspected.
    }
  }

  function renderIcon(container, iconValue, fallback) {
    const value = iconValue || fallback || "AP";
    if (container.dataset.iconValue === value) return;
    container.dataset.iconValue = value;
    container.replaceChildren();
    if (/^(https?:)?\/\//i.test(value) || value.startsWith("./") || value.startsWith("/")) {
      const image = document.createElement("img");
      image.src = value;
      image.alt = "";
      image.loading = "lazy";
      image.decoding = "async";
      container.appendChild(image);
      return;
    }
    container.textContent = value;
  }

  // ---- 交互遮罩与通知（通知寿命由 tozz-wm Toaster 根据宿主单调时间裁决） ----

  function activateShield(duration) {
    elements.interactionShield.classList.add("is-active");
    clearTimeout(shieldTimer);
    shieldTimer = window.setTimeout(deactivateShield, duration || 260);
  }

  function deactivateShield() {
    elements.interactionShield.classList.remove("is-active");
  }

  function hostNowMs() {
    return Math.round(performance.now());
  }

  function showToast(message, tone) {
    if (!core) return;
    const toastTone = tone === "alert" ? "alert" : "normal";
    let id;
    try {
      id = core.toastPush(String(message), toastTone, hostNowMs());
    } catch (error) {
      console.error("tozz-wm toastPush failed", error);
      return;
    }
    const toast = document.createElement("div");
    toast.className = `toast${toastTone === "alert" ? " is-alert" : ""}`;
    toast.dataset.toastId = String(id);
    toast.textContent = String(message);
    elements.toastRegion.appendChild(toast);
  }

  function expireToasts() {
    if (!core || !elements.toastRegion.childElementCount) return;
    let expired;
    try {
      expired = core.toastExpire(hostNowMs());
    } catch (error) {
      return;
    }
    for (const toast of expired) {
      const element = elements.toastRegion.querySelector(`[data-toast-id="${toast.id}"]`);
      if (element) element.remove();
    }
  }

  const terminalContext = {
    apps: Apps,
    getWindow: (windowId) => windows.get(windowId) || null,
    updateWindow: (windowId, updater) => updateWindowPayload(windowId, updater),
    setTerminalLines: (windowId, lines, options) => setTerminalLines(windowId, lines, options),
    closeWindow: (windowId) => killWindow(windowId),
    launchApp: (app, options) => launchApp(app, options),
    findReusableWindowForApp: (app) => findReusableAppWindow(app),
    findWindowForApp: (appType, appId) => core.windowForApp(appType, appId),
    findWindow: (windowId) => core.findWindow(windowId),
    navigateWindow: (windowId, url) => navigateWindow(windowId, url),
    focusWorkspaceWindow: (workspace, windowId) => focusWorkspaceWindow(workspace, windowId),
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
