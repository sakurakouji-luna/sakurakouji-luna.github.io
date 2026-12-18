(function () {
  const WASM_URL = new URL("./tozz_wm.wasm", document.currentScript.src);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  class WmError extends Error {
    constructor(payload) {
      super(payload && payload.error ? payload.error : "window manager error");
      this.name = "WmError";
      this.code = payload && payload.code ? payload.code : "error";
      this.payload = payload;
    }
  }

  class TozzWm {
    constructor(exports) {
      this.exports = exports;
    }

    call(request) {
      const bytes = encoder.encode(JSON.stringify(request));
      const ptr = this.exports.wm_alloc(bytes.length);
      new Uint8Array(this.exports.memory.buffer, ptr, bytes.length).set(bytes);
      this.exports.wm_dispatch(ptr, bytes.length);
      this.exports.wm_dealloc(ptr, bytes.length);
      const resultPtr = this.exports.wm_result_ptr();
      const resultLen = this.exports.wm_result_len();
      const response = JSON.parse(
        decoder.decode(new Uint8Array(this.exports.memory.buffer, resultPtr, resultLen)),
      );
      if (!response.ok) throw new WmError(response);
      return response;
    }

    init({ workspaces, viewport }) {
      const response = this.call({ op: "init", workspaces, ...viewport });
      return response.state;
    }

    setViewport(viewport) {
      this.call({ op: "set_viewport", ...viewport });
    }

    openWindow({ title, appType, appId }) {
      return this.call({ op: "open_window", title, app_type: appType, app_id: appId }).window_id;
    }

    openTab({ target, title, appType, appId }) {
      return this.call({ op: "open_tab", target, title, app_type: appType, app_id: appId }).window_id;
    }

    openStripWindow({ target, title, appType, appId, columnWidth, share }) {
      return this.call({
        op: "open_strip_window",
        target,
        title,
        app_type: appType,
        app_id: appId,
        column_width: columnWidth,
        share: Boolean(share),
      }).window_id;
    }

    setActiveTab(tabsNodeId, index) {
      return this.call({ op: "set_active_tab", tabs_node_id: tabsNodeId, index }).activated;
    }

    cycleTab(delta) {
      return this.call({ op: "cycle_tab", delta }).window_id;
    }

    tabList(windowId) {
      return this.call({ op: "tab_list", window_id: windowId }).tab_list;
    }

    scrollStrip(stripId, delta) {
      return this.call({ op: "scroll_strip", strip_id: stripId, delta }).offset;
    }

    setStripScroll(stripId, offset) {
      return this.call({ op: "set_strip_scroll", strip_id: stripId, offset }).changed;
    }

    revealWindow(windowId) {
      return this.call({ op: "reveal_window", window_id: windowId }).revealed;
    }

    setSplitRatio(splitId, index, ratio) {
      return this.call({ op: "set_split_ratio", split_id: splitId, index, ratio }).changed;
    }

    snapshot() {
      return this.call({ op: "snapshot" }).snapshot;
    }

    restore({ viewport, snapshot, windows }) {
      const response = this.call({ op: "restore", ...viewport, snapshot, windows });
      return { state: response.state, windowIds: response.window_ids };
    }

    closeWindow(windowId) {
      return this.call({ op: "close_window", window_id: windowId }).closed;
    }

    focusWindow(windowId) {
      return this.call({ op: "focus_window", window_id: windowId }).focused;
    }

    focusWorkspaceWindow(workspace, windowId) {
      this.call({ op: "focus_workspace_window", workspace, window_id: windowId });
    }

    switchWorkspace(workspace) {
      this.call({ op: "switch_workspace", workspace });
    }

    moveActiveWindowToWorkspace(workspace) {
      this.call({ op: "move_active_window_to_workspace", workspace });
    }

    focusByDirection(direction) {
      return this.call({ op: "focus_by_direction", direction }).window_id;
    }

    setSplitAxis(axis) {
      return this.call({ op: "set_split_axis", axis }).split_axis;
    }

    state() {
      return this.call({ op: "state" });
    }

    findWindow(windowId) {
      return this.call({ op: "find_window", window_id: windowId });
    }

    windowForApp(appType, appId) {
      return this.call({ op: "window_for_app", app_type: appType, app_id: appId }).window_id;
    }

    windowsForApp(appType, appId) {
      return this.call({ op: "windows_for_app", app_type: appType, app_id: appId }).window_ids;
    }

    updateTitle(windowId, title) {
      return this.call({ op: "update_title", window_id: windowId, title }).updated;
    }

    rofiSetCatalog(items) {
      this.call({ op: "rofi_set_catalog", items });
    }

    rofiOpen() {
      return this.call({ op: "rofi_open" });
    }

    rofiClose() {
      this.call({ op: "rofi_close" });
    }

    rofiSetQuery(query, urlItem) {
      return this.call({ op: "rofi_set_query", query, url_item: urlItem || null });
    }

    rofiMoveSelection(delta) {
      return this.call({ op: "rofi_move_selection", delta });
    }

    rofiSelectIndex(index) {
      return this.call({ op: "rofi_select_index", index });
    }

    rofiChoose() {
      return this.call({ op: "rofi_choose" });
    }

    toastPush(message, tone, nowMs) {
      return this.call({ op: "toast_push", message, tone, now_ms: nowMs }).id;
    }

    toastExpire(nowMs) {
      return this.call({ op: "toast_expire", now_ms: nowMs }).expired;
    }

    toastDismiss(id) {
      return this.call({ op: "toast_dismiss", id }).dismissed;
    }
  }

  window.TozzWm = {
    WmError,
    async load() {
      const response = await fetch(WASM_URL, { cache: "no-cache" });
      if (!response.ok) throw new Error(`tozz_wm.wasm HTTP ${response.status}`);
      const bytes = await response.arrayBuffer();
      const { instance } = await WebAssembly.instantiate(bytes, {});
      return new TozzWm(instance.exports);
    },
  };
})();
