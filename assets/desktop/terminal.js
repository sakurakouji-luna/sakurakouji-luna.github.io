(function () {
  // Host-owned terminal app: banner/command output, read-only site filesystem
  // (data: /fs.json from scripts/gen-fs.py), and Tab completion. All window
  // state lives in the host payload map; the window manager owns placement.
  const TERMINAL_OPEN_APP_IDS = new Set(["blog", "bio", "radio"]);
  const FS_COMMANDS = new Set(["ls", "cd", "pwd", "tree", "cat"]);
  const TERMINAL_COMMANDS = ["about", "cat", "cd", "clear", "exit", "help", "ls", "open", "pwd", "tree"];
  const FS_TEXT_EXTENSIONS = new Set(["md", "txt", "html", "xml", "css", "js", "json"]);
  const FS_CAT_LIMIT = 64 * 1024;
  const FS_TREE_DEPTH = 2;
  const FS_TREE_MAX_DEPTH = 6;
  const FS_APP_PREFIXES = [["/blog/", "blog"], ["/bio/", "bio"], ["/radio/", "radio"]];
  const SITE_ROOT_URL = new URL("./", window.location.href);
  let fsPromise = null;

  function initialLines() {
    return [
      { kind: "banner", text: " ____  _       ____ _   _ __   __" },
      { kind: "banner", text: "/ ___|| |     / ___| | | |\\ \\ / /" },
      { kind: "banner", text: "\\___ \\| |    | |   | |_| | \\ V / " },
      { kind: "banner", text: " ___) | |___ | |___|  _  |  | |  " },
      { kind: "banner", text: "|____/|_____| \\____|_| |_|  |_|  " },
      { kind: "muted", text: "slchy_routingspace / " },
      { kind: "output", text: "type `help` for commands and keybindings" }
    ];
  }

  function execute(ctx, windowId, rawCommand, options) {
    const command = String(rawCommand || "").trim();
    const windowNode = ctx.getWindow(windowId);
    if (!windowNode || windowNode.appId !== "terminal" || !command) return;

    if (command === "clear") {
      ctx.setTerminalLines(windowId, []);
      return;
    }

    if (command === "exit") {
      ctx.closeWindow(windowId);
      return;
    }

    const existingLines = windowNode.terminalLines || [];
    const cwd = windowNode.terminalCwd || "/";
    const nextLines = options && options.synthetic ? [...existingLines] : [...existingLines, { kind: "prompt", text: `${cwd} $ ${command}` }];
    const [name, ...args] = command.split(/\s+/);
    const lowerName = name.toLowerCase();
    const openArgs = lowerName === "open" ? parseOpenArgs(args) : null;
    const openQuery = openArgs ? openArgs.query : "";

    const openPath = lowerName === "open" && openQuery && (looksLikeFsPath(openQuery) || !findTerminalOpenApp(ctx, openQuery));
    if (FS_COMMANDS.has(lowerName) || openPath) {
      ctx.setTerminalLines(windowId, nextLines);
      runFsCommand(ctx, windowId, lowerName, openArgs ? openArgs.args : args, cwd, {
        forceNew: Boolean(openArgs && openArgs.forceNew),
      })
        .catch((error) => [{ kind: "error", text: `${lowerName}: ${error.message}` }])
        .then((lines) => appendTerminalLines(ctx, windowId, lines));
      return;
    }

    if (lowerName === "help") {
      nextLines.push(...getHelpLines(ctx));
    } else if (lowerName === "about") {
      nextLines.push(...getAboutLines());
    } else if (lowerName === "open") {
      const query = openArgs ? openArgs.query : args.join(" ");
      const forceNew = Boolean(openArgs && openArgs.forceNew);
      const app = findTerminalOpenApp(ctx, query);
      if (!query) {
        nextLines.push({ kind: "error", text: "Usage: open [-n] [app]" });
      } else if (!app) {
        nextLines.push({ kind: "error", text: `Open is limited to site apps: ${getTerminalOpenAppNames(ctx)}` });
      } else {
        nextLines.push({ kind: "output", text: `Opening ${app.title}${forceNew ? " in a new window" : ""}` });
        ctx.setTerminalLines(windowId, nextLines, { renderNow: false });
        ctx.launchApp(app, { intent: forceNew ? "open" : "activate", placement: "split" });
        return;
      }
    } else {
      nextLines.push({ kind: "error", text: `Command not found: ${command}` });
    }

    ctx.setTerminalLines(windowId, nextLines);
  }

  function appendTerminalLines(ctx, windowId, lines) {
    const node = ctx.getWindow(windowId);
    if (!node) return;
    ctx.setTerminalLines(windowId, [...(node.terminalLines || []), ...lines]);
  }

  function getHelpLines(ctx) {
    return [
      { kind: "output", text: "Commands:" },
      { kind: "output", text: "  clear       clear terminal output" },
      { kind: "output", text: "  exit        close this terminal" },
      { kind: "output", text: "  help        show commands and keybindings" },
      { kind: "output", text: "  open [-n] [app]  activate app, or open new instance with -n: " + getTerminalOpenAppNames(ctx) },
      { kind: "output", text: "  open [-n] <path> open a site path (blog/bio/radio paths open in their window)" },
      { kind: "output", text: "  about       print personal information" },
      { kind: "output", text: "Files (read-only view of moe.st, ~ is /):" },
      { kind: "output", text: "  ls [-l] [path]      list a directory" },
      { kind: "output", text: "  cd [path] / pwd     change / print the working directory" },
      { kind: "output", text: "  tree [path] [-L n]  show the tree, depth 2 by default (max 6)" },
      { kind: "output", text: "  cat <file>          print a text file (md txt html xml css js json, max 64 KiB)" },
      { kind: "output", text: "Keybindings:" },
      { kind: "output", text: "  Alt+Shift+Enter  open terminal" },
      { kind: "output", text: "  Alt+Shift+F      open Rofi launcher (Ctrl+Enter: new instance)" },
      { kind: "output", text: "  Alt+Shift+T      open app in current tab group" },
      { kind: "output", text: "  Alt+Shift+S      open app in strip column" },
      { kind: "output", text: "  Alt+Shift+,/.    cycle tabs previous/next" },
      { kind: "output", text: "  Alt+Shift+Q      close focused window" },
      { kind: "output", text: "  Alt+Shift+G/V    set next split horizontal/vertical" },
      { kind: "output", text: "  Drag divider     resize split (focus handle + arrows also works)" },
      { kind: "output", text: "  Shift+wheel      scroll strip columns horizontally" },
      { kind: "output", text: "  Alt+Shift+H/J/K/L move focus left/down/up/right" },
      { kind: "output", text: "  Tab              complete a command or path" },
      { kind: "output", text: "  Alt+1..9         switch workspace" },
      { kind: "output", text: "  Alt+Shift+1..9   move focused window to workspace" }
    ];
  }

  function getAboutLines() {
    return [
      { kind: "output", text: "Прекрасное Далеко! Не будь ко мне жестоко." },
      { kind: "output", text: "since 2020 | SLCHY | moe.st" }
    ];
  }

  function findTerminalOpenApp(ctx, query) {
    const normalized = String(query || "").trim().toLowerCase();
    if (!normalized) return null;
    return ctx.apps.APP_REGISTRY.find((app) => {
      if (!TERMINAL_OPEN_APP_IDS.has(app.id)) return false;
      const names = [app.id, app.title, ...(app.aliases || [])].map((value) => String(value).toLowerCase());
      return names.some((value) => value === normalized || value.includes(normalized));
    }) || null;
  }

  function parseOpenArgs(args) {
    let forceNew = false;
    const rest = [];
    for (const arg of args) {
      if (arg === "-n" || arg === "--new") {
        forceNew = true;
      } else {
        rest.push(arg);
      }
    }
    return { forceNew, args: rest, query: rest.join(" ") };
  }

  function getTerminalOpenAppNames(ctx) {
    return ctx.apps.APP_REGISTRY
      .filter((app) => TERMINAL_OPEN_APP_IDS.has(app.id))
      .map((app) => app.id)
      .join(", ");
  }

  // ---- read-only site filesystem for the terminal (data: /fs.json from scripts/gen-fs.py) ----
  function loadFs() {
    if (!fsPromise) {
      fsPromise = fetch(new URL("fs.json", SITE_ROOT_URL), { cache: "no-cache" })
        .then((response) => {
          if (!response.ok) throw new Error(`file list unavailable (HTTP ${response.status})`);
          return response.json();
        })
        .then((data) => data.root)
        .catch((error) => {
          fsPromise = null;
          throw error;
        });
    }
    return fsPromise;
  }

  function isUnsafeFsPath(path) {
    return /^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith("//") || path.includes("\\");
  }

  function looksLikeFsPath(value) {
    const path = String(value || "").trim();
    return path.startsWith("/") || path.startsWith(".") || path.startsWith("~") || path.includes("/") || /^[a-z][a-z0-9+.-]*:/i.test(path);
  }

  function resolveFsPath(cwd, rawPath) {
    let path = String(rawPath || "").trim();
    if (path === "~") path = "/";
    else if (path.startsWith("~/")) path = path.slice(1);
    const parts = path.startsWith("/") ? [] : cwd.split("/").filter(Boolean);
    for (const part of path.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") parts.pop();
      else parts.push(part);
    }
    return "/" + parts.join("/");
  }

  function getFsNode(root, path) {
    let node = root;
    for (const part of path.split("/").filter(Boolean)) {
      if (!node || node.t !== "d" || !Object.prototype.hasOwnProperty.call(node.c, part)) return null;
      node = node.c[part];
    }
    return node;
  }

  function fsUrl(path, node) {
    const suffix = node && node.t === "d" && path !== "/" ? "/" : "";
    const url = new URL("." + path + suffix, SITE_ROOT_URL);
    if (url.origin !== SITE_ROOT_URL.origin) throw new Error("same-origin paths only");
    return url;
  }

  function formatFsSize(bytes) {
    if (bytes < 1024) return `${bytes}B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}K`;
    return `${(bytes / 1024 / 1024).toFixed(1)}M`;
  }

  function formatFsTime(iso) {
    return iso ? iso.slice(0, 16).replace("T", " ") : "----------------";
  }

  function sortedFsEntries(node) {
    return Object.keys(node.c).sort().map((name) => [name, node.c[name]]);
  }

  function fsNamePart(name, node) {
    return node.t === "d" ? { kind: "dir", text: `${name}/` } : { text: name };
  }

  async function runFsCommand(ctx, windowId, name, args, cwd, options) {
    const operands = args.filter((arg) => !arg.startsWith("-"));
    const unsafe = operands.find(isUnsafeFsPath);
    if (unsafe) return [{ kind: "error", text: `${name}: ${unsafe}: only paths on this site are allowed` }];
    if (name === "pwd") return [{ kind: "output", text: cwd }];

    const root = await loadFs();
    if (name === "ls") return fsList(root, cwd, args);
    if (name === "cd") return fsChangeDirectory(ctx, windowId, root, cwd, operands[0]);
    if (name === "tree") return fsTree(root, cwd, args);
    if (name === "cat") return fsCat(root, cwd, operands);
    if (name === "open") return fsOpen(ctx, root, cwd, operands.join(" "), options);
    return [];
  }

  function fsList(root, cwd, args) {
    const long = args.some((arg) => /^-[a-z]*l/.test(arg));
    const targets = args.filter((arg) => !arg.startsWith("-"));
    const lines = [];
    for (const target of targets.length ? targets : ["."]) {
      const path = resolveFsPath(cwd, target);
      const node = getFsNode(root, path);
      if (!node) {
        lines.push({ kind: "error", text: `ls: cannot access '${target}': No such file or directory` });
        continue;
      }
      if (targets.length > 1) lines.push({ kind: "muted", text: `${path}:` });
      const entries = node.t === "d" ? sortedFsEntries(node) : [[path.split("/").pop(), node]];
      if (!entries.length) continue;
      if (long) {
        for (const [entryName, entry] of entries) {
          const size = entry.t === "d" ? "-" : formatFsSize(entry.s);
          const meta = `${entry.t === "d" ? "d" : "-"}r--r--r--  ${size.padStart(7)}  ${formatFsTime(entry.m)}  `;
          lines.push({ kind: "output", parts: [{ kind: "muted", text: meta }, fsNamePart(entryName, entry)] });
        }
      } else {
        const parts = [];
        entries.forEach(([entryName, entry], index) => {
          if (index) parts.push({ text: "  " });
          parts.push(fsNamePart(entryName, entry));
        });
        lines.push({ kind: "output", parts });
      }
    }
    return lines;
  }

  function fsChangeDirectory(ctx, windowId, root, cwd, target) {
    const path = resolveFsPath(cwd, target || "/");
    const node = getFsNode(root, path);
    if (!node) return [{ kind: "error", text: `cd: no such directory: ${target}` }];
    if (node.t !== "d") return [{ kind: "error", text: `cd: not a directory: ${target}` }];
    ctx.updateWindow(windowId, (windowNode) => ({ ...windowNode, terminalCwd: path }));
    return [];
  }

  function fsTree(root, cwd, args) {
    let depth = FS_TREE_DEPTH;
    let target = ".";
    for (let index = 0; index < args.length; index += 1) {
      if (args[index] === "-L") {
        depth = Math.min(FS_TREE_MAX_DEPTH, Math.max(1, Number(args[index + 1]) || FS_TREE_DEPTH));
        index += 1;
      } else if (!args[index].startsWith("-")) {
        target = args[index];
      }
    }
    const path = resolveFsPath(cwd, target);
    const node = getFsNode(root, path);
    if (!node) return [{ kind: "error", text: `tree: ${target}: No such file or directory` }];
    if (node.t !== "d") return [{ kind: "output", text: path }];
    const lines = [{ kind: "output", parts: [{ kind: "dir", text: path }] }];
    const counts = { dirs: 0, files: 0 };
    const walk = (dir, prefix, level) => {
      const entries = sortedFsEntries(dir);
      entries.forEach(([entryName, entry], index) => {
        const last = index === entries.length - 1;
        counts[entry.t === "d" ? "dirs" : "files"] += 1;
        lines.push({ kind: "output", parts: [{ kind: "muted", text: `${prefix}${last ? "└── " : "├── "}` }, fsNamePart(entryName, entry)] });
        if (entry.t === "d" && level < depth) walk(entry, `${prefix}${last ? "    " : "│   "}`, level + 1);
      });
    };
    walk(node, "", 1);
    lines.push({ kind: "muted", text: `${counts.dirs} directories, ${counts.files} files (depth ${depth})` });
    return lines;
  }

  async function fsCat(root, cwd, operands) {
    if (!operands.length) return [{ kind: "error", text: "Usage: cat <file>" }];
    const lines = [];
    for (const target of operands) {
      const path = resolveFsPath(cwd, target);
      const node = getFsNode(root, path);
      const extension = path.includes(".") ? path.split(".").pop().toLowerCase() : "";
      if (!node) {
        lines.push({ kind: "error", text: `cat: ${target}: No such file or directory` });
      } else if (node.t === "d") {
        lines.push({ kind: "error", text: `cat: ${target}: Is a directory` });
      } else if (!FS_TEXT_EXTENSIONS.has(extension)) {
        lines.push({ kind: "error", text: `cat: ${target}: binary file (${extension || "no extension"}), try \`open ${target}\`` });
      } else {
        const response = await fetch(fsUrl(path, node), { cache: "no-cache", credentials: "same-origin" });
        if (!response.ok) {
          lines.push({ kind: "error", text: `cat: ${target}: HTTP ${response.status}` });
          continue;
        }
        const buffer = await response.arrayBuffer();
        const text = new TextDecoder("utf-8").decode(buffer.slice(0, FS_CAT_LIMIT)).replace(/\r?\n$/, "");
        lines.push({ kind: "file", text });
        if (buffer.byteLength > FS_CAT_LIMIT) {
          lines.push({ kind: "muted", text: `-- truncated: showing ${formatFsSize(FS_CAT_LIMIT)} of ${formatFsSize(buffer.byteLength)}; \`open ${target}\` for the full file --` });
        }
      }
    }
    return lines;
  }

  function fsOpen(ctx, root, cwd, target, options) {
    const forceNew = Boolean(options && options.forceNew);
    const path = resolveFsPath(cwd, target);
    const node = getFsNode(root, path);
    if (!node) return [{ kind: "error", text: `open: ${target}: No such file or directory` }];
    const url = fsUrl(path, node);
    const routed = FS_APP_PREFIXES.find(([prefix]) => (path + "/").startsWith(prefix));
    if (routed) {
      const app = ctx.apps.getApp(routed[1]);
      if (forceNew) {
        ctx.launchApp({ ...app, iframeUrl: url.href }, { intent: "open", placement: "split" });
      } else {
        const existing = typeof ctx.findReusableWindowForApp === "function"
          ? ctx.findReusableWindowForApp(app)
          : null;
        if (existing) {
          ctx.navigateWindow(existing.id, url.href);
          ctx.focusWorkspaceWindow(existing.workspace, existing.id);
        } else {
          ctx.launchApp({ ...app, iframeUrl: url.href }, { intent: "activate", placement: "split" });
        }
      }
      return [{ kind: "output", text: `Opening ${url.pathname} in ${app.title}` }];
    }
    window.open(url.href, "_blank", "noopener");
    return [{ kind: "output", text: `Opening ${url.pathname} in a new tab` }];
  }

  async function complete(ctx, windowId, inputValue) {
    const value = inputValue;
    const tokenStart = value.search(/\S*$/);
    const token = value.slice(tokenStart);
    const head = value.slice(0, tokenStart);
    const isCommand = !head.trim();
    let candidates;
    let base;
    let dirPart = "";

    if (isCommand) {
      base = token;
      candidates = TERMINAL_COMMANDS.filter((name) => name.startsWith(token)).map((name) => ({ name, suffix: " " }));
    } else {
      if (isUnsafeFsPath(token)) return null;
      const root = await loadFs().catch(() => null);
      if (!root) return null;
      const node = ctx.getWindow(windowId);
      if (!node) return null;
      const command = head.trim().split(/\s+/)[0].toLowerCase();
      const slash = token.lastIndexOf("/");
      dirPart = token === "~" ? "~/" : slash >= 0 ? token.slice(0, slash + 1) : "";
      base = token === "~" ? "" : token.slice(slash + 1);
      const dir = getFsNode(root, resolveFsPath(node.terminalCwd || "/", dirPart || "."));
      if (!dir || dir.t !== "d") return null;
      candidates = sortedFsEntries(dir)
        .filter(([name, entry]) => name.startsWith(base) && (command !== "cd" || entry.t === "d"))
        .map(([name, entry]) => ({ name, suffix: entry.t === "d" ? "/" : " " }));
    }

    if (!candidates.length) return null;
    if (candidates.length === 1) {
      return { value: head + dirPart + candidates[0].name + candidates[0].suffix };
    }
    const common = candidates.reduce((prefix, item) => {
      let length = 0;
      while (length < prefix.length && prefix[length] === item.name[length]) length += 1;
      return prefix.slice(0, length);
    }, candidates[0].name);
    if (common.length > base.length) {
      return { value: head + dirPart + common };
    }
    return { lines: [{ kind: "muted", text: candidates.map((item) => item.name + (item.suffix === "/" ? "/" : "")).join("  ") }] };
  }

  window.DesktopTerminal = {
    initialLines,
    execute,
    complete,
  };
})();
