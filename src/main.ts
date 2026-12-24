import { SVNService, type WorkingCopy, type TreeEntry, type LogEntry, type RemoteEntry, type RevisionFile } from "./mygo";

const $ = <T extends HTMLElement = any>(sel: string) => document.querySelector<T>(sel)!;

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
let logClickTimer = 0;
const LOG_PAGE_SIZE = 50;
const LOG_CLICK_DELAY = 250;
let changesView: "tree" | "flat" = "flat";
let logVisible = false;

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
  clearTimeout(logClickTimer);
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
  revisionContext = null;
  revisionListSeq++;
  activeRevisionFile = null;
  revisionFiles = [];
  revisionCollapsed = new Set<string>();
  revisionSeenDirs = new Set<string>();
  $("#pane-tab-revision").hidden = true;
  $<HTMLDivElement>("#revision-list").innerHTML = "";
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
      row.className = "status-row" + (e.path === activePath ? " active" : "") + (e.isDir ? " is-dir" : "");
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
      row.addEventListener("click", () => {
        activePath = e.path;
        document.querySelectorAll<HTMLElement>(".status-row").forEach((el) => {
          el.classList.toggle("active", el.dataset.path === activePath);
        });
        showLogPane();
        // 延迟加载日志，避免双击打开 Diff 时触发两次日志刷新
        clearTimeout(logClickTimer);
        logClickTimer = window.setTimeout(() => {
          if (activePath === e.path) void loadLog();
        }, LOG_CLICK_DELAY);
      });
      row.addEventListener("dblclick", () => {
        clearTimeout(logClickTimer);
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

type PaneTab = "files" | "changes" | "revision";

function switchTreeTab(tab: PaneTab) {
  document.querySelectorAll<HTMLButtonElement>(".pane-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.treeTab === tab);
  });
  $("#files-pane").hidden = tab !== "files";
  $("#changes-pane").hidden = tab !== "changes";
  $("#revision-pane").hidden = tab !== "revision";
}

document.querySelectorAll<HTMLButtonElement>(".pane-tab").forEach((btn) => {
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
    revisionView = btn.dataset.revView === "tree" ? "tree" : "flat";
    document.querySelectorAll<HTMLButtonElement>(".view-btn[data-rev-view]").forEach((b) => {
      b.classList.toggle("active", b.dataset.revView === revisionView);
    });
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
function renderDiffInto(view: HTMLElement, text: string, headerEl: HTMLDivElement) {
  view.innerHTML = "";
  view.classList.add("diff-split");
  const frag = document.createDocumentFragment();
  const lines = text.split("\n");

  type DiffLine = { text: string; num: number };
  type Side = { text: string; num: number; cls: string };
  let dels: DiffLine[] = [];
  let adds: DiffLine[] = [];
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  let seenContent = false;
  const headerLines: string[] = [];

  const pushMeta = (line: string) => {
    if (!seenContent) headerLines.push(line);
    else fullRow(line, "meta");
  };

  const fullRow = (line: string, cls: string) => {
    const div = document.createElement("div");
    div.className = "diff-split-full " + cls;
    div.textContent = line === "" ? " " : " " + line;
    frag.appendChild(div);
  };

  const sideRow = (left: Side | null, right: Side | null) => {
    const row = document.createElement("div");
    row.className = "diff-split-row";
    const makeSide = (side: "left" | "right", data: Side | null) => {
      const cell = document.createElement("div");
      cell.className = `diff-side ${side} ${data ? data.cls : "empty"}`;
      const ln = document.createElement("span");
      ln.className = "diff-ln";
      ln.textContent = data ? String(data.num) : "";
      const code = document.createElement("span");
      code.className = "diff-code";
      code.textContent = data ? data.text : "";
      cell.append(ln, code);
      return cell;
    };
    row.append(makeSide("left", left), makeSide("right", right));
    frag.appendChild(row);
  };

  const flush = () => {
    const n = Math.max(dels.length, adds.length);
    for (let i = 0; i < n; i++) {
      const dl = dels[i];
      const ad = adds[i];
      const left = dl ? { text: dl.text, num: dl.num, cls: "del" } : null;
      const right = ad ? { text: ad.text, num: ad.num, cls: "add" } : null;
      sideRow(left, right);
    }
    dels = [];
    adds = [];
  };

  let inProperty = false;
  for (const line of lines) {
    if (line.startsWith("Index: ")) {
      flush();
      inHunk = false;
      inProperty = false;
      pushMeta(line);
      continue;
    }
    if (!inHunk && line.startsWith("====")) {
      flush();
      pushMeta(line);
      continue;
    }
    if (!inHunk && (line.startsWith("--- ") || line.startsWith("+++ "))) {
      flush();
      pushMeta(line);
      continue;
    }
    if (line.startsWith("Property changes on:")) {
      flush();
      inHunk = false;
      inProperty = true;
      seenContent = true;
      fullRow(line, "meta");
      continue;
    }
    if (inProperty) {
      fullRow(line, "hunk");
      continue;
    }
    if (line.startsWith("@@")) {
      flush();
      inHunk = true;
      seenContent = true;
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (m) {
        oldNo = Number(m[1]);
        newNo = Number(m[2]);
      }
      fullRow(line, "hunk");
      continue;
    }
    if (line.startsWith("-")) {
      seenContent = true;
      dels.push({ text: line.slice(1), num: oldNo++ });
      continue;
    }
    if (line.startsWith("+")) {
      seenContent = true;
      adds.push({ text: line.slice(1), num: newNo++ });
      continue;
    }
    if (line.startsWith(" ")) {
      flush();
      seenContent = true;
      const content = line.slice(1);
      sideRow({ text: content, num: oldNo++, cls: "ctx" }, { text: content, num: newNo++, cls: "ctx" });
      continue;
    }
    if (line.startsWith("\\")) {
      flush();
      fullRow(line, "meta");
      continue;
    }
    if (line !== "") {
      flush();
      seenContent = true;
      fullRow(line, "");
    }
  }
  flush();
  if (headerLines.length > 0) {
    headerEl.textContent = headerLines.join("\n");
    headerEl.hidden = false;
  } else {
    headerEl.textContent = "";
    headerEl.hidden = true;
  }
  view.appendChild(frag);
  view.scrollTop = 0;
}

async function showDiffText(title: string, text: string) {
  try {
    await SVNService.openDiffWindow(title, text);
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
function revisionStatusDisplay(f: RevisionFile, all: RevisionFile[]): RevStatusDisplay {
  if ((f.action === "A" || f.action === "R") && f.copyFromPath) {
    const src = f.copyFromPath.replace(/^\/+/, "");
    const isMove = all.some((o) => o.action === "D" && o.path.replace(/^\/+/, "") === src);
    return isMove
      ? { label: "移动", cls: "MV", source: f.copyFromPath }
      : { label: "复制", cls: "CP", source: f.copyFromPath };
  }
  return { label: ACTION_LABELS[f.action] || f.action, cls: f.action };
}

type RevisionDiffState = {
  path: string;
  revision: string;
  full: Promise<string>;
};
let revisionDiffState: RevisionDiffState | null = null;
let revisionContext: { path: string; revision: string } | null = null;
let revisionListSeq = 0;
let activeRevisionFile: string | null = null;
let revisionView: "tree" | "flat" = "flat";
let revisionFiles: RevisionFile[] = [];
let revisionCollapsed = new Set<string>();
let revisionSeenDirs = new Set<string>();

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

async function openRevisionChanges(path: string, revision: string) {
  revisionContext = { path, revision };
  activeRevisionFile = null;
  revisionFiles = [];
  revisionCollapsed = new Set<string>();
  revisionSeenDirs = new Set<string>();
  revisionDiffState = null;
  const seq = ++revisionListSeq;
  const tab = $<HTMLButtonElement>("#pane-tab-revision");
  const label = $<HTMLSpanElement>("#revision-tab-label");
  tab.hidden = false;
  label.textContent = `r${revision} 变更`;
  switchTreeTab("revision");
  const list = $<HTMLDivElement>("#revision-list");
  const empty = $("#revision-empty");
  empty.hidden = true;
  list.innerHTML = `<div class="detail-placeholder" style="padding:16px">加载中...</div>`;
  try {
    const files = await SVNService.revisionFiles(path, revision);
    if (seq !== revisionListSeq) return;
    label.textContent = `r${revision} 变更 (${files.length})`;
    revisionFiles = files;
    if (files.length === 0) {
      list.innerHTML = "";
      empty.hidden = false;
      return;
    }
    revisionDiffState = { path, revision, full: SVNService.diffRevision(path, revision) };
    // 避免未处理的 Promise 拒绝
    revisionDiffState.full.catch(() => {});
    renderRevisionList();
  } catch (e) {
    if (seq !== revisionListSeq) return;
    label.textContent = `r${revision} 变更`;
    list.innerHTML = `<div class="detail-placeholder" style="padding:16px">${esc(errorText(e))}</div>`;
  }
}

function closeRevisionTab() {
  const tab = $<HTMLButtonElement>("#pane-tab-revision");
  if (tab.hidden) return;
  const wasActive = tab.classList.contains("active");
  revisionListSeq++;
  revisionContext = null;
  activeRevisionFile = null;
  revisionFiles = [];
  revisionCollapsed = new Set<string>();
  revisionSeenDirs = new Set<string>();
  tab.hidden = true;
  const list = $<HTMLDivElement>("#revision-list");
  list.innerHTML = "";
  $("#revision-empty").hidden = true;
  if (wasActive) switchTreeTab("changes");
}

$<HTMLSpanElement>("#revision-tab-close").addEventListener("click", (ev: MouseEvent) => {
  ev.stopPropagation();
  closeRevisionTab();
});

interface RevNode {
  key: string;
  name: string;
  isDir: boolean;
  file: RevisionFile | null;
  children: RevNode[];
}

function buildRevisionTree(files: RevisionFile[]): RevNode[] {
  const root: RevNode = { key: "", name: "", isDir: true, file: null, children: [] };
  const map = new Map<string, RevNode>();
  map.set("", root);
  for (const f of files) {
    const rel = f.path.replace(/^\/+/, "").replace(/\/+$/, "");
    if (!rel) continue;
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
  return root.children;
}

function createRevisionRow(opts: {
  key: string;
  label: string;
  isDir: boolean;
  status?: RevStatusDisplay;
  depth: number;
  collapsible: boolean;
  collapsed: boolean;
  onArrow?: () => void;
  onClick: () => void;
  onDblClick?: () => void;
}): HTMLDivElement {
  const row = document.createElement("div");
  row.className =
    "status-row" + (opts.key === activeRevisionFile ? " active" : "") + (opts.isDir ? " is-dir" : "");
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
  return row;
}

function setActiveRevisionRow(key: string) {
  $<HTMLDivElement>("#revision-list").querySelectorAll<HTMLElement>(".status-row").forEach((el) => {
    el.classList.toggle("active", el.dataset.path === key);
  });
}

function renderRevisionList() {
  const list = $<HTMLDivElement>("#revision-list");
  const ctx = revisionContext;
  if (!ctx) return;
  list.innerHTML = "";
  if (revisionFiles.length === 0) return;
  const selectFile = (f: RevisionFile) => {
    activeRevisionFile = f.path.replace(/^\/+/, "");
    setActiveRevisionRow(activeRevisionFile);
  };
  const openFile = (f: RevisionFile) => {
    selectFile(f);
    void openRevisionFileDiff(ctx.path, ctx.revision, f);
  };

  if (revisionView === "flat") {
    for (const f of revisionFiles) {
      const key = f.path.replace(/^\/+/, "");
      const row = createRevisionRow({
        key,
        label: key,
        isDir: f.kind === "dir",
        status: revisionStatusDisplay(f, revisionFiles),
        depth: 0,
        collapsible: false,
        collapsed: false,
        onClick: () => selectFile(f),
        onDblClick: () => openFile(f),
      });
      list.appendChild(row);
    }
    return;
  }

  const nodes = buildRevisionTree(revisionFiles);
  const initDirs = (items: RevNode[]) => {
    for (const n of items) {
      if (n.isDir) {
        if (!revisionSeenDirs.has(n.key)) {
          revisionSeenDirs.add(n.key);
          revisionCollapsed.add(n.key);
        }
        initDirs(n.children);
      }
    }
  };
  initDirs(nodes);

  const renderNodes = (items: RevNode[], depth: number) => {
    for (const n of items) {
      const isCollapsed = revisionCollapsed.has(n.key);
      const toggle = () => {
        if (revisionCollapsed.has(n.key)) revisionCollapsed.delete(n.key);
        else revisionCollapsed.add(n.key);
        renderRevisionList();
      };
      const row = createRevisionRow({
        key: n.key,
        label: n.name,
        isDir: n.isDir,
        status: n.file ? revisionStatusDisplay(n.file, revisionFiles) : undefined,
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
      });
      list.appendChild(row);
      if (n.isDir && !isCollapsed) renderNodes(n.children, depth + 1);
    }
  };
  renderNodes(nodes, 0);
}

async function openRevisionFileDiff(path: string, revision: string, f: RevisionFile) {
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
    const state = revisionDiffState;
    if (state && state.path === path && state.revision === revision) {
      try {
        const full = await state.full;
        const section = extractDiffSection(full, f.path, f.kind === "dir");
        if (section) text = section;
      } catch {
        // 忽略，下面按无差异处理
      }
    }
  }
  if (!text) {
    await showMessage("没有文本差异", "该文件在此版本没有文本差异");
    return;
  }
  await showDiffText(`r${revision} · ${f.path.replace(/^\/+/, "")}`, text);
}

async function loadLog() {
  if (!current) return;
  const seq = ++logLoadSeq;
  logLoadingMore = false;
  logMoreAvailable = false;
  const view = $<HTMLDivElement>("#log-view");
  const path = activePath || current.path;
  const titleEl = $("#detail-title");
  const entry = activePath ? tree.find((e) => e.path === activePath) : null;
  titleEl.textContent = entry ? entry.relPath : "整个工作副本";
  view.innerHTML = `<div class="detail-placeholder">加载中...</div>`;
  try {
    const logs = await SVNService.log(path, LOG_PAGE_SIZE);
    if (seq !== logLoadSeq || (activePath || current.path) !== path) return;
    currentLogs = logs;
    logTarget = { path, relPath: entry ? entry.relPath : "." };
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

function renderLogs(logs: LogEntry[], resetScroll = false) {
  const view = $<HTMLDivElement>("#log-view");
  view.innerHTML = "";
  if (logs.length === 0) {
    view.innerHTML = `<div class="detail-placeholder">暂无日志</div>`;
    return;
  }
  for (const log of logs) {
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
    const diffBtn = document.createElement("button");
    diffBtn.className = "small log-diff-btn";
    diffBtn.textContent = "查看变更";
    diffBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const t = logTarget;
      if (t) void openRevisionChanges(t.path, log.revision);
    });
    head.append(rev, meta, diffBtn);
    const msg = document.createElement("div");
    msg.className = "log-msg";
    msg.textContent = log.message || "（无提交说明）";
    wrap.append(head, msg);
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

$("#btn-log").addEventListener("click", async () => {
  if (!current) return;
  showLogPane();
  await runTask("正在读取日志...", loadLog);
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
  try {
    const text = await SVNService.getDiff(id);
    renderDiffInto(view, text, headerEl);
  } catch (e) {
    view.innerHTML = `<div class="detail-placeholder">${esc(errorText(e))}</div>`;
  }
}

if (new URLSearchParams(location.search).has("diff")) {
  void initDiffWindow();
} else {
  void init();
}
