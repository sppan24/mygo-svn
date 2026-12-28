import hljs from "highlight.js";
import { SVNService, type WorkingCopy, type TreeEntry, type LogEntry, type RemoteEntry, type RevisionFile } from "./mygo";

const $ = <T extends HTMLElement = any>(sel: string) => document.querySelector<T>(sel)!;

// 禁用页面右键菜单（主窗口与 Diff 窗口共用）
document.addEventListener("contextmenu", (ev) => ev.preventDefault());

// 自定义右键菜单：只在需要的行上弹出
function showContextMenu(ev: MouseEvent, items: { label: string; action: () => void }[]) {
  ev.preventDefault();
  const menu = $<HTMLDivElement>("#ctx-menu");
  menu.innerHTML = "";
  for (const it of items) {
    const btn = document.createElement("button");
    btn.className = "ctx-item";
    btn.textContent = it.label;
    btn.addEventListener("click", () => {
      menu.hidden = true;
      it.action();
    });
    menu.appendChild(btn);
  }
  menu.hidden = false;
  const { width, height } = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(ev.clientX, innerWidth - width - 4)}px`;
  menu.style.top = `${Math.min(ev.clientY, innerHeight - height - 4)}px`;
}
const hideContextMenu = () => ($("#ctx-menu").hidden = true);
document.addEventListener("mousedown", (ev) => {
  if (!$("#ctx-menu").contains(ev.target as Node)) hideContextMenu();
});
document.addEventListener("scroll", hideContextMenu, true);
document.addEventListener("keydown", (ev) => ev.key === "Escape" && hideContextMenu());
window.addEventListener("blur", hideContextMenu);

const STATUS_LABELS: Record<string, string> = {
  modified: "修改",
  added: "新增",
  deleted: "删除",
  unversioned: "未跟踪",
  missing: "缺失",
  conflicted: "冲突",
  replaced: "替换",
  obstructed: "阻塞",
  external: "外部",
  ignored: "忽略",
  incomplete: "不完整",
  normal: "正常",
  "tree-conflicted": "冲突",
};

const COMMITTABLE = new Set(["modified", "added", "deleted", "replaced", "conflicted", "tree-conflicted", "missing"]);

let wcs: WorkingCopy[] = [];
let current: WorkingCopy | null = null;
let tree: TreeEntry[] = [];
let collapsed = new Set<string>();
let seenDirs = new Set<string>();
let collapsedChanges = new Set<string>();
let seenChangesDirs = new Set<string>();
let selected = new Set<string>();
let activePath: string | null = null;
let busy = false;
let remoteBase = "";
let currentLogs: LogEntry[] = [];
let logTarget: { path: string; relPath: string } | null = null;
let logMoreAvailable = false;
let logLoadingMore = false;
let logLoadSeq = 0;
const LOG_PAGE_SIZE = 50;
let changesView: "tree" | "flat" = "flat";
let logVisible = false;
let logHighlight: string | null = null;

// 每个 tab（全部文件 / 改动文件 / 各版本变更）各自保存一份日志面板状态，切 tab 时整体换入换出
interface LogState {
  activePath: string | null;
  logs: LogEntry[];
  target: { path: string; relPath: string } | null;
  moreAvailable: boolean;
  visible: boolean;
  highlight: string | null;
  title: string;
  scroll: number;
  stale: boolean;
}
const logStates = new Map<string, LogState>();
let logKey = "files";

function tabActivePath(key: string): string | null {
  return key === logKey ? activePath : (logStates.get(key)?.activePath ?? null);
}

function swapLogState(next: string) {
  if (next === logKey) return;
  const prevScroll = $("#log-view").scrollTop;
  logStates.set(logKey, {
    activePath,
    logs: currentLogs,
    target: logTarget,
    moreAvailable: logMoreAvailable,
    visible: logVisible,
    highlight: logHighlight,
    title: $("#detail-title").textContent ?? "",
    scroll: prevScroll,
    stale: false,
  });
  logKey = next;
  // 丢弃上一个 tab 还没返回的日志请求
  logLoadSeq++;
  logLoadingMore = false;
  const saved = logStates.get(next);
  const rev = revisionTabs.find((t) => t.key === next);
  if (saved) {
    ({ activePath, logs: currentLogs, target: logTarget, moreAvailable: logMoreAvailable, visible: logVisible } = saved);
    logHighlight = saved.highlight;
    $("#detail-title").textContent = saved.title;
  } else if (rev) {
    // 新打开的版本 tab 沿用来源 tab 的日志，并高亮该版本
    logHighlight = rev.revision;
  } else {
    activePath = null;
    currentLogs = [];
    logTarget = null;
    logMoreAvailable = false;
    logVisible = false;
    logHighlight = null;
  }
  updateLogPane();
  for (const sel of ["#status-list", "#changes-list"]) {
    $<HTMLDivElement>(sel).querySelectorAll<HTMLElement>(".status-row").forEach((el) => {
      el.classList.toggle("active", el.dataset.path === activePath);
    });
  }
  if (!logVisible) return;
  if (!logTarget || saved?.stale) {
    void loadLog();
    return;
  }
  renderLogs(currentLogs);
  $("#log-view").scrollTop = saved ? saved.scroll : prevScroll;
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

let toastTimer = 0;
function toast(msg: string, isError = false) {
  const el = $("#toast");
  el.textContent = msg;
  el.className = "toast" + (isError ? " error" : "");
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (el.hidden = true), isError ? 4000 : 2200);
}

function showBusy(text: string) {
  $("#busy-text").textContent = text;
  $("#busy").hidden = false;
}

async function runTask<T>(text: string, fn: () => Promise<T>): Promise<T | undefined> {
  if (busy) return;
  busy = true;
  showBusy(text);
  updateButtons();
  try {
    return await fn();
  } catch (e) {
    showMessage("操作失败", errorText(e));
    return undefined;
  } finally {
    busy = false;
    $("#busy").hidden = true;
    updateButtons();
  }
}

function errorText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}

/* ---------- 通用弹窗 ---------- */
let messageResolve: ((ok: boolean) => void) | null = null;
let messageCancelVisible = false;

function showMessage(title: string, body: string, opts: { confirm?: boolean; okLabel?: string; danger?: boolean } = {}): Promise<boolean> {
  $("#message-title").textContent = title;
  $("#message-body").textContent = body;
  const ok = $<HTMLButtonElement>("#message-ok");
  ok.textContent = opts.okLabel || "确定";
  ok.style.background = opts.danger ? "var(--danger)" : "";
  ok.style.borderColor = opts.danger ? "var(--danger)" : "";
  ok.style.color = opts.danger ? "#fff" : "";
  $("#message-cancel").hidden = !opts.confirm;
  $("#message-modal").hidden = false;
  return new Promise<boolean>((resolve) => {
    messageResolve = resolve;
  });
}

function closeMessage(ok: boolean) {
  $("#message-modal").hidden = true;
  const r = messageResolve;
  messageResolve = null;
  r?.(ok);
}

$("#message-ok").addEventListener("click", () => closeMessage(true));
$("#message-cancel").addEventListener("click", () => closeMessage(false));

function openModal(id: string) {
  $(id).hidden = false;
}
function closeModal(id: string) {
  $(id).hidden = true;
}

/* ---------- 工作副本列表 ---------- */
function renderSidebar() {
  const list = $("#wc-list");
  list.innerHTML = "";
  if (wcs.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.style.cssText = "padding: 8px; font-size: 12px;";
    empty.textContent = "暂无记录";
    list.appendChild(empty);
    return;
  }
  for (const wc of wcs) {
    const item = document.createElement("div");
    item.className = "wc-item" + (current && current.path === wc.path ? " active" : "");
    const info = document.createElement("div");
    info.className = "wc-item-info";
    const name = document.createElement("div");
    name.className = "wc-item-name";
    name.textContent = wc.name;
    name.title = wc.path;
    const url = document.createElement("div");
    url.className = "wc-item-url";
    url.textContent = "r" + wc.revision + " · " + wc.url;
    url.title = wc.url;
    info.append(name, url);
    const rm = document.createElement("button");
    rm.className = "wc-remove";
    rm.textContent = "×";
    rm.title = "从列表中移除（不会删除本地文件）";
    rm.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      const ok = await showMessage("移除工作副本", `从列表中移除“${wc.name}”？
本地文件不会被删除。`, { confirm: true, okLabel: "移除" });
      if (!ok) return;
      await SVNService.remove(wc.path);
      wcs = wcs.filter((w) => w.path !== wc.path);
      if (current && current.path === wc.path) {
        current = null;
        tree = [];
        selected.clear();
        activePath = null;
        renderSidebar();
        renderWorkspace();
        return;
      }
      renderSidebar();
    });
    item.append(info, rm);
    item.addEventListener("click", () => selectWorkingCopy(wc));
    list.appendChild(item);
  }
}

async function reloadList() {
  wcs = await SVNService.list();
  if (current) {
    current = wcs.find((w) => w.path === current!.path) || null;
  }
  renderSidebar();
}

async function selectWorkingCopy(wc: WorkingCopy) {
  if (busy) return;
  if (current && current.path === wc.path) return;
  current = wc;
  tree = [];
  collapsed = new Set<string>();
  seenDirs = new Set<string>();
  collapsedChanges = new Set<string>();
  seenChangesDirs = new Set<string>();
  selected.clear();
  activePath = null;
  logVisible = false;
  currentLogs = [];
  logTarget = null;
  logHighlight = null;
  logStates.clear();
  logKey = "files";
  for (const t of revisionTabs) t.btn.remove();
  revisionTabs = [];
  for (const t of fileLogTabs) t.btn.remove();
  fileLogTabs = [];
  activeFileLogKey = null;
  activeRevisionKey = null;
  revisionLoadSeq++;
  $("#revision-list").innerHTML = "";
  $("#revision-empty").hidden = true;
  switchTreeTab("files");
  renderSidebar();
  renderWorkspace();
  if (!current) return;
  await runTask("正在读取状态...", loadStatus);
}

function updateLogPane() {
  $(".detail-pane").hidden = !logVisible;
  $(".content").classList.toggle("log-hidden", !logVisible);
}

function showLogPane() {
  if (logVisible) return;
  logVisible = true;
  updateLogPane();
}

function renderWorkspace() {
  const hasWC = !!current;
  $("#empty").hidden = hasWC;
  $("#workspace").hidden = !hasWC;
  updateLogPane();
  if (!current) return;
  $("#wc-name").textContent = current.name;
  $("#wc-url").textContent = `${current.url} · r${current.revision}`;
  $("#wc-url").title = current.url;
}

/* ---------- 状态列表 ---------- */
function committable(e: EntryLike) {
  return COMMITTABLE.has(e.status);
}
type EntryLike = { path: string; relPath: string; status: string };

function versioned(e: EntryLike) {
  return e.status !== "unversioned" && e.status !== "ignored" && e.status !== "external";
}
function selectable(e: TreeEntry) {
  return e.status !== "normal" && e.status !== "ignored" && e.status !== "external";
}

async function loadStatus() {
  if (!current) return;
  const root = current.path;
  const items = await SVNService.tree(root);
  if (!current || current.path !== root) return;
  // 未纳入版本控制的目录下的条目也标记为未跟踪
  const unversionedDirs = items.filter((e) => e.isDir && e.status === "unversioned").map((e) => e.relPath);
  tree = items.map((e) => {
    if (e.status === "normal" && unversionedDirs.some((d) => e.relPath === d || e.relPath.startsWith(d + "/"))) {
      return { ...e, status: "unversioned" };
    }
    return e;
  });
  // 所有目录都存在后才初始化默认折叠状态
  // 新出现的目录默认收起，只展示第一层
  for (const e of tree) {
    if (e.isDir && !seenDirs.has(e.path)) {
      seenDirs.add(e.path);
      collapsed.add(e.path);
    }
  }
  for (const e of changeEntries()) {
    if (e.isDir && !seenChangesDirs.has(e.path)) {
      seenChangesDirs.add(e.path);
      collapsedChanges.add(e.path);
    }
  }
  selected = new Set(tree.filter((e) => versioned(e) && e.status !== "missing" && e.status !== "normal").map((e) => e.path));
  if (activePath && activePath !== current.path && !tree.some((e) => e.path === activePath)) activePath = null;
  for (const s of logStates.values()) {
    if (s.activePath && s.activePath !== current.path && !tree.some((e) => e.path === s.activePath)) s.activePath = null;
    s.stale = true;
  }
  for (const t of fileLogTabs) {
    t.loaded = false;
    t.error = "";
  }
  if (!$("#filelog-pane").hidden) renderFileLog();
  renderTrees();
  updateButtons();
  if (logVisible) await loadLog();
}

interface TreeNode {
  entry: TreeEntry;
  children: TreeNode[];
}

// 改动文件树：包含有改动的条目及其祖先目录，保持目录层级
function changeEntries(): TreeEntry[] {
  const needed = new Set<string>();
  for (const e of tree) {
    if (e.status === "normal" || e.status === "unversioned") continue;
    needed.add(e.relPath);
    let rel = e.relPath;
    for (let idx = rel.lastIndexOf("/"); idx >= 0; idx = rel.lastIndexOf("/")) {
      rel = rel.slice(0, idx);
      needed.add(rel);
    }
  }
  return tree.filter((e) => needed.has(e.relPath));
}

function buildTree(entries: TreeEntry[], rootEntry?: TreeEntry): TreeNode[] {
  const map = new Map<string, TreeNode>();
  const roots: TreeNode[] = [];
  let rootNode: TreeNode | null = null;
  if (rootEntry) {
    rootNode = { entry: rootEntry, children: [] };
    map.set(".", rootNode);
  }
  for (const e of entries) map.set(e.relPath, { entry: e, children: [] });
  for (const e of entries) {
    const node = map.get(e.relPath)!;
    const idx = e.relPath.lastIndexOf("/");
    if (idx < 0) {
      if (rootNode) rootNode.children.push(node);
      else roots.push(node);
    } else {
      const parent = map.get(e.relPath.slice(0, idx));
      if (parent) parent.children.push(node);
      else roots.push(node);
    }
  }
  const sortNodes = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => {
      if (a.entry.isDir !== b.entry.isDir) return a.entry.isDir ? -1 : 1;
      return a.entry.name.localeCompare(b.entry.name, "zh-CN");
    });
    for (const n of nodes) sortNodes(n.children);
  };
  sortNodes(roots);
  if (rootNode) {
    sortNodes(rootNode.children);
    return [rootNode];
  }
  return roots;
}

function syncCheckboxes() {
  document.querySelectorAll<HTMLElement>(".status-row").forEach((row) => {
    const cb = row.querySelector<HTMLInputElement>("input[type=checkbox]");
    if (cb) cb.checked = selected.has(row.dataset.path!);
  });
}

function renderTreeInto(
  entries: TreeEntry[],
  listSel: string,
  collapsedSet: Set<string>,
  emptySel: string,
  flat = false,
  rootEntry: TreeEntry | null = null,
) {
  const list = $<HTMLDivElement>(listSel);
  list.innerHTML = "";
  $(emptySel).hidden = entries.length > 0 || !!rootEntry;
  const nodes = flat
    ? entries.map((entry) => ({ entry, children: [] as TreeNode[] }))
    : buildTree(entries, rootEntry ?? undefined);

  const renderNodes = (items: TreeNode[], depth: number) => {
    for (const node of items) {
      const e = node.entry;
      const row = document.createElement("div");
      row.className = "status-row" + (e.path === tabActivePath(listSel === "#changes-list" ? "changes" : "files") ? " active" : "") + (e.isDir ? " is-dir" : "");
      row.dataset.path = e.path;

      let checkWrap: HTMLElement;
      if (selectable(e)) {
        const label = document.createElement("label");
        label.className = "check";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = selected.has(e.path);
        cb.addEventListener("click", (ev) => ev.stopPropagation());
        cb.addEventListener("change", () => {
          if (cb.checked) selected.add(e.path);
          else selected.delete(e.path);
          syncCheckboxes();
          updateCheckAll();
          updateButtons();
        });
        label.appendChild(cb);
        checkWrap = label;
      } else {
        const ph = document.createElement("span");
        ph.className = "check-placeholder";
        checkWrap = ph;
      }

      const statusCol = document.createElement("span");
      statusCol.className = "col-status";
      if (e.status !== "normal") {
        const badge = document.createElement("span");
        badge.className = "badge badge-" + e.status;
        badge.textContent = STATUS_LABELS[e.status] || e.status;
        badge.title = e.status;
        statusCol.appendChild(badge);
      }

      const pathEl = document.createElement("span");
      pathEl.className = "col-path path";
      if (!flat && depth > 0) pathEl.style.paddingLeft = depth * 14 + "px";
      const arrow = document.createElement("span");
      const collapsible = e.isDir && !flat;
      arrow.className = "tree-arrow" + (collapsible ? "" : " empty");
      if (collapsible) {
        arrow.textContent = collapsedSet.has(e.path) ? "▸" : "▾";
        arrow.addEventListener("click", (ev) => {
          ev.stopPropagation();
          if (collapsedSet.has(e.path)) collapsedSet.delete(e.path);
          else collapsedSet.add(e.path);
          renderTreeInto(entries, listSel, collapsedSet, emptySel, flat, rootEntry);
        });
      }
      const iconEl = document.createElement("span");
      iconEl.className = "tree-icon";
      iconEl.textContent = e.isDir ? (collapsible && !collapsedSet.has(e.path) ? "📂" : "📁") : "📄";
      const nameEl = document.createElement("span");
      nameEl.className = "tree-name";
      nameEl.textContent = flat ? e.relPath : e.name;
      nameEl.title = e.relPath;
      pathEl.append(arrow, iconEl, nameEl);

      row.append(checkWrap, statusCol, pathEl);
      const select = () => {
        activePath = e.path;
        list.querySelectorAll<HTMLElement>(".status-row").forEach((el) => {
          el.classList.toggle("active", el.dataset.path === activePath);
        });
      };
      row.addEventListener("click", select);
      row.addEventListener("contextmenu", (ev) => {
        select();
        // 未纳入版本控制或尚未提交的文件没有历史
        if (e.isDir || !versioned(e) || e.status === "added") return;
        showContextMenu(ev, [{ label: "在新 tab 中查看文件日志", action: () => openFileLogTab(e) }]);
      });
      row.addEventListener("dblclick", () => {
        if (e.isDir) {
          if (flat) return;
          if (collapsedSet.has(e.path)) collapsedSet.delete(e.path);
          else collapsedSet.add(e.path);
          renderTreeInto(entries, listSel, collapsedSet, emptySel, flat, rootEntry);
          return;
        }
        void openLocalDiff(e);
      });
      list.appendChild(row);
      if (!flat && e.isDir && !collapsedSet.has(e.path) && node.children.length > 0) {
        renderNodes(node.children, depth + 1);
      }
    }
  };
  renderNodes(nodes, 0);
}

type PaneTab = "files" | "changes" | "revision" | "filelog";

function switchTreeTab(tab: PaneTab) {
  swapLogState(
    tab === "revision" ? (activeRevisionKey ?? "files") : tab === "filelog" ? (activeFileLogKey ?? "files") : tab,
  );
  document.querySelectorAll<HTMLButtonElement>(".pane-tab[data-tree-tab]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.treeTab === tab);
  });
  $("#files-pane").hidden = tab !== "files";
  $("#changes-pane").hidden = tab !== "changes";
  $("#revision-pane").hidden = tab !== "revision";
  $("#filelog-pane").hidden = tab !== "filelog";
  for (const t of revisionTabs) {
    t.btn.classList.toggle("active", tab === "revision" && t.key === activeRevisionKey);
  }
  for (const t of fileLogTabs) {
    t.btn.classList.toggle("active", tab === "filelog" && t.key === activeFileLogKey);
  }
  if (tab === "filelog") renderFileLog();
  if (tab === "revision") {
    syncRevisionViewButtons();
    renderRevisionList();
  }
}

document.querySelectorAll<HTMLButtonElement>(".pane-tab[data-tree-tab]").forEach((btn) => {
  btn.addEventListener("click", () => switchTreeTab(btn.dataset.treeTab as PaneTab));
});

function flatChanges(): TreeEntry[] {
  return tree
    .filter((e) => e.status !== "normal" && e.status !== "unversioned")
    .sort((a, b) => a.relPath.localeCompare(b.relPath, "zh-CN"));
}

document.querySelectorAll<HTMLButtonElement>(".view-btn[data-view]").forEach((btn) => {
  btn.addEventListener("click", () => {
    changesView = btn.dataset.view === "flat" ? "flat" : "tree";
    document.querySelectorAll<HTMLButtonElement>(".view-btn[data-view]").forEach((b) => {
      b.classList.toggle("active", b.dataset.view === changesView);
    });
    renderTrees();
  });
});

document.querySelectorAll<HTMLButtonElement>(".view-btn[data-rev-view]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const st = activeRevisionTab();
    if (!st) return;
    st.view = btn.dataset.revView === "tree" ? "tree" : "flat";
    syncRevisionViewButtons();
    renderRevisionList();
  });
});

function rootTreeEntry(): TreeEntry | null {
  if (!current) return null;
  return {
    path: current.path,
    relPath: ".",
    name: current.name,
    isDir: true,
    status: "normal",
    conflicted: false,
  };
}

function renderTrees() {
  const root = rootTreeEntry();
  renderTreeInto(tree, "#status-list", collapsed, "#status-empty", false, root);
  const changes = changesView === "flat" ? flatChanges() : changeEntries();
  renderTreeInto(
    changes,
    "#changes-list",
    collapsedChanges,
    "#changes-empty",
    changesView === "flat",
    changesView === "flat" ? null : root,
  );
  const changedCount = tree.filter((e) => e.status !== "normal" && e.status !== "unversioned").length;
  $("#changes-count").textContent = changedCount > 0 ? String(changedCount) : "";
  updateCheckAll();
}

function updateCheckAll() {
  const all = $<HTMLInputElement>("#check-all");
  const modifiable = tree.filter(selectable);
  all.checked = modifiable.length > 0 && modifiable.every((e) => selected.has(e.path));
  all.indeterminate = !all.checked && modifiable.some((e) => selected.has(e.path));
}

$<HTMLInputElement>("#check-all").addEventListener("change", (ev) => {
  const checked = (ev.target as HTMLInputElement).checked;
  for (const e of tree) {
    if (!selectable(e)) continue;
    if (checked) selected.add(e.path);
    else selected.delete(e.path);
  }
  syncCheckboxes();
  updateCheckAll();
  updateButtons();
});

function selectedEntries(): TreeEntry[] {
  return tree.filter((e) => selected.has(e.path));
}

function updateButtons() {
  const sel = selectedEntries();
  $("#btn-add").disabled = busy || !sel.some((e) => e.status === "unversioned");
  $("#btn-revert").disabled = busy || !sel.some(versioned);
  $("#btn-delete").disabled = busy || sel.length === 0;
  $("#btn-commit").disabled = busy || !sel.some(committable);
  $("#btn-refresh").disabled = busy;
  $("#btn-update").disabled = busy;
  $("#btn-cleanup").disabled = busy;
  $("#btn-log").disabled = busy || !current;
  $("#sel-info").textContent = sel.length > 0 ? `已选 ${sel.length} 项` : "";
}

/* ---------- Diff 窗口与日志 ---------- */
type DiffKind = "add" | "del" | "mod";
let diffBlocks: DiffSeg[] = [];
let diffJumpIndex = -1;

const LANG_BY_EXT: Record<string, string> = {
  java: "java",
  xml: "xml",
  html: "xml",
  js: "javascript",
  mjs: "javascript",
  jsx: "javascript",
  ts: "typescript",
  tsx: "typescript",
  go: "go",
  json: "json",
  css: "css",
  scss: "scss",
  py: "python",
  md: "markdown",
  sql: "sql",
  sh: "bash",
  bash: "bash",
  yml: "yaml",
  yaml: "yaml",
  properties: "properties",
  kt: "kotlin",
  kotlin: "kotlin",
};

function detectDiffLanguage(text: string): string {
  const m = /^Index: (.+)$/m.exec(text);
  const path = m?.[1]?.trim() ?? "";
  const dot = path.lastIndexOf(".");
  if (dot < 0) return "";
  return LANG_BY_EXT[path.slice(dot + 1).toLowerCase()] ?? "";
}

// 把 highlight.js 的整段 HTML 按行切分，并保持跨行 span 的闭合
function splitHighlightedLines(html: string): string[] {
  const lines: string[] = [];
  const stack: string[] = [];
  let cur = "";
  let i = 0;
  while (i < html.length) {
    if (html.startsWith("<span", i)) {
      const end = html.indexOf(">", i);
      if (end < 0) {
        cur += html.slice(i);
        break;
      }
      const tag = html.slice(i, end + 1);
      const m = /class="([^"]*)"/.exec(tag);
      stack.push(m?.[1] ?? "");
      cur += tag;
      i = end + 1;
    } else if (html.startsWith("</span>", i)) {
      stack.pop();
      cur += "</span>";
      i += 7;
    } else if (html[i] === "\n") {
      for (let k = stack.length - 1; k >= 0; k--) cur += "</span>";
      lines.push(cur);
      cur = stack.map((c) => `<span class="${c}">`).join("");
      i++;
    } else {
      let next = html.length;
      const lt = html.indexOf("<", i);
      const nl = html.indexOf("\n", i);
      if (lt >= 0) next = Math.min(next, lt);
      if (nl >= 0) next = Math.min(next, nl);
      cur += html.slice(i, next);
      i = next;
    }
  }
  lines.push(cur);
  return lines;
}

function highlightCodeLines(code: string, language: string): string[] | null {
  if (!language || !hljs.getLanguage(language)) return null;
  try {
    const html = hljs.highlight(code, { language, ignoreIllegals: true }).value;
    return splitHighlightedLines(html);
  } catch {
    return null;
  }
}

type WordMark = [start: number, end: number, kind: DiffKind];

// 仿 IDEA ByWord：对整个修改块按词做 LCS，得出两侧每行的词级改动（新增/删除/修改）
// inner=false 表示两侧没有共同的词，此时按整行着色即可
// shortcut: 词数乘积超过 2e6 时放弃词级对比，只按整行着色；遇到超大改动块再换 Myers 算法
function wordFragments(oldLines: string[], newLines: string[]): { inner: boolean; old: WordMark[][]; new: WordMark[][] } | null {
  type Tok = { t: string; line: number; start: number; ws: boolean };
  const tokenize = (lines: string[]) => {
    const toks: Tok[] = [];
    lines.forEach((l, line) => {
      for (const m of l.matchAll(/[\p{L}\p{N}_]+|\s+|[^]/gu)) {
        toks.push({ t: m[0], line, start: m.index ?? 0, ws: /^\s/.test(m[0]) });
      }
    });
    return toks;
  };
  const a = tokenize(oldLines);
  const b = tokenize(newLines);
  const n = a.length;
  const m = b.length;
  if (n * m > 2_000_000) return null;
  const w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = a[i]!.t === b[j]!.t ? dp[(i + 1) * w + j + 1]! + 1 : Math.max(dp[(i + 1) * w + j]!, dp[i * w + j + 1]!);
    }
  }
  const old: WordMark[][] = oldLines.map(() => []);
  const neu: WordMark[][] = newLines.map(() => []);
  // 未匹配的连续词按行收成一个区间，去掉首尾空白
  const toRanges = (toks: Tok[], out: WordMark[][], kind: DiffKind) => {
    const byLine = new Map<number, Tok[]>();
    for (const t of toks) if (!t.ws) byLine.set(t.line, [...(byLine.get(t.line) ?? []), t]);
    for (const [line, ts] of byLine) {
      const first = ts[0]!;
      const last = ts[ts.length - 1]!;
      out[line]!.push([first.start, last.start + last.t.length, kind]);
    }
  };
  let ga: Tok[] = [];
  let gb: Tok[] = [];
  let inner = false;
  const flush = () => {
    const sa = ga.some((t) => !t.ws);
    const sb = gb.some((t) => !t.ws);
    if (sa || sb) {
      const kind: DiffKind = !sa ? "add" : !sb ? "del" : "mod";
      toRanges(ga, old, kind);
      toRanges(gb, neu, kind);
    }
    ga = [];
    gb = [];
  };
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i]!.t === b[j]!.t) {
      flush();
      if (!a[i]!.ws) inner = true;
      i++;
      j++;
    } else if (j >= m || (i < n && dp[(i + 1) * w + j]! >= dp[i * w + j + 1]!)) {
      ga.push(a[i++]!);
    } else {
      gb.push(b[j++]!);
    }
  }
  flush();
  return { inner, old, new: neu };
}

// 在已高亮的代码元素里，把字符区间 [start, end) 包进 .diff-word
function markRange(el: HTMLElement, start: number, end: number, kind: DiffKind) {
  if (end <= start) return;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  let pos = 0;
  for (const node of nodes) {
    const len = node.data.length;
    const s = Math.max(start, pos);
    const e = Math.min(end, pos + len);
    if (s < e) {
      const mid = node.splitText(s - pos);
      mid.splitText(e - s);
      const mark = document.createElement("span");
      mark.className = "diff-word " + kind;
      mid.replaceWith(mark);
      mark.appendChild(mid);
    }
    pos += len;
  }
}

function renderDiffInto(view: HTMLElement, text: string, headerEl: HTMLDivElement) {

  type DiffLineRow = {
    num: number;
    text: string;
    cls: "ctx" | "del" | "add";
    hi?: number;
    kind?: DiffKind;
    inner?: boolean;
    marks?: WordMark[];
  };
  type DiffExtra = { text: string; cls: string };
  type AlignedRow = { left: DiffLineRow | null; right: DiffLineRow | null };
  type DiffSection = {
    headers: string[];
    rows: AlignedRow[];
    oldRows: DiffLineRow[];
    newRows: DiffLineRow[];
    extra: DiffExtra[];
  };

  const lines = text.split("\n");
  const headerLines: string[] = [];
  const sections: DiffSection[] = [];
  const pending: string[] = [];
  let curSection: DiffSection | null = null;
  let anyContentSeen = false;
  let inHunk = false;
  let inProperty = false;
  let oldNo = 0;
  let newNo = 0;
  let pendingDels: DiffLineRow[] = [];
  let pendingAdds: DiffLineRow[] = [];

  const flushChange = (sec: DiffSection | null) => {
    if (sec && (pendingDels.length > 0 || pendingAdds.length > 0)) {
      // 同 IDEA：只有删除为灰、只有新增为绿、两侧都有为蓝（修改）
      const kind: DiffKind = pendingDels.length === 0 ? "add" : pendingAdds.length === 0 ? "del" : "mod";
      const frags =
        kind === "mod" ? wordFragments(pendingDels.map((r) => r.text), pendingAdds.map((r) => r.text)) : null;
      const inner = frags?.inner ?? false;
      pendingDels.forEach((r, i) => Object.assign(r, { kind, inner, marks: inner ? frags?.old[i] : undefined }));
      pendingAdds.forEach((r, i) => Object.assign(r, { kind, inner, marks: inner ? frags?.new[i] : undefined }));
      const n = Math.max(pendingDels.length, pendingAdds.length);
      for (let i = 0; i < n; i++) {
        sec.rows.push({ left: pendingDels[i] ?? null, right: pendingAdds[i] ?? null });
      }
    }
    pendingDels = [];
    pendingAdds = [];
  };
  const startContent = () => {
    if (curSection) return curSection;
    curSection = { headers: [], rows: [], oldRows: [], newRows: [], extra: [] };
    sections.push(curSection);
    if (!anyContentSeen) headerLines.push(...pending);
    else curSection.headers.push(...pending);
    pending.length = 0;
    return curSection;
  };
  const beginNewSection = () => {
    if (curSection && (curSection.rows.length > 0 || curSection.extra.length > 0)) {
      flushChange(curSection);
      curSection = null;
    }
    inHunk = false;
    inProperty = false;
  };
  const pushHeaderLine = (line: string) => {
    beginNewSection();
    pending.push(line);
  };

  for (const line of lines) {
    if (line.startsWith("Index: ")) {
      pushHeaderLine(line);
      continue;
    }
    if (!inHunk && line.startsWith("====")) {
      pushHeaderLine(line);
      continue;
    }
    if (!inHunk && (line.startsWith("--- ") || line.startsWith("+++ "))) {
      pushHeaderLine(line);
      continue;
    }
    if (line.startsWith("Property changes on:")) {
      beginNewSection();
      const sec = startContent();
      inProperty = true;
      anyContentSeen = true;
      sec.extra.push({ text: line, cls: "meta" });
      continue;
    }
    if (inProperty) {
      startContent().extra.push({ text: line, cls: "hunk" });
      continue;
    }
    if (line.startsWith("@@")) {
      flushChange(curSection);
      startContent();
      inHunk = true;
      anyContentSeen = true;
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (m) {
        oldNo = Number(m[1]);
        newNo = Number(m[2]);
      }
      continue;
    }
    if (line.startsWith("-")) {
      const sec = startContent();
      anyContentSeen = true;
      const row: DiffLineRow = { num: oldNo++, text: line.slice(1), cls: "del" };
      row.hi = sec.oldRows.length;
      sec.oldRows.push(row);
      pendingDels.push(row);
      continue;
    }
    if (line.startsWith("+")) {
      const sec = startContent();
      anyContentSeen = true;
      const row: DiffLineRow = { num: newNo++, text: line.slice(1), cls: "add" };
      row.hi = sec.newRows.length;
      sec.newRows.push(row);
      pendingAdds.push(row);
      continue;
    }
    if (line.startsWith(" ")) {
      flushChange(curSection);
      const sec = startContent();
      anyContentSeen = true;
      const content = line.slice(1);
      const left: DiffLineRow = { num: oldNo++, text: content, cls: "ctx" };
      left.hi = sec.oldRows.length;
      sec.oldRows.push(left);
      const right: DiffLineRow = { num: newNo++, text: content, cls: "ctx" };
      right.hi = sec.newRows.length;
      sec.newRows.push(right);
      sec.rows.push({ left, right });
      continue;
    }
    if (line.startsWith("\\")) {
      flushChange(curSection);
      startContent().extra.push({ text: line, cls: "meta" });
      continue;
    }
    if (line !== "") {
      flushChange(curSection);
      const sec = startContent();
      anyContentSeen = true;
      sec.extra.push({ text: line, cls: "" });
    }
  }
  if (curSection) flushChange(curSection);
  if (pending.length > 0) headerLines.push(...pending);

  if (headerLines.length > 0) {
    headerEl.textContent = headerLines.join("\n");
    headerEl.hidden = false;
  } else {
    headerEl.textContent = "";
    headerEl.hidden = true;
  }

  // 整理成「未改动段 / 改动段 / 标题行」的序列，交给并排布局
  const language = detectDiffLanguage(text);
  const doc: DiffDocItem[] = [];
  let foldId = 0;
  for (const sec of sections) {
    for (const h of sec.headers) doc.push({ type: "banner", line: { text: h, cls: "meta" } });
    const oldHtml = highlightCodeLines(sec.oldRows.map((r) => r.text).join("\n"), language);
    const newHtml = highlightCodeLines(sec.newRows.map((r) => r.text).join("\n"), language);
    const side = (r: DiffLineRow, html: string[] | null): DiffSideLine => ({
      num: r.num,
      text: r.text,
      html: html?.[r.hi ?? -1],
      kind: r.kind,
      inner: r.inner,
      marks: r.marks,
    });
    const isCtx = (row: AlignedRow) => !row.left?.kind && !row.right?.kind;
    const hasHunk = !sec.rows.every(isCtx);
    for (let s = 0; s < sec.rows.length; ) {
      const ctx = isCtx(sec.rows[s]!);
      let e = s;
      while (e < sec.rows.length && isCtx(sec.rows[e]!) === ctx) e++;
      const rows = sec.rows.slice(s, e);
      const left = rows.flatMap((r) => (r.left ? [side(r.left, oldHtml)] : []));
      const right = rows.flatMap((r) => (r.right ? [side(r.right, newHtml)] : []));
      if (ctx) {
        doc.push({ type: "ctx", id: foldId++, left, right, foldable: hasHunk, atStart: s === 0, atEnd: e === sec.rows.length });
      } else {
        doc.push({ type: "hunk", kind: (rows[0]!.left ?? rows[0]!.right)!.kind!, left, right });
      }
      s = e;
    }
    for (const ex of sec.extra) doc.push({ type: "banner", line: { text: ex.text, cls: ex.cls } });
  }
  diffDoc = doc;
  diffExpanded = new Set();
  layoutDiff(view);
  view.scrollTop = 0;
  applyDiffScroll();
  diffJumpIndex = -1;
  updateDiffNav();
  drawDiffOverview();
}

/* ---------- 并排 Diff 布局（同 IDEA / Winc） ----------
 * 两侧各自排列自己的行，不插入占位空行：一段改动左侧占 a 行、右侧占 b 行，中间用 S 形连接带对应。
 * 滚动位置是两侧共用的坐标：未改动的内容两侧逐行对应，每段改动按行数较多的一侧计算，段内按比例换算。
 * 改动类型：只有右侧有为新增（绿），只有左侧有为删除（灰），两侧都有为修改（蓝）。
 */
const DIFF_ROW_H = 20;
const DIFF_CONTEXT = 4; // 折叠时改动前后各保留的未改动行数

type DiffSideLine = {
  num?: number;
  text: string;
  html?: string;
  kind?: DiffKind;
  inner?: boolean;
  marks?: WordMark[];
  cls?: string;
  foldId?: number;
};
type DiffDocItem =
  | { type: "banner"; line: DiffSideLine }
  | { type: "ctx"; id: number; left: DiffSideLine[]; right: DiffSideLine[]; foldable: boolean; atStart: boolean; atEnd: boolean }
  | { type: "hunk"; kind: DiffKind; left: DiffSideLine[]; right: DiffSideLine[] };
// 共用坐标中的一段：[pos, pos+len) 对应左侧 [l0, l0+ln)、右侧 [r0, r0+rn)
type DiffSeg = { pos: number; len: number; l0: number; ln: number; r0: number; rn: number; kind?: DiffKind };

let diffDoc: DiffDocItem[] = [];
let diffExpanded = new Set<number>();
let diffSegs: DiffSeg[] = [];
let diffTotal = 0;
let dv: {
  view: HTMLElement;
  spacer: HTMLDivElement;
  viewport: HTMLDivElement;
  rows: HTMLDivElement[][]; // [左侧代码, 左侧行号], [右侧代码, 右侧行号]
  rowEls: HTMLElement[][][];
  codes: HTMLDivElement[];
  ribbon: SVGSVGElement;
} | null = null;
let diffScrollFrame = 0;

function layoutDiff(view: HTMLElement) {
  const L: DiffSideLine[] = [];
  const R: DiffSideLine[] = [];
  const segs: DiffSeg[] = [];
  let pos = 0;
  const same = (l: DiffSideLine[], r: DiffSideLine[]) => {
    if (l.length === 0) return;
    segs.push({ pos, len: l.length, l0: L.length, ln: l.length, r0: R.length, rn: r.length });
    L.push(...l);
    R.push(...r);
    pos += l.length;
  };
  for (const b of diffDoc) {
    if (b.type === "banner") {
      same([b.line], [b.line]);
    } else if (b.type === "hunk") {
      const len = Math.max(b.left.length, b.right.length);
      segs.push({ pos, len, l0: L.length, ln: b.left.length, r0: R.length, rn: b.right.length, kind: b.kind });
      L.push(...b.left);
      R.push(...b.right);
      pos += len;
    } else {
      // 文件开头只保留改动前的上下文，结尾只保留改动后的上下文；只隐藏一行时不折叠
      const n = b.left.length;
      const head = b.atStart ? 0 : DIFF_CONTEXT;
      const tail = b.atEnd ? 0 : DIFF_CONTEXT;
      if (b.foldable && !diffExpanded.has(b.id) && n > head + tail + 1) {
        same(b.left.slice(0, head), b.right.slice(0, head));
        const fold: DiffSideLine = { text: `⋯ ${n - head - tail} 行未更改，点击展开`, cls: "fold", foldId: b.id };
        same([fold], [fold]);
        same(b.left.slice(n - tail), b.right.slice(n - tail));
      } else {
        same(b.left, b.right);
      }
    }
  }
  diffSegs = segs;
  diffTotal = pos;

  const svgNS = "http://www.w3.org/2000/svg";
  view.innerHTML = "";
  const spacer = document.createElement("div");
  spacer.className = "dv-spacer";
  const viewport = document.createElement("div");
  viewport.className = "dv-viewport";
  const pane = (cls: string) => {
    const p = document.createElement("div");
    p.className = cls;
    const rows = document.createElement("div");
    rows.className = "dv-rows";
    p.appendChild(rows);
    return [p, rows] as const;
  };
  const [codeL, rowsCodeL] = pane("dv-code left");
  const [gutL, rowsGutL] = pane("dv-gutter left");
  const [gutR, rowsGutR] = pane("dv-gutter right");
  const [codeR, rowsCodeR] = pane("dv-code right");
  const ribbon = document.createElementNS(svgNS, "svg");
  ribbon.setAttribute("class", "dv-ribbon");
  viewport.append(codeL, gutL, ribbon, gutR, codeR);
  spacer.appendChild(viewport);
  view.appendChild(spacer);

  const build = (lines: DiffSideLine[], codeRows: HTMLDivElement, gutRows: HTMLDivElement) => {
    const codeEls: HTMLElement[] = [];
    const gutEls: HTMLElement[] = [];
    const codeFrag = document.createDocumentFragment();
    const gutFrag = document.createDocumentFragment();
    for (const s of lines) {
      const cls = "dv-row" + (s.kind ? " " + s.kind : "") + (s.inner ? " inner" : "") + (s.cls ? " " + s.cls : "");
      const code = document.createElement("div");
      code.className = cls;
      if (s.html !== undefined) code.innerHTML = s.html;
      else code.textContent = s.text;
      for (const [a, b, k] of s.marks ?? []) markRange(code, a, b, k);
      const gut = document.createElement("div");
      gut.className = cls;
      gut.textContent = s.num === undefined ? "" : String(s.num);
      if (s.foldId !== undefined) {
        const id = s.foldId;
        const expand = () => {
          diffExpanded.add(id);
          const top = view.scrollTop;
          layoutDiff(view);
          view.scrollTop = top;
          applyDiffScroll();
          drawDiffOverview();
        };
        code.addEventListener("click", expand);
        gut.addEventListener("click", expand);
      }
      codeFrag.appendChild(code);
      gutFrag.appendChild(gut);
      codeEls.push(code);
      gutEls.push(gut);
    }
    codeRows.appendChild(codeFrag);
    gutRows.appendChild(gutFrag);
    return [codeEls, gutEls];
  };
  const elsL = build(L, rowsCodeL, rowsGutL);
  const elsR = build(R, rowsCodeR, rowsGutR);

  // 一侧没有行的改动：在该侧的插入位置画一条横线
  for (const seg of segs) {
    if (!seg.kind) continue;
    const marks: [number, number, HTMLDivElement[]][] = [];
    if (seg.ln === 0) marks.push([seg.l0, 0, [rowsCodeL, rowsGutL]]);
    if (seg.rn === 0) marks.push([seg.r0, 0, [rowsCodeR, rowsGutR]]);
    for (const [at, , containers] of marks) {
      for (const c of containers) {
        const line = document.createElement("div");
        line.className = "dv-insert " + seg.kind;
        line.style.top = `${at * DIFF_ROW_H}px`;
        c.appendChild(line);
      }
    }
  }

  // 两侧横向滚动保持一致
  let syncing = false;
  const syncX = (from: HTMLDivElement, to: HTMLDivElement) =>
    from.addEventListener("scroll", () => {
      if (syncing) return;
      syncing = true;
      to.scrollLeft = from.scrollLeft;
      syncing = false;
    });
  syncX(codeL, codeR);
  syncX(codeR, codeL);

  dv = {
    view,
    spacer,
    viewport,
    rows: [
      [rowsCodeL, rowsGutL],
      [rowsCodeR, rowsGutR],
    ],
    rowEls: [elsL, elsR],
    codes: [codeL, codeR],
    ribbon,
  };
  diffBlocks = segs.filter((s) => s.kind);
  sizeDiffViewport();
}

function sizeDiffViewport() {
  if (!dv) return;
  const h = dv.view.clientHeight;
  dv.viewport.style.height = `${h}px`;
  dv.spacer.style.height = `${Math.max(h, diffTotal * DIFF_ROW_H)}px`;
}

// 共用坐标 pos（行）在某一侧对应的行号（可为小数）
function diffSideAt(side: 0 | 1, pos: number): number {
  let lo = 0;
  let hi = diffSegs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (diffSegs[mid]!.pos <= pos) lo = mid;
    else hi = mid - 1;
  }
  const seg = diffSegs[lo];
  if (!seg) return pos;
  const [s0, sn] = side === 0 ? [seg.l0, seg.ln] : [seg.r0, seg.rn];
  const t = pos - seg.pos;
  if (t >= seg.len) return s0 + sn + (t - seg.len);
  return s0 + (t * sn) / seg.len;
}

function applyDiffScroll() {
  if (!dv) return;
  const pos = dv.view.scrollTop / DIFF_ROW_H;
  const off = [diffSideAt(0, pos) * DIFF_ROW_H, diffSideAt(1, pos) * DIFF_ROW_H] as const;
  dv.rows.forEach((pair, side) => {
    for (const el of pair) el.style.transform = `translateY(${-off[side]!}px)`;
  });
  // 连接带：从左侧改动的上下沿过渡到右侧改动的上下沿
  const w = dv.ribbon.clientWidth;
  const h = dv.viewport.clientHeight;
  const c = w / 2;
  let svg = "";
  for (const seg of diffBlocks) {
    const lt = seg.l0 * DIFF_ROW_H - off[0];
    const lb = (seg.l0 + seg.ln) * DIFF_ROW_H - off[0];
    const rt = seg.r0 * DIFF_ROW_H - off[1];
    const rb = (seg.r0 + seg.rn) * DIFF_ROW_H - off[1];
    if (Math.max(lb, rb) < 0 || Math.min(lt, rt) > h) continue;
    svg += `<path class="dv-band ${seg.kind}" d="M0 ${lt}C${c} ${lt} ${c} ${rt} ${w} ${rt}L${w} ${rb}C${c} ${rb} ${c} ${lb} 0 ${lb}Z"/>`;
  }
  dv.ribbon.innerHTML = svg;
}

function onDiffScroll() {
  cancelAnimationFrame(diffScrollFrame);
  diffScrollFrame = requestAnimationFrame(applyDiffScroll);
}

function onDiffResize() {
  sizeDiffViewport();
  applyDiffScroll();
  drawDiffOverview();
}

// 仿 IDEA 滚动条标记：按差异块在共用坐标中的位置画到右侧窄条上，点击跳转
function drawDiffOverview() {
  const ov = $<HTMLDivElement>("#native-diff-overview");
  const view = $<HTMLDivElement>("#native-diff-content");
  if (!ov || !view) return;
  ov.innerHTML = "";
  const vr = view.getBoundingClientRect();
  ov.style.top = `${vr.top}px`;
  ov.style.height = `${vr.height}px`;
  if (diffTotal === 0) return;
  const scale = vr.height / diffTotal;
  diffBlocks.forEach((b, i) => {
    const mark = document.createElement("div");
    mark.className = "diff-overview-mark " + b.kind;
    mark.style.top = `${b.pos * scale}px`;
    mark.style.height = `${Math.max(3, b.len * scale)}px`;
    mark.addEventListener("click", () => jumpToDiff(i));
    ov.appendChild(mark);
  });
}

function updateDiffNav() {
  const nav = $("#native-diff-nav");
  if (!nav) return;
  nav.hidden = diffBlocks.length === 0;
  $("#diff-nav-count").textContent =
    diffJumpIndex < 0 ? `${diffBlocks.length} 处` : `${diffJumpIndex + 1}/${diffBlocks.length}`;
}

function jumpDiff(delta: number) {
  const n = diffBlocks.length;
  if (n === 0) return;
  jumpToDiff(diffJumpIndex < 0 ? (delta > 0 ? 0 : n - 1) : (diffJumpIndex + delta + n) % n);
}

function jumpToDiff(index: number) {
  const seg = diffBlocks[index];
  if (!seg || !dv) return;
  diffJumpIndex = index;
  // 标出当前跳转到的改动
  dv.view.querySelectorAll(".dv-row.current").forEach((el) => el.classList.remove("current"));
  dv.rowEls[0]!.forEach((els) => els.slice(seg.l0, seg.l0 + seg.ln).forEach((el) => el.classList.add("current")));
  dv.rowEls[1]!.forEach((els) => els.slice(seg.r0, seg.r0 + seg.rn).forEach((el) => el.classList.add("current")));
  dv.view.scrollTo({ top: Math.max(0, (seg.pos - 3) * DIFF_ROW_H), behavior: "smooth" });
  updateDiffNav();
}

$<HTMLButtonElement>("#diff-prev-btn").addEventListener("click", () => jumpDiff(-1));
$<HTMLButtonElement>("#diff-next-btn").addEventListener("click", () => jumpDiff(1));

async function showDiffText(title: string, text: string) {
  try {
    // 同一工作副本中标题相同（同一文件、同一版本）的 Diff 复用同一个窗口
    await SVNService.openDiffWindow(`${current?.path ?? ""}::${title}`, title, text);
  } catch (e) {
    await showMessage("打开 Diff 窗口失败", errorText(e));
  }
}

async function openLocalDiff(entry: TreeEntry) {
  if (entry.status === "ignored") {
    await showMessage("无法查看差异", "已忽略的文件不显示差异");
    return;
  }
  if (entry.status === "missing") {
    await showMessage("无法查看差异", "文件已缺失，可还原或标记删除");
    return;
  }
  try {
    const text = await SVNService.diff(entry.path);
    if (text.trim() === "没有本地差异") {
      await showMessage("没有本地差异", "该文件没有本地差异（可在日志中查看版本变更）");
      return;
    }
    await showDiffText(entry.relPath, text);
  } catch (e) {
    await showMessage("查看 Diff 失败", errorText(e));
  }
}

const ACTION_LABELS: Record<string, string> = { A: "新增", M: "修改", D: "删除", R: "替换" };

type RevStatusDisplay = { label: string; cls: string; source?: string };

// 带 copyfrom 的新增/替换：同一次提交中来源路径被删除则识别为移动，否则为复制
// 工作副本 URL 相对仓库根的前缀，用于把仓库路径裁成从当前工作副本开始的相对路径
function wcRepoPrefix(wc: WorkingCopy | null): string {
  if (!wc || !wc.url || !wc.repoRoot) return "";
  const url = decodeURIComponent(wc.url).replace(/\/+$/, "");
  const root = decodeURIComponent(wc.repoRoot).replace(/\/+$/, "");
  if (!url.startsWith(root + "/")) return "";
  return url.slice(root.length);
}

function inWcScope(prefix: string, repoPath: string): boolean {
  if (!prefix) return true;
  const p = "/" + repoPath.replace(/^\/+/, "");
  return p === prefix || p.startsWith(prefix + "/");
}

function relToWc(prefix: string, repoPath: string): string {
  const p = "/" + repoPath.replace(/^\/+/, "");
  if (prefix && p === prefix) return ".";
  if (prefix && p.startsWith(prefix + "/")) return p.slice(prefix.length + 1);
  return p.replace(/^\/+/, "");
}

function revisionStatusDisplay(f: RevisionFile, all: RevisionFile[], prefix: string): RevStatusDisplay {
  if ((f.action === "A" || f.action === "R") && f.copyFromPath) {
    const src = f.copyFromPath.replace(/^\/+/, "");
    const isMove = all.some((o) => o.action === "D" && o.path.replace(/^\/+/, "") === src);
    const source = relToWc(prefix, f.copyFromPath);
    return isMove
      ? { label: "移动", cls: "MV", source }
      : { label: "复制", cls: "CP", source };
  }
  return { label: ACTION_LABELS[f.action] || f.action, cls: f.action };
}

// 整次提交的 diff 文本按 "Index: " 切分成单文件片段
function extractDiffSection(full: string, repoPath: string, isDir: boolean): string | null {
  const target = repoPath.replace(/^\/+/, "").replace(/\/+$/, "");
  const sections: { path: string; text: string }[] = [];
  let cur: string[] | null = null;
  let curPath = "";
  for (const line of full.split("\n")) {
    if (line.startsWith("Index: ")) {
      if (cur) sections.push({ path: curPath, text: cur.join("\n") });
      curPath = line.slice(7).trim();
      cur = [line];
    } else if (cur) {
      cur.push(line);
    }
  }
  if (cur) sections.push({ path: curPath, text: cur.join("\n") });
  if (isDir) {
    const parts = sections.filter((s) => s.path === target || s.path.startsWith(target + "/"));
    return parts.length > 0 ? parts.map((s) => s.text).join("\n") : null;
  }
  const exact = sections.find((s) => s.path === target);
  if (exact) return exact.text;
  const name = target.split("/").pop() || target;
  const fuzzy = sections.find((s) => s.path.endsWith("/" + target) || target.endsWith("/" + s.path) || s.path.split("/").pop() === name);
  return fuzzy ? fuzzy.text : null;
}

interface RevisionTabState {
  key: string;
  revision: string;
  lookupPath: string;
  wcRoot: string;
  wcPrefix: string;
  files: RevisionFile[];
  loaded: boolean;
  error: string;
  collapsed: Set<string>;
  seenDirs: Set<string>;
  activeFile: string | null;
  view: "tree" | "flat";
  fullDiff: Promise<string> | null;
  loadSeq: number;
  btn: HTMLButtonElement;
  label: HTMLSpanElement;
}

let revisionTabs: RevisionTabState[] = [];
let activeRevisionKey: string | null = null;
let revisionLoadSeq = 0;

function activeRevisionTab(): RevisionTabState | null {
  return revisionTabs.find((t) => t.key === activeRevisionKey) || null;
}

function syncRevisionViewButtons() {
  const st = activeRevisionTab();
  const view = st ? st.view : "flat";
  document.querySelectorAll<HTMLButtonElement>(".view-btn[data-rev-view]").forEach((b) => {
    b.classList.toggle("active", b.dataset.revView === view);
  });
}

function switchRevisionTab(key: string) {
  if (!revisionTabs.some((t) => t.key === key)) return;
  activeRevisionKey = key;
  switchTreeTab("revision");
}

async function openRevisionChanges(path: string, revision: string) {
  const wcRoot = current ? current.path : "";
  const key = `${wcRoot}::${revision}`;
  let st = revisionTabs.find((t) => t.key === key);
  if (!st) {
    const btn = document.createElement("button");
    btn.className = "pane-tab";
    const label = document.createElement("span");
    label.textContent = `r${revision} 变更`;
    const close = document.createElement("span");
    close.className = "tab-close";
    close.title = "关闭";
    close.textContent = "×";
    btn.append(label, close);
    const state: RevisionTabState = {
      key,
      revision,
      lookupPath: path,
      wcRoot,
      wcPrefix: wcRepoPrefix(current),
      files: [],
      loaded: false,
      error: "",
      collapsed: new Set<string>(),
      seenDirs: new Set<string>(),
      activeFile: null,
      view: "flat",
      fullDiff: null,
      loadSeq: 0,
      btn,
      label,
    };
    close.addEventListener("click", (ev: MouseEvent) => {
      ev.stopPropagation();
      closeRevisionTab(state.key);
    });
    btn.addEventListener("click", () => switchRevisionTab(state.key));
    revisionTabs.push(state);
    $<HTMLSpanElement>("#revision-tabs").appendChild(btn);
    st = state;
  }
  activeRevisionKey = key;
  if (st.loaded) {
    switchTreeTab("revision");
    return;
  }
  st.error = "";
  const seq = ++revisionLoadSeq;
  st.loadSeq = seq;
  switchTreeTab("revision");
  try {
    const files = await SVNService.revisionFiles(st.wcRoot || path, revision);
    if (!revisionTabs.includes(st) || st.loadSeq !== seq) return;
    st.loaded = true;
    st.files = files.filter((f) => inWcScope(st.wcPrefix, f.path));
    st.label.textContent = `r${revision} 变更 (${st.files.length})`;
    if (activeRevisionKey === key && !$("#revision-pane").hidden) renderRevisionList();
  } catch (e) {
    if (!revisionTabs.includes(st) || st.loadSeq !== seq) return;
    st.loaded = false;
    st.error = errorText(e);
    st.label.textContent = `r${revision} 变更`;
    if (activeRevisionKey === key && !$("#revision-pane").hidden) renderRevisionList();
  }
}

function closeRevisionTab(key: string) {
  const idx = revisionTabs.findIndex((t) => t.key === key);
  if (idx < 0) return;
  const [removed] = revisionTabs.splice(idx, 1);
  removed?.btn.remove();
  if (activeRevisionKey === key) {
    const next = revisionTabs[idx] ?? revisionTabs[idx - 1] ?? null;
    activeRevisionKey = next ? next.key : null;
    if (!$("#revision-pane").hidden) switchTreeTab(next ? "revision" : "changes");
  }
  logStates.delete(key);
}

interface RevNode {
  key: string;
  name: string;
  isDir: boolean;
  file: RevisionFile | null;
  children: RevNode[];
}

function buildRevisionTree(files: RevisionFile[], prefix: string, rootName: string): RevNode[] {
  const root: RevNode = { key: ".", name: rootName, isDir: true, file: null, children: [] };
  const map = new Map<string, RevNode>();
  map.set("", root);
  for (const f of files) {
    const rel = relToWc(prefix, f.path).replace(/\/+$/, "");
    if (!rel) continue;
    if (rel === ".") {
      root.file = f;
      root.isDir = f.kind === "dir";
      continue;
    }
    const parts = rel.split("/");
    let key = "";
    let parent = root;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] ?? "";
      key = key ? key + "/" + part : part;
      const isLast = i === parts.length - 1;
      let node = map.get(key);
      if (!node) {
        node = { key, name: part, isDir: isLast ? f.kind === "dir" : true, file: null, children: [] };
        map.set(key, node);
        parent.children.push(node);
      }
      if (isLast) {
        node.file = f;
        node.isDir = f.kind === "dir";
      }
      parent = node;
    }
  }
  const sortNodes = (nodes: RevNode[]) => {
    nodes.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name, "zh-CN");
    });
    for (const n of nodes) sortNodes(n.children);
  };
  sortNodes(root.children);
  return [root];
}

function createRevisionRow(opts: {
  key: string;
  label: string;
  isDir: boolean;
  status?: RevStatusDisplay;
  active?: boolean;
  depth: number;
  collapsible: boolean;
  collapsed: boolean;
  onArrow?: () => void;
  onClick: () => void;
  onDblClick?: () => void;
  onContextMenu?: (ev: MouseEvent) => void;
}): HTMLDivElement {
  const row = document.createElement("div");
  row.className = "status-row" + (opts.active ? " active" : "") + (opts.isDir ? " is-dir" : "");
  row.dataset.path = opts.key;

  const checkHolder = document.createElement("span");
  checkHolder.className = "check-placeholder";
  const statusCol = document.createElement("span");
  statusCol.className = "col-status";
  if (opts.status) {
    const badge = document.createElement("span");
    badge.className = "badge badge-action-" + opts.status.cls;
    badge.textContent = opts.status.label;
    statusCol.appendChild(badge);
  }
  const pathEl = document.createElement("span");
  pathEl.className = "col-path path";
  if (opts.depth > 0) pathEl.style.paddingLeft = opts.depth * 14 + "px";
  const arrow = document.createElement("span");
  arrow.className = "tree-arrow" + (opts.collapsible ? "" : " empty");
  if (opts.collapsible) {
    arrow.textContent = opts.collapsed ? "▸" : "▾";
    arrow.addEventListener("click", (ev) => {
      ev.stopPropagation();
      opts.onArrow?.();
    });
  }
  const icon = document.createElement("span");
  icon.className = "tree-icon";
  icon.textContent = opts.isDir ? (opts.collapsible && !opts.collapsed ? "📂" : "📁") : "📄";
  const nameWrap = document.createElement("span");
  nameWrap.className = "rev-name-wrap";
  const nameEl = document.createElement("span");
  nameEl.className = "tree-name";
  nameEl.textContent = opts.label;
  nameEl.title = opts.key;
  nameWrap.appendChild(nameEl);
  if (opts.status?.source) {
    const srcEl = document.createElement("span");
    srcEl.className = "rev-source";
    srcEl.textContent = "← " + opts.status.source.replace(/^\/+/, "");
    srcEl.title = opts.status.source;
    nameWrap.appendChild(srcEl);
  }
  pathEl.append(arrow, icon, nameWrap);
  row.append(checkHolder, statusCol, pathEl);
  row.addEventListener("click", opts.onClick);
  if (opts.onDblClick) row.addEventListener("dblclick", opts.onDblClick);
  if (opts.onContextMenu) row.addEventListener("contextmenu", opts.onContextMenu);
  return row;
}

function setActiveRevisionRow(key: string) {
  $<HTMLDivElement>("#revision-list").querySelectorAll<HTMLElement>(".status-row").forEach((el) => {
    el.classList.toggle("active", el.dataset.path === key);
  });
}

function renderRevisionList() {
  const list = $<HTMLDivElement>("#revision-list");
  const st = activeRevisionTab();
  const empty = $("#revision-empty");
  list.innerHTML = "";
  if (!st) {
    empty.hidden = true;
    return;
  }
  if (!st.loaded) {
    empty.hidden = true;
    list.innerHTML = st.error
      ? `<div class="detail-placeholder" style="padding:16px">${esc(st.error)}</div>`
      : `<div class="detail-placeholder" style="padding:16px">加载中...</div>`;
    return;
  }
  if (st.files.length === 0) {
    empty.hidden = false;
    return;
  }
  empty.hidden = true;
  const prefix = st.wcPrefix;
  const activeDisplay = st.activeFile ? relToWc(prefix, st.activeFile) : null;
  const selectFile = (f: RevisionFile) => {
    st.activeFile = f.path.replace(/^\/+/, "");
    setActiveRevisionRow(relToWc(prefix, f.path));
  };
  const openFile = (f: RevisionFile) => {
    selectFile(f);
    void openRevisionFileDiff(st, f);
  };
  const fileMenu = (f: RevisionFile) => (ev: MouseEvent) => {
    selectFile(f);
    showContextMenu(ev, [
      { label: "在新 tab 中查看文件日志", action: () => void openRevisionFileLog(st, f.path.replace(/^\/+/, "")) },
    ]);
  };

  if (st.view === "flat") {
    for (const f of st.files) {
      const key = relToWc(prefix, f.path);
      const row = createRevisionRow({
        key,
        label: key,
        isDir: f.kind === "dir",
        status: revisionStatusDisplay(f, st.files, prefix),
        active: key === activeDisplay,
        depth: 0,
        collapsible: false,
        collapsed: false,
        onClick: () => selectFile(f),
        onDblClick: () => openFile(f),
        onContextMenu: f.kind === "dir" ? undefined : fileMenu(f),
      });
      list.appendChild(row);
    }
    return;
  }

  const rootName = current?.name || st.wcRoot.split("/").pop() || "工作副本";
  const nodes = buildRevisionTree(st.files, prefix, rootName);
  const initDirs = (items: RevNode[], depth: number) => {
    for (const n of items) {
      if (n.isDir) {
        // 根节点默认展开，只收起第一层以下的目录
        if (!(depth === 0 && n.key === ".") && !st.seenDirs.has(n.key)) {
          st.seenDirs.add(n.key);
          st.collapsed.add(n.key);
        }
        initDirs(n.children, depth + 1);
      }
    }
  };
  initDirs(nodes, 0);

  const renderNodes = (items: RevNode[], depth: number) => {
    for (const n of items) {
      const isCollapsed = st.collapsed.has(n.key);
      const toggle = () => {
        if (st.collapsed.has(n.key)) st.collapsed.delete(n.key);
        else st.collapsed.add(n.key);
        renderRevisionList();
      };
      const display = n.file ? revisionStatusDisplay(n.file, st.files, prefix) : undefined;
      const row = createRevisionRow({
        key: n.key,
        label: n.name,
        isDir: n.isDir,
        status: display,
        active: n.key === activeDisplay,
        depth,
        collapsible: n.isDir,
        collapsed: isCollapsed,
        onArrow: n.isDir ? toggle : undefined,
        onClick: () => {
          if (n.isDir) {
            toggle();
            return;
          }
          if (n.file) selectFile(n.file);
        },
        onDblClick: n.isDir || !n.file ? undefined : () => openFile(n.file!),
        onContextMenu: n.isDir || !n.file ? undefined : fileMenu(n.file),
      });
      list.appendChild(row);
      if (n.isDir && !isCollapsed) renderNodes(n.children, depth + 1);
    }
  };
  renderNodes(nodes, 0);
}

// 版本变更 tab 中的条目按该版本时的仓库地址定位；被删除的条目改用删除前一个版本
async function revisionItemTarget(st: RevisionTabState, key: string) {
  const rf = st.files.find((f) => f.path.replace(/^\/+/, "") === key);
  const peg = rf?.action === "D" ? String(Number(st.revision) - 1) : st.revision;
  const path = await SVNService.fileURL(st.lookupPath, "/" + key, peg);
  const rel = relToWc(st.wcPrefix, key);
  return { path, relPath: `${rel}@${peg}`, name: `${rel.split("/").pop()}@${peg}` };
}

async function openRevisionFileLog(st: RevisionTabState, key: string) {
  try {
    openFileLogTab(await revisionItemTarget(st, key));
  } catch (e) {
    await showMessage("打开文件日志失败", errorText(e));
  }
}

async function openRevisionFileDiff(st: RevisionTabState, f: RevisionFile) {
  const path = st.lookupPath;
  const revision = st.revision;
  let text = "";
  // 优先单文件查询，SVN 能识别复制/移动来源并给出真实变更差异
  try {
    text = await SVNService.diffRevisionFile(path, revision, f.path);
  } catch {
    text = "";
  }
  if (!text || text.trim() === "该文件在此版本没有文本差异" || text.trim() === "该版本没有文本差异") {
    // 回退：从整次提交 diff 中截取对应文件的片段
    text = "";
    try {
      // 整仓 diff 较慢，仅在单文件查询失败时才按需获取
      if (!st.fullDiff) {
        st.fullDiff = SVNService.diffRevision(st.lookupPath, st.revision);
        st.fullDiff.catch(() => {});
      }
      const full = await st.fullDiff;
      const section = extractDiffSection(full, f.path, f.kind === "dir");
      if (section) text = section;
    } catch {
      // 忽略，下面按无差异处理
    }
  }
  if (!text) {
    await showMessage("没有文本差异", "该文件在此版本没有文本差异");
    return;
  }
  await showDiffText(`r${revision} · ${relToWc(st.wcPrefix, f.path)}`, text);
}

async function loadLog(target?: { path: string; relPath: string }) {
  if (!current) return;
  const seq = ++logLoadSeq;
  logLoadingMore = false;
  logMoreAvailable = false;
  const view = $<HTMLDivElement>("#log-view");
  const t = target ?? logTarget ?? { path: current.path, relPath: "." };
  const path = t.path;
  $("#detail-title").textContent = t.relPath === "." ? "整个工作副本" : t.relPath;
  // 先记下日志对象，加载失败时刷新仍针对同一对象
  logTarget = t;
  currentLogs = [];
  view.innerHTML = `<div class="detail-placeholder">加载中...</div>`;
  try {
    const logs = await SVNService.log(path, LOG_PAGE_SIZE);
    if (seq !== logLoadSeq) return;
    currentLogs = logs;
    logMoreAvailable = logs.length >= LOG_PAGE_SIZE;
    renderLogs(logs, true);
  } catch (e) {
    if (seq !== logLoadSeq) return;
    view.innerHTML = `<div class="detail-placeholder">${esc(errorText(e))}</div>`;
  }
}

async function loadMoreLogs() {
  if (logLoadingMore || !logMoreAvailable || !logTarget) return;
  const last = currentLogs[currentLogs.length - 1];
  if (!last) return;
  const before = Number(last.revision) - 1;
  if (!Number.isFinite(before) || before < 1) {
    logMoreAvailable = false;
    renderLogs(currentLogs, false);
    return;
  }
  const seq = logLoadSeq;
  const target = logTarget.path;
  const view = $<HTMLDivElement>("#log-view");
  const prevScroll = view.scrollTop;
  logLoadingMore = true;
  renderLogs(currentLogs, false);
  view.scrollTop = prevScroll;
  try {
    const more = await SVNService.logMore(target, LOG_PAGE_SIZE, String(before));
    if (seq !== logLoadSeq) return;
    const seen = new Set(currentLogs.map((l) => l.revision));
    const fresh = more.filter((l) => !seen.has(l.revision));
    currentLogs = currentLogs.concat(fresh);
    logMoreAvailable = more.length >= LOG_PAGE_SIZE && fresh.length > 0;
    logLoadingMore = false;
    renderLogs(currentLogs, false);
    view.scrollTop = prevScroll;
  } catch (e) {
    if (seq !== logLoadSeq) return;
    logLoadingMore = false;
    renderLogs(currentLogs, false);
    view.scrollTop = prevScroll;
    toast(errorText(e), true);
  }
}

function logEntryEl(log: LogEntry) {
  const wrap = document.createElement("div");
  wrap.className = "log-entry";
  const head = document.createElement("div");
  head.className = "log-head";
  const rev = document.createElement("span");
  rev.className = "log-rev";
  rev.textContent = "r" + log.revision;
  const meta = document.createElement("span");
  meta.className = "log-meta";
  const when = log.date ? new Date(log.date).toLocaleString("zh-CN") : "";
  meta.textContent = [log.author, when].filter(Boolean).join(" · ");
  head.append(rev, meta);
  const msg = document.createElement("div");
  msg.className = "log-msg";
  msg.textContent = log.message || "（无提交说明）";
  wrap.append(head, msg);
  return { wrap, head };
}

/* ---------- 文件日志 tab ---------- */
interface FileLogTabState {
  key: string;
  path: string;
  relPath: string;
  logs: LogEntry[];
  loaded: boolean;
  loading: boolean;
  moreAvailable: boolean;
  error: string;
  activeRev: string | null;
  scroll: number;
  btn: HTMLButtonElement;
}

let fileLogTabs: FileLogTabState[] = [];
let activeFileLogKey: string | null = null;

function activeFileLogTab(): FileLogTabState | null {
  return fileLogTabs.find((t) => t.key === activeFileLogKey) ?? null;
}

// path 可以是本地路径，也可以是带 peg 版本的仓库 URL（来自版本变更 tab）
function openFileLogTab(entry: { path: string; relPath: string; name: string }) {
  const key = `${current?.path ?? ""}::log::${entry.path}`;
  if (!fileLogTabs.some((t) => t.key === key)) {
    const btn = document.createElement("button");
    btn.className = "pane-tab";
    btn.title = entry.relPath;
    const label = document.createElement("span");
    label.textContent = `${entry.name} 日志`;
    const close = document.createElement("span");
    close.className = "tab-close";
    close.title = "关闭";
    close.textContent = "×";
    btn.append(label, close);
    close.addEventListener("click", (ev: MouseEvent) => {
      ev.stopPropagation();
      closeFileLogTab(key);
    });
    btn.addEventListener("click", () => {
      activeFileLogKey = key;
      switchTreeTab("filelog");
    });
    fileLogTabs.push({
      key,
      path: entry.path,
      relPath: entry.relPath,
      logs: [],
      loaded: false,
      loading: false,
      moreAvailable: false,
      error: "",
      activeRev: null,
      scroll: 0,
      btn,
    });
    $<HTMLSpanElement>("#revision-tabs").appendChild(btn);
  }
  activeFileLogKey = key;
  switchTreeTab("filelog");
}

function closeFileLogTab(key: string) {
  const idx = fileLogTabs.findIndex((t) => t.key === key);
  if (idx < 0) return;
  const [removed] = fileLogTabs.splice(idx, 1);
  removed?.btn.remove();
  if (activeFileLogKey === key) {
    const next = fileLogTabs[idx] ?? fileLogTabs[idx - 1] ?? null;
    activeFileLogKey = next ? next.key : null;
    if (!$("#filelog-pane").hidden) switchTreeTab(next ? "filelog" : "files");
  }
  logStates.delete(key);
}

async function loadFileLog(st: FileLogTabState, more = false) {
  if (st.loading) return;
  const before = Number(st.logs[st.logs.length - 1]?.revision) - 1;
  if (more && !(before >= 1)) {
    st.moreAvailable = false;
  } else {
    st.loading = true;
    st.error = "";
    if (activeFileLogKey === st.key) renderFileLog();
    try {
      const logs = more
        ? await SVNService.logMore(st.path, LOG_PAGE_SIZE, String(before))
        : await SVNService.log(st.path, LOG_PAGE_SIZE);
      const seen = new Set(more ? st.logs.map((l) => l.revision) : []);
      const fresh = logs.filter((l) => !seen.has(l.revision));
      st.logs = more ? st.logs.concat(fresh) : logs;
      st.moreAvailable = logs.length >= LOG_PAGE_SIZE && fresh.length > 0;
      st.loaded = true;
    } catch (e) {
      if (more) toast(errorText(e), true);
      else st.error = errorText(e);
    } finally {
      st.loading = false;
    }
  }
  if (activeFileLogKey === st.key && !$("#filelog-pane").hidden) renderFileLog();
}

function renderFileLog() {
  const view = $<HTMLDivElement>("#filelog-list");
  const st = activeFileLogTab();
  view.innerHTML = "";
  if (!st) return;
  if (!st.loaded && !st.loading && !st.error) {
    void loadFileLog(st);
    return;
  }
  if (st.error) {
    view.innerHTML = `<div class="detail-placeholder">${esc(st.error)}</div>`;
    return;
  }
  if (!st.loaded) {
    view.innerHTML = `<div class="detail-placeholder">加载中...</div>`;
    return;
  }
  if (st.logs.length === 0) {
    view.innerHTML = `<div class="detail-placeholder">暂无日志</div>`;
    return;
  }
  for (const log of st.logs) {
    const { wrap } = logEntryEl(log);
    wrap.classList.add("clickable");
    wrap.title = "双击查看该版本中此文件的 Diff";
    if (log.revision === st.activeRev) wrap.classList.add("active");
    wrap.addEventListener("click", () => {
      st.activeRev = log.revision;
      view.querySelectorAll(".log-entry.active").forEach((el) => el.classList.remove("active"));
      wrap.classList.add("active");
    });
    wrap.addEventListener("dblclick", () => {
      window.getSelection()?.removeAllRanges();
      void openPathRevisionDiff(st.path, st.relPath, log.revision);
    });
    view.appendChild(wrap);
  }
  if (st.moreAvailable || st.loading) {
    const moreBtn = document.createElement("button");
    moreBtn.className = "small log-more";
    moreBtn.textContent = st.loading ? "加载中..." : "加载更多";
    moreBtn.disabled = st.loading;
    moreBtn.addEventListener("click", () => void loadFileLog(st, true));
    view.appendChild(moreBtn);
  }
  view.scrollTop = st.scroll;
}

$<HTMLDivElement>("#filelog-list").addEventListener("scroll", (ev) => {
  const st = activeFileLogTab();
  if (st) st.scroll = (ev.currentTarget as HTMLDivElement).scrollTop;
});

// path 为本地路径或带 peg 的仓库 URL；查看它在某个版本的改动
async function openPathRevisionDiff(path: string, relPath: string, revision: string) {
  try {
    const text = await SVNService.diffFile(path, revision);
    if (text.trim() === "该文件在此版本没有文本差异") {
      await showMessage("没有文本差异", "该版本没有文本差异");
      return;
    }
    const name = relPath.replace(/@\d+$/, "");
    await showDiffText(`r${revision} · ${name === "." ? "整个工作副本" : name}`, text);
  } catch (e) {
    await showMessage("查看 Diff 失败", errorText(e));
  }
}

function renderLogs(logs: LogEntry[], resetScroll = false) {
  const view = $<HTMLDivElement>("#log-view");
  view.innerHTML = "";
  if (logs.length === 0) {
    view.innerHTML = `<div class="detail-placeholder">暂无日志</div>`;
    return;
  }
  for (const log of logs) {
    const { wrap, head } = logEntryEl(log);
    wrap.classList.add("clickable");
    wrap.title = "双击查看该版本的 Diff";
    if (log.revision === logHighlight) wrap.classList.add("active");
    wrap.addEventListener("click", () => {
      logHighlight = log.revision;
      view.querySelectorAll(".log-entry.active").forEach((el) => el.classList.remove("active"));
      wrap.classList.add("active");
    });
    wrap.addEventListener("dblclick", () => {
      window.getSelection()?.removeAllRanges();
      const t = logTarget;
      if (t) void openPathRevisionDiff(t.path, t.relPath, log.revision);
    });
    const diffBtn = document.createElement("button");
    diffBtn.className = "small log-diff-btn";
    diffBtn.textContent = "查看变更";
    diffBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const t = logTarget;
      if (t) void openRevisionChanges(t.path, log.revision);
    });
    diffBtn.addEventListener("dblclick", (ev) => ev.stopPropagation());
    head.append(diffBtn);
    view.appendChild(wrap);
  }
  if (logMoreAvailable) {
    const moreBtn = document.createElement("button");
    moreBtn.className = "small log-more";
    moreBtn.textContent = logLoadingMore ? "加载中..." : "加载更多";
    moreBtn.disabled = logLoadingMore;
    moreBtn.addEventListener("click", () => void loadMoreLogs());
    view.appendChild(moreBtn);
  }
  if (resetScroll) view.scrollTop = 0;
}

/* ---------- 顶部与工具栏操作 ---------- */
$("#btn-open").addEventListener("click", async () => {
  if (busy) return;
  try {
    const wc = await SVNService.openWorkingCopy();
    if (!wc) return;
    await reloadList();
    const target = wcs.find((w) => w.path === wc.path) || wc;
    await selectWorkingCopy(target);
  } catch (e) {
    showMessage("打开失败", errorText(e));
  }
});

$("#btn-refresh").addEventListener("click", async () => {
  await runTask("刷新中...", async () => {
    wcs = await SVNService.refresh();
    if (current) current = wcs.find((w) => w.path === current!.path) || null;
    renderSidebar();
    renderWorkspace();
    if (current) await loadStatus();
    toast("已刷新");
  });
});

$("#btn-update").addEventListener("click", async () => {
  if (!current) return;
  const root = current.path;
  const out = await runTask("正在更新...", async () => {
    const res = await SVNService.update(root);
    wcs = await SVNService.refresh();
    current = wcs.find((w) => w.path === root) || current;
    renderSidebar();
    renderWorkspace();
    await loadStatus();
    return res;
  });
  if (out !== undefined) {
    await showMessage("更新完成", out || "更新完成");
  }
});

$("#btn-cleanup").addEventListener("click", async () => {
  if (!current) return;
  const root = current.path;
  await runTask("清理中...", async () => {
    const out = await SVNService.cleanup(root);
    toast(out ? "清理完成" : "清理完成");
  });
});

$("#btn-add").addEventListener("click", async () => {
  const paths = selectedEntries().filter((e) => e.status === "unversioned").map((e) => e.path);
  if (paths.length === 0) return toast("请勾选状态为“未跟踪”的文件", true);
  await runTask("正在添加...", async () => {
    await SVNService.addPaths(paths);
    await loadStatus();
    toast(`已添加 ${paths.length} 个文件`);
  });
});

$("#btn-revert").addEventListener("click", async () => {
  const targets = selectedEntries().filter(versioned);
  if (targets.length === 0) return toast("请选择要还原的文件", true);
  const list = targets.slice(0, 15).map((e) => e.relPath).join("\n") + (targets.length > 15 ? `\n... 等 ${targets.length} 项` : "");
  const ok = await showMessage("还原更改", `将丢弃以下文件的本地修改且无法恢复：\n\n${list}`, { confirm: true, okLabel: "还原", danger: true });
  if (!ok) return;
  await runTask("正在还原...", async () => {
    await SVNService.revert(targets.map((e) => e.path));
    await loadStatus();
    toast("已还原");
  });
});

$("#btn-delete").addEventListener("click", async () => {
  const targets = selectedEntries();
  if (targets.length === 0) return toast("请选择要删除的文件", true);
  const list = targets.slice(0, 15).map((e) => e.relPath).join("\n") + (targets.length > 15 ? `\n... 等 ${targets.length} 项` : "");
  const ok = await showMessage("删除文件", `删除以下文件？\n\n${list}`, { confirm: true, okLabel: "删除", danger: true });
  if (!ok) return;
  await runTask("正在删除...", async () => {
    await SVNService.deletePaths(targets.map((e) => e.path));
    await loadStatus();
    toast("已删除");
  });
});

// 「日志」：把当前 tab 中选中的目标（文件或目录，未选中则为整个工作副本）的日志显示到下方日志窗口
$("#btn-log").addEventListener("click", async () => {
  if (!current) return;
  const wc = current;
  showLogPane();
  await runTask("正在读取日志...", async () => {
    const rst = $("#revision-pane").hidden ? null : activeRevisionTab();
    if (rst?.activeFile) return loadLog(await revisionItemTarget(rst, rst.activeFile));
    const entry = activePath ? tree.find((e) => e.path === activePath) : null;
    return loadLog(entry ? { path: entry.path, relPath: entry.relPath } : { path: wc.path, relPath: "." });
  });
});

/* ---------- 提交 ---------- */
$("#btn-commit").addEventListener("click", () => {
  const targets = selectedEntries().filter(committable);
  if (targets.length === 0) return toast("没有可提交的更改", true);
  $("#commit-count").textContent = String(targets.length);
  $("#commit-files").textContent = targets.map((e) => `[${STATUS_LABELS[e.status] || e.status}] ${e.relPath}`).join("\n");
  $("#commit-message").value = "";
  openModal("#commit-modal");
  window.setTimeout(() => $<HTMLTextAreaElement>("#commit-message").focus(), 30);
});

$("#btn-do-commit").addEventListener("click", async () => {
  if (!current) return;
  const targets = selectedEntries().filter(committable);
  const message = $<HTMLTextAreaElement>("#commit-message").value.trim();
  if (message === "") return toast("请填写提交说明", true);
  const root = current.path;
  const ok = await runTask("正在提交...", async () => {
    const out = await SVNService.commit(targets.map((e) => e.path), message);
    wcs = await SVNService.refresh();
    current = wcs.find((w) => w.path === root) || current;
    renderSidebar();
    renderWorkspace();
    await loadStatus();
    return out;
  });
  if (ok !== undefined) {
    closeModal("#commit-modal");
    await showMessage("提交成功", ok || "提交完成");
  }
});

/* ---------- 检出仓库 ---------- */
$("#btn-checkout").addEventListener("click", () => {
  $("#remote-panel").hidden = true;
  $("#remote-list").innerHTML = "";
  openModal("#checkout-modal");
  window.setTimeout(() => $<HTMLInputElement>("#checkout-url").focus(), 30);
});

$("#btn-browse-remote").addEventListener("click", async () => {
  const url = $<HTMLInputElement>("#checkout-url").value.trim();
  if (!url) return toast("请输入仓库地址", true);
  remoteBase = url.replace(/\/+$/, "");
  await browseRemote();
});

async function browseRemote() {
  const panel = $("#remote-panel");
  const list = $("#remote-list");
  $("#remote-current").textContent = remoteBase;
  panel.hidden = false;
  list.innerHTML = `<div class="detail-placeholder" style="padding:8px 9px">加载中...</div>`;
  try {
    const items: RemoteEntry[] = await SVNService.listRemote(remoteBase);
    renderRemote(items);
  } catch (e) {
    list.innerHTML = `<div class="detail-placeholder" style="padding:8px 9px">${esc(errorText(e))}</div>`;
  }
}

function renderRemote(items: RemoteEntry[]) {
  const list = $("#remote-list");
  list.innerHTML = "";
  if (items.length === 0) {
    list.innerHTML = `<div class="detail-placeholder" style="padding:8px 9px">空目录（可直接检出此地址）</div>`;
    return;
  }
  for (const it of items) {
    const row = document.createElement("div");
    row.className = "remote-item";
    const icon = document.createElement("span");
    icon.className = "remote-icon";
    icon.textContent = it.kind === "dir" ? "📁" : "📄";
    const name = document.createElement("span");
    name.style.flex = "1";
    name.textContent = it.name;
    const meta = document.createElement("span");
    meta.className = "muted";
    meta.style.fontSize = "11px";
    meta.textContent = it.revision ? "r" + it.revision : "";
    row.append(icon, name, meta);
    if (it.kind === "dir") {
      row.addEventListener("click", async () => {
        remoteBase = remoteBase.replace(/\/+$/, "") + "/" + it.name;
        $<HTMLInputElement>("#checkout-url").value = remoteBase;
        await browseRemote();
      });
    } else {
      row.addEventListener("click", () => toast("请选择目录进行检出"));
    }
    list.appendChild(row);
  }
}

$("#btn-remote-up").addEventListener("click", async () => {
  const idx = remoteBase.lastIndexOf("/");
  if (idx <= 0) return;
  // 保留 scheme://host 部分
  const schemeEnd = remoteBase.indexOf("://");
  const rest = remoteBase.slice(schemeEnd + 3);
  const slash = rest.lastIndexOf("/");
  if (slash <= 0) return;
  remoteBase = remoteBase.slice(0, schemeEnd + 3 + slash);
  $<HTMLInputElement>("#checkout-url").value = remoteBase;
  await browseRemote();
});

$("#btn-choose-dest").addEventListener("click", async () => {
  try {
    const dir = await SVNService.openDirectory("选择检出目录");
    if (dir) $<HTMLInputElement>("#checkout-dest").value = dir;
  } catch (e) {
    toast(errorText(e), true);
  }
});

$("#btn-do-checkout").addEventListener("click", async () => {
  const url = $<HTMLInputElement>("#checkout-url").value.trim();
  let dest = $<HTMLInputElement>("#checkout-dest").value.trim();
  if (!url) return toast("请输入仓库地址", true);
  if (!dest) return toast("请选择检出目录", true);
  const ok = await runTask("正在检出，请稍候...", async () => {
    const out = await SVNService.checkout(url, dest);
    wcs = await SVNService.list();
    renderSidebar();
    return out;
  });
  if (ok === undefined) return;
  closeModal("#checkout-modal");
  const normalized = dest.replace(/\/+$/, "");
  const found = wcs.find((w) => w.path === normalized || w.path.endsWith("/" + normalized) || normalized.endsWith("/" + w.path));
  if (found) await selectWorkingCopy(found);
  await showMessage("检出完成", ok || "检出完成");
});

/* ---------- 关闭弹窗 ---------- */
document.querySelectorAll(".modal-cancel").forEach((btn) => {
  btn.addEventListener("click", () => {
    const modal = btn.closest(".modal-backdrop") as HTMLElement | null;
    if (modal) modal.hidden = true;
  });
});

document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
  backdrop.addEventListener("mousedown", (ev) => {
    if (ev.target !== backdrop || backdrop.id === "message-modal") return;
    (backdrop as HTMLElement).hidden = true;
  });
});

/* ---------- 初始化 ---------- */
async function init() {
  wcs = await SVNService.list();
  renderSidebar();
  renderWorkspace();
  const first = wcs[0];
  if (first) {
    await selectWorkingCopy(first);
  }
}

async function initDiffWindow() {
  const id = new URLSearchParams(location.search).get("diff") || "";
  document.body.classList.add("diff-only");
  $<HTMLDivElement>("#app").hidden = true;
  $<HTMLDivElement>("#native-diff").hidden = false;
  const view = $<HTMLDivElement>("#native-diff-content");
  const headerEl = $<HTMLDivElement>("#native-diff-header");
  let shown = "";
  try {
    shown = await SVNService.getDiff(id);
    renderDiffInto(view, shown, headerEl);
  } catch (e) {
    view.innerHTML = `<div class="detail-placeholder">${esc(errorText(e))}</div>`;
    updateDiffNav();
  }
  // 同一文件再次打开时后端只更新内容并聚焦本窗口，这里在获得焦点时刷新
  window.addEventListener("focus", async () => {
    const latest = await SVNService.getDiff(id).catch(() => null);
    if (latest === null || latest === shown) return;
    shown = latest;
    renderDiffInto(view, latest, headerEl);
  });
  // 同 IDEA：F7 / Shift+F7 跳到下一个/上一个差异；Mac 上额外支持 ⌥↓ / ⌥↑
  document.addEventListener("keydown", (e) => {
    if (e.key === "F7") {
      e.preventDefault();
      jumpDiff(e.shiftKey ? -1 : 1);
    } else if (e.altKey && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      jumpDiff(e.key === "ArrowDown" ? 1 : -1);
    }
  });
  view.addEventListener("scroll", onDiffScroll);
  window.addEventListener("resize", onDiffResize);
}

if (new URLSearchParams(location.search).has("diff")) {
  void initDiffWindow();
} else {
  void init();
}
