package main

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
)

// WorkingCopy is a local SVN working copy remembered by the app.
type WorkingCopy struct {
	Path     string `json:"path"`
	Name     string `json:"name"`
	URL      string `json:"url"`
	Revision string `json:"revision"`
	RepoRoot string `json:"repoRoot"`
}

// StatusEntry is one item reported by svn status.
type StatusEntry struct {
	Path       string `json:"path"`
	RelPath    string `json:"relPath"`
	Status     string `json:"status"`
	PropStatus string `json:"propStatus"`
	Revision   string `json:"revision"`
	Kind       string `json:"kind"`
	Conflicted bool   `json:"conflicted"`
}

// TreeEntry is one file or directory in the working copy tree.
type TreeEntry struct {
	Path       string `json:"path"`
	RelPath    string `json:"relPath"`
	Name       string `json:"name"`
	IsDir      bool   `json:"isDir"`
	Status     string `json:"status"`
	Conflicted bool   `json:"conflicted"`
}

// LogEntry is one revision in svn log.
type LogEntry struct {
	Revision string `json:"revision"`
	Author   string `json:"author"`
	Date     string `json:"date"`
	Message  string `json:"message"`
}

// RemoteEntry is one child of an SVN URL.
type RemoteEntry struct {
	Name     string `json:"name"`
	Kind     string `json:"kind"`
	Size     string `json:"size"`
	Revision string `json:"revision"`
	Author   string `json:"author"`
	Date     string `json:"date"`
}

// SVNService exposes SVN operations to the frontend.
type SVNService struct {
	mu       sync.Mutex
	items    []WorkingCopy
	file     string
	diffs    map[string]string
	nextDiff int
	diffWins map[string]diffWindow

	logCache     ttlCache[[]LogEntry]
	revFileCache ttlCache[[]RevisionFile]
	diffCache    ttlCache[string]
}

const (
	cacheTTL   = 5 * time.Minute
	maxDiffLen = 2 << 20
)

// diffWindow 记录某个 key 对应的已打开 Diff 窗口，用于重复打开时复用
type diffWindow struct {
	win *mygo.Window
	id  string
}

// NewSVNService loads the saved working copy list.
func NewSVNService() (*SVNService, error) {
	base, err := os.UserConfigDir()
	if err != nil {
		return nil, err
	}
	dir := filepath.Join(base, "MygoSVN")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	s := &SVNService{file: filepath.Join(dir, "working-copies.json"), diffs: map[string]string{}}
	// 从旧目录 svn-client 迁移记录
	oldDir := filepath.Join(base, "svn-client")
	oldFile := filepath.Join(oldDir, "working-copies.json")
	if _, err := os.Stat(s.file); os.IsNotExist(err) {
		if data, err := os.ReadFile(oldFile); err == nil {
			if os.WriteFile(s.file, data, 0o644) == nil {
				_ = os.Remove(oldFile)
				_ = os.Remove(oldDir)
			}
		}
	}
	if data, err := os.ReadFile(s.file); err == nil {
		_ = json.Unmarshal(data, &s.items)
	}
	return s, nil
}

func (s *SVNService) saveLocked() error {
	data, err := json.MarshalIndent(s.items, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(s.file, data, 0o644)
}

var (
	svnPathOnce sync.Once
	svnPath     string
)

// Finder 启动的应用 PATH 不含 Homebrew 目录，需要主动查找 svn。
func svnBinary() string {
	svnPathOnce.Do(func() {
		if p, err := exec.LookPath("svn"); err == nil {
			svnPath = p
			return
		}
		for _, c := range []string{
			"/opt/homebrew/bin/svn",
			"/usr/local/bin/svn",
			"/usr/bin/svn",
			"/opt/local/bin/svn",
		} {
			if info, err := os.Stat(c); err == nil && !info.IsDir() {
				svnPath = c
				return
			}
		}
		svnPath = "svn"
	})
	return svnPath
}

func runSvn(ctx context.Context, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, svnBinary(), args...)
	cmd.Env = append(os.Environ(), "LC_ALL=C")
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	out := strings.TrimSpace(stdout.String())
	if err != nil {
		if ctx.Err() != nil {
			return "", errors.New("操作已取消")
		}
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = out
		}
		if msg == "" {
			msg = err.Error()
		}
		return out, errors.New(msg)
	}
	return out, nil
}

type infoXML struct {
	Entry struct {
		Kind     string `xml:"kind,attr"`
		Revision string `xml:"revision,attr"`
		URL      string `xml:"url"`
		RepoRoot string `xml:"repository>root"`
	} `xml:"entry"`
}

func readWC(ctx context.Context, path string) (WorkingCopy, error) {
	out, err := runSvn(ctx, "info", "--xml", "--", path)
	if err != nil {
		return WorkingCopy{}, err
	}
	var info infoXML
	if err := xml.Unmarshal([]byte(out), &info); err != nil {
		return WorkingCopy{}, fmt.Errorf("解析 svn info 失败: %w", err)
	}
	abs, _ := filepath.Abs(path)
	return WorkingCopy{
		Path:     abs,
		Name:     filepath.Base(abs),
		URL:      info.Entry.URL,
		Revision: info.Entry.Revision,
		RepoRoot: info.Entry.RepoRoot,
	}, nil
}

// List returns the saved working copies.
func (s *SVNService) List() []WorkingCopy {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]WorkingCopy{}, s.items...)
}

// OpenDirectory asks the user for a directory and returns its path ("" if canceled).
func (s *SVNService) OpenDirectory(ctx context.Context, title string) (string, error) {
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
		Parent:            mygo.CallerWindow(ctx),
		Title:             title,
		Directory:         true,
		CreateDirectories: true,
	})
	if err != nil || len(paths) == 0 {
		return "", err
	}
	return paths[0], nil
}

// OpenWorkingCopy asks for a local directory and adds it as a working copy.
func (s *SVNService) OpenWorkingCopy(ctx context.Context) (*WorkingCopy, error) {
	dir, err := s.OpenDirectory(ctx, "选择本地 SVN 工作副本")
	if err != nil || dir == "" {
		return nil, err
	}
	wc, err := s.Add(dir)
	if err != nil {
		return nil, err
	}
	return &wc, nil
}

// Add adds an existing local working copy to the list.
func (s *SVNService) Add(path string) (WorkingCopy, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return WorkingCopy{}, errors.New("路径不能为空")
	}
	wc, err := readWC(context.Background(), path)
	if err != nil {
		return WorkingCopy{}, fmt.Errorf("不是有效的 SVN 工作副本: %v", err)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for i, it := range s.items {
		if it.Path == wc.Path {
			s.items[i] = wc
			return wc, s.saveLocked()
		}
	}
	s.items = append(s.items, wc)
	sort.Slice(s.items, func(i, j int) bool { return s.items[i].Name < s.items[j].Name })
	return wc, s.saveLocked()
}

// Remove forgets a working copy from the list (files on disk are untouched).
func (s *SVNService) Remove(path string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := s.items[:0]
	for _, it := range s.items {
		if it.Path != path {
			out = append(out, it)
		}
	}
	s.items = out
	return s.saveLocked()
}

// Refresh updates the saved revision info of all working copies.
func (s *SVNService) Refresh(ctx context.Context) []WorkingCopy {
	s.logCache.clear()
	s.mu.Lock()
	items := append([]WorkingCopy{}, s.items...)
	s.mu.Unlock()
	changed := false
	for i, wc := range items {
		if fresh, err := readWC(ctx, wc.Path); err == nil {
			items[i] = fresh
			changed = true
		}
	}
	if changed {
		s.mu.Lock()
		s.items = items
		_ = s.saveLocked()
		s.mu.Unlock()
	}
	return items
}

// OpenDiffWindow opens a native window that displays the given unified diff.
// The same key reuses its open window: the content is replaced and the window is focused.
func (s *SVNService) OpenDiffWindow(key string, title string, text string) error {
	if strings.TrimSpace(text) == "" {
		return errors.New("没有可显示的差异内容")
	}
	s.mu.Lock()
	if s.diffs == nil {
		s.diffs = map[string]string{}
	}
	if s.diffWins == nil {
		s.diffWins = map[string]diffWindow{}
	}
	if dw, ok := s.diffWins[key]; ok && !dw.win.IsDestroyed() {
		s.diffs[dw.id] = text
		s.mu.Unlock()
		// 窗口获得焦点时前端会重新读取内容
		if dw.win.IsMinimized() {
			dw.win.Restore()
		}
		dw.win.Show()
		dw.win.Focus()
		return nil
	}
	s.nextDiff++
	id := fmt.Sprintf("d%d", s.nextDiff)
	s.diffs[id] = text
	s.mu.Unlock()
	win := mygo.NewWindow(mygo.WindowOptions{
		Title:           title,
		Width:           1100,
		Height:          760,
		MinWidth:        520,
		MinHeight:       320,
		BackgroundColor: "#1e1e1e",
		StateKey:        "diff",
		URL:             "/?diff=" + id,
	})
	s.mu.Lock()
	s.diffWins[key] = diffWindow{win: win, id: id}
	s.mu.Unlock()
	win.OnClosed(func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		delete(s.diffs, id)
		if s.diffWins[key].id == id {
			delete(s.diffWins, key)
		}
	})
	return nil
}

// GetDiff returns the diff content for a native diff window.
func (s *SVNService) GetDiff(id string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	text, ok := s.diffs[id]
	if !ok {
		return "", errors.New("差异内容不存在或已过期")
	}
	return text, nil
}

type statusXML struct {
	Target struct {
		Entries []struct {
			Path string `xml:"path,attr"`
			WC   struct {
				Item         string `xml:"item,attr"`
				Props        string `xml:"props,attr"`
				Revision     string `xml:"revision,attr"`
				TreeConflict string `xml:"tree-conflicted,attr"`
				Kind         string `xml:"kind,attr"`
			} `xml:"wc-status"`
			Repos struct {
				Kind string `xml:"kind,attr"`
			} `xml:"repos-status"`
		} `xml:"entry"`
	} `xml:"target"`
}

// Status returns changed entries of a working copy.
// 使用 -v 以包含已删除/缺失目录下的所有受控文件，再过滤掉无变化的条目。
func (s *SVNService) Status(ctx context.Context, root string) ([]StatusEntry, error) {
	out, err := runSvn(ctx, "status", "--xml", "-v", "--", root)
	if err != nil {
		return nil, err
	}
	var parsed statusXML
	if err := xml.Unmarshal([]byte(out), &parsed); err != nil {
		return nil, fmt.Errorf("解析 svn status 失败: %w", err)
	}
	res := make([]StatusEntry, 0, len(parsed.Target.Entries))
	for _, e := range parsed.Target.Entries {
		abs := e.Path
		if !filepath.IsAbs(abs) {
			abs = filepath.Join(root, abs)
		}
		rel, err := filepath.Rel(root, abs)
		if err != nil {
			rel = abs
		}
		kind := e.WC.Kind
		if kind == "" {
			kind = e.Repos.Kind
		}
		itemNormal := e.WC.Item == "normal" || e.WC.Item == "none" || e.WC.Item == ""
		propsNormal := e.WC.Props == "normal" || e.WC.Props == "none" || e.WC.Props == ""
		if itemNormal && propsNormal && e.WC.TreeConflict != "true" {
			continue
		}
		item := e.WC.Item
		if item == "none" || item == "" {
			item = e.WC.Props
		}
		res = append(res, StatusEntry{
			Path:       abs,
			RelPath:    filepath.ToSlash(rel),
			Status:     item,
			PropStatus: e.WC.Props,
			Revision:   e.WC.Revision,
			Kind:       kind,
			Conflicted: e.WC.TreeConflict == "true" || item == "conflicted" || item == "tree-conflicted",
		})
	}
	sort.Slice(res, func(i, j int) bool { return res[i].RelPath < res[j].RelPath })
	return res, nil
}

// Tree lists every file and directory of a working copy with its status.
func (s *SVNService) Tree(ctx context.Context, root string) ([]TreeEntry, error) {
	statuses, err := s.Status(ctx, root)
	if err != nil {
		return nil, err
	}
	byPath := make(map[string]StatusEntry, len(statuses))
	for _, e := range statuses {
		byPath[e.Path] = e
	}
	res := make([]TreeEntry, 0)
	seen := make(map[string]bool)
	err = filepath.WalkDir(root, func(p string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if p == root {
			return nil
		}
		if d.IsDir() && d.Name() == ".svn" {
			return filepath.SkipDir
		}
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return nil
		}
		entry := TreeEntry{
			Path:    p,
			RelPath: filepath.ToSlash(rel),
			Name:    d.Name(),
			IsDir:   d.IsDir(),
			Status:  "normal",
		}
		if st, ok := byPath[p]; ok {
			entry.Status = st.Status
			entry.Conflicted = st.Conflicted
		}
		seen[p] = true
		res = append(res, entry)
		return nil
	})
	if err != nil {
		return nil, err
	}
	// 已删除/缺失等不再存在于磁盘的条目，从 svn status 补回
	for _, st := range statuses {
		if seen[st.Path] || st.RelPath == "." || st.RelPath == "" || st.Status == "unversioned" || st.Status == "ignored" {
			continue
		}
		isDir := false
		// 已删除/缺失的条目从工作副本元数据查询类型，空目录也能正确识别
		if kind, err := runSvn(ctx, "info", "--show-item", "kind", "--", st.Path); err == nil {
			isDir = strings.TrimSpace(kind) == "dir"
		} else {
			prefix := st.RelPath + "/"
			for _, other := range statuses {
				if strings.HasPrefix(other.RelPath, prefix) {
					isDir = true
					break
				}
			}
			if !isDir {
				for _, other := range res {
					if strings.HasPrefix(other.RelPath, prefix) {
						isDir = true
						break
					}
				}
			}
		}
		res = append(res, TreeEntry{
			Path:       st.Path,
			RelPath:    st.RelPath,
			Name:       filepath.Base(st.Path),
			IsDir:      isDir,
			Status:     st.Status,
			Conflicted: st.Conflicted,
		})
	}
	sort.Slice(res, func(i, j int) bool { return res[i].RelPath < res[j].RelPath })
	return res, nil
}

// Update runs svn update on a working copy.
func (s *SVNService) Update(ctx context.Context, root string) (string, error) {
	s.logCache.clear()
	out, err := runSvn(ctx, "update", "--non-interactive", "--", root)
	if out == "" && err == nil {
		out = "已是最新版本"
	}
	return out, err
}

// Cleanup runs svn cleanup on a working copy.
func (s *SVNService) Cleanup(ctx context.Context, root string) (string, error) {
	return runSvn(ctx, "cleanup", "--", root)
}

// AddPaths schedules paths for addition.
func (s *SVNService) AddPaths(ctx context.Context, paths []string) (string, error) {
	if len(paths) == 0 {
		return "", errors.New("请先选择未版本控制的文件")
	}
	args := append([]string{"add", "--parents", "--"}, paths...)
	out, err := runSvn(ctx, args...)
	if err == nil && out == "" {
		out = "已添加到版本控制"
	}
	return out, err
}

// DeletePaths schedules paths for deletion.
func (s *SVNService) DeletePaths(ctx context.Context, paths []string) (string, error) {
	if len(paths) == 0 {
		return "", errors.New("请先选择要删除的文件")
	}
	args := append([]string{"delete", "--force", "--"}, paths...)
	out, err := runSvn(ctx, args...)
	if err == nil && out == "" {
		out = "已标记删除"
	}
	return out, err
}

// Revert discards local modifications of paths.
func (s *SVNService) Revert(ctx context.Context, paths []string) (string, error) {
	if len(paths) == 0 {
		return "", errors.New("请先选择要还原的文件")
	}
	args := append([]string{"revert", "-R", "--"}, paths...)
	out, err := runSvn(ctx, args...)
	if err == nil && out == "" {
		out = "已还原"
	}
	return out, err
}

// Commit commits the given paths with message.
func (s *SVNService) Commit(ctx context.Context, paths []string, message string) (string, error) {
	message = strings.TrimSpace(message)
	if message == "" {
		return "", errors.New("提交说明不能为空")
	}
	if len(paths) == 0 {
		return "", errors.New("没有要提交的文件")
	}
	args := append([]string{"commit", "--non-interactive", "-m", message, "--"}, paths...)
	s.logCache.clear()
	return runSvn(ctx, args...)
}

// Diff returns the local diff of a path.
// Unversioned files are shown as a new-file diff so they can be previewed too.
func (s *SVNService) Diff(ctx context.Context, path string) (string, error) {
	// 使用超大上下文，Diff 窗口展示文件全部内容
	out, err := runSvn(ctx, "diff", "-x", "-U1000000", "--", path)
	if err != nil {
		if synthetic, ok := unversionedDiff(path); ok {
			return synthetic, nil
		}
		return out, err
	}
	if strings.TrimSpace(out) == "" {
		out = "没有本地差异"
	}
	return out, nil
}

func unversionedDiff(path string) (string, bool) {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() || info.Size() > 2<<20 {
		return "", false
	}
	data, err := os.ReadFile(path)
	if err != nil || bytes.IndexByte(data, 0) >= 0 {
		return "", false
	}
	text := strings.ReplaceAll(string(data), "\r\n", "\n")
	lines := strings.Split(text, "\n")
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	var b strings.Builder
	name := filepath.Base(path)
	b.WriteString("Index: " + name + "\n")
	b.WriteString(strings.Repeat("=", 67) + "\n")
	b.WriteString("--- /dev/null\n")
	b.WriteString("+++ " + name + "\n")
	b.WriteString(fmt.Sprintf("@@ -0,0 +1,%d @@\n", len(lines)))
	for _, l := range lines {
		b.WriteString("+" + l + "\n")
	}
	return b.String(), true
}

// RevisionFile is one file changed in a revision.
type RevisionFile struct {
	Path         string `json:"path"`
	Action       string `json:"action"`
	Kind         string `json:"kind"`
	CopyFromPath string `json:"copyFromPath,omitempty"`
	CopyFromRev  string `json:"copyFromRev,omitempty"`
}

func repoRootURL(ctx context.Context, path string) string {
	rootURL, err := runSvn(ctx, "info", "--show-item", "repos-root-url", "--", path)
	if err != nil {
		return ""
	}
	return strings.TrimRight(strings.TrimSpace(rootURL), "/")
}

// DiffRevision returns all changes made in one revision across the repository.
func (s *SVNService) DiffRevision(ctx context.Context, path string, revision string) (string, error) {
	revision = strings.TrimSpace(revision)
	if revision == "" {
		return "", errors.New("缺少版本号")
	}
	target := repoRootURL(ctx, path)
	key := target + "\x00" + revision
	if out, ok := s.diffCache.get(key); ok {
		return out, nil
	}
	args := []string{"diff", "-c", revision, "-x", "-U1000000"}
	if target != "" {
		args = append(args, "--", target)
	}
	out, err := runSvn(ctx, args...)
	if err == nil && strings.TrimSpace(out) == "" {
		out = "该版本没有文本差异"
	}
	if err == nil && len(out) <= maxDiffLen {
		s.diffCache.set(key, out, cacheTTL, 50)
	}
	return out, err
}

type diffSummaryXML struct {
	Entries []struct {
		Kind string `xml:"kind,attr"`
		Item string `xml:"item,attr"`
		Path string `xml:",chardata"`
	} `xml:"paths>path"`
}

type revisionFilesXML struct {
	Entries []struct {
		Paths []struct {
			Action       string `xml:"action,attr"`
			Kind         string `xml:"kind,attr"`
			CopyFromPath string `xml:"copyfrom-path,attr"`
			CopyFromRev  string `xml:"copyfrom-rev,attr"`
			Path         string `xml:",chardata"`
		} `xml:"paths>path"`
	} `xml:"logentry"`
}

func inScopePath(scope string, p string) bool {
	if scope == "" || scope == "/" {
		return true
	}
	scope = "/" + strings.Trim(scope, "/")
	if decoded, err := url.PathUnescape(scope); err == nil {
		scope = decoded
	}
	p = strings.TrimRight(p, "/")
	return p == scope || strings.HasPrefix(p, scope+"/")
}

// RevisionFiles lists the files changed in one revision within the current working copy.
func (s *SVNService) RevisionFiles(ctx context.Context, path string, revision string) ([]RevisionFile, error) {
	revision = strings.TrimSpace(revision)
	if revision == "" {
		return nil, errors.New("缺少版本号")
	}
	key := strings.TrimRight(path, "/") + "\x00" + revision
	if files, ok := s.revFileCache.get(key); ok {
		return files, nil
	}
	files, err := s.revisionFilesUncached(ctx, path, revision)
	if err == nil {
		s.revFileCache.set(key, files, cacheTTL, 200)
	}
	return files, err
}

func (s *SVNService) revisionFilesUncached(ctx context.Context, path string, revision string) ([]RevisionFile, error) {
	root := repoRootURL(ctx, path)
	if root == "" {
		return nil, errors.New("无法确定仓库根地址")
	}
	// path 是应用记录的工作副本目录（可能只是 svn 工作副本的子树），只保留该目录范围内的变更
	scope := ""
	if rel, err := runSvn(ctx, "info", "--show-item", "relative-url", "--", path); err == nil {
		scope = strings.TrimRight(strings.TrimSpace(rel), "/")
		scope = strings.TrimPrefix(scope, "^")
	}
	out, err := runSvn(ctx, "log", "--xml", "-v", "-r", revision, "--non-interactive", "--", root)
	if err != nil {
		return nil, err
	}
	var parsed revisionFilesXML
	if err := xml.Unmarshal([]byte(out), &parsed); err != nil {
		return nil, fmt.Errorf("解析提交文件列表失败: %w", err)
	}
	res := make([]RevisionFile, 0)
	for _, e := range parsed.Entries {
		for _, p := range e.Paths {
			res = append(res, RevisionFile{
				Path:         strings.TrimSpace(p.Path),
				Action:       p.Action,
				Kind:         p.Kind,
				CopyFromPath: p.CopyFromPath,
				CopyFromRev:  p.CopyFromRev,
			})
		}
	}
	if scope != "" {
		filtered := res[:0]
		for _, f := range res {
			if inScopePath(scope, f.Path) {
				filtered = append(filtered, f)
			}
		}
		res = filtered
	}
	// svn log -v 对整体删除的目录只列出目录本身，按删除前的版本并行展开其子项
	prev := "0"
	if n, err := strconv.Atoi(revision); err == nil && n > 1 {
		prev = strconv.Itoa(n - 1)
	}
	dirs := make([]RevisionFile, 0)
	for _, f := range res {
		if f.Action == "D" && f.Kind == "dir" {
			dirs = append(dirs, f)
		}
	}
	if len(dirs) == 0 {
		return res, nil
	}
	var wg sync.WaitGroup
	var mu sync.Mutex
	var extra []RevisionFile
	sem := make(chan struct{}, 8)
	for _, d := range dirs {
		wg.Add(1)
		go func(d RevisionFile) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			base := strings.TrimRight(strings.TrimSpace(d.Path), "/")
			listTarget := root + "/" + strings.TrimLeft(base, "/") + "@" + prev
			listOut, err := runSvn(ctx, "list", "-R", "--xml", "--non-interactive", "--", listTarget)
			if err != nil {
				return
			}
			var list listXML
			if xml.Unmarshal([]byte(listOut), &list) != nil {
				return
			}
			children := make([]RevisionFile, 0, len(list.List.Entries))
			for _, c := range list.List.Entries {
				name := strings.TrimLeft(strings.TrimSpace(c.Name), "/")
				if name == "" {
					continue
				}
				children = append(children, RevisionFile{Path: base + "/" + name, Action: "D", Kind: c.Kind})
			}
			mu.Lock()
			extra = append(extra, children...)
			mu.Unlock()
		}(d)
	}
	wg.Wait()
	seen := make(map[string]bool, len(res)+len(extra))
	for _, f := range res {
		seen[f.Path] = true
	}
	for _, f := range extra {
		if seen[f.Path] {
			continue
		}
		seen[f.Path] = true
		res = append(res, f)
	}
	return res, nil
}

// DiffRevisionFile returns the diff of one file in a revision.
func (s *SVNService) DiffRevisionFile(ctx context.Context, path string, revision string, filePath string) (string, error) {
	revision = strings.TrimSpace(revision)
	filePath = strings.TrimSpace(filePath)
	if revision == "" || filePath == "" {
		return "", errors.New("缺少版本号或文件路径")
	}
	target, err := s.FileURL(ctx, path, filePath, revision)
	if err != nil {
		return "", err
	}
	key := target + "\x00" + revision
	if out, ok := s.diffCache.get(key); ok {
		return out, nil
	}
	out, err := runSvn(ctx, "diff", "-c", revision, "-x", "-U1000000", "--", target)
	if err == nil && strings.TrimSpace(out) == "" {
		out = "该文件在此版本没有文本差异"
	}
	if err == nil && len(out) <= maxDiffLen {
		s.diffCache.set(key, out, cacheTTL, 50)
	}
	return out, err
}

// DiffFile returns the change one revision made to a single working-copy file.
func (s *SVNService) DiffFile(ctx context.Context, path string, revision string) (string, error) {
	revision = strings.TrimSpace(revision)
	if revision == "" {
		return "", errors.New("缺少版本号")
	}
	target := logTargetURL(ctx, path)
	key := target + "\x00" + revision
	if out, ok := s.diffCache.get(key); ok {
		return out, nil
	}
	out, err := runSvn(ctx, "diff", "-c", revision, "-x", "-U1000000", "--", target)
	if err == nil && strings.TrimSpace(out) == "" {
		out = "该文件在此版本没有文本差异"
	}
	if err == nil && len(out) <= maxDiffLen {
		s.diffCache.set(key, out, cacheTTL, 50)
	}
	return out, err
}

// FileURL returns the repository URL of filePath pinned to revision (peg),
// so history lookups still work after later renames or deletions.
func (s *SVNService) FileURL(ctx context.Context, path string, filePath string, revision string) (string, error) {
	root := repoRootURL(ctx, path)
	if root == "" {
		return "", errors.New("无法确定仓库根地址")
	}
	return root + "/" + strings.TrimLeft(strings.TrimSpace(filePath), "/") + "@" + strings.TrimSpace(revision), nil
}

type logXML struct {
	Entries []struct {
		Revision string `xml:"revision,attr"`
		Author   string `xml:"author"`
		Date     string `xml:"date"`
		Msg      string `xml:"msg"`
	} `xml:"logentry"`
}

func logTargetURL(ctx context.Context, path string) string {
	// 已经是仓库 URL（可能带 peg 版本）时原样使用，避免 svn info 丢掉 peg
	if strings.Contains(path, "://") {
		return path
	}
	// 工作副本目录的 BASE 版本可能落后于仓库，优先按对应的仓库 URL 查询历史。
	if u, err := runSvn(ctx, "info", "--show-item", "url", "--", path); err == nil && strings.TrimSpace(u) != "" {
		return strings.TrimSpace(u)
	}
	return path
}

func (s *SVNService) runLog(ctx context.Context, args []string) ([]LogEntry, error) {
	out, err := runSvn(ctx, args...)
	if err != nil {
		return nil, err
	}
	var parsed logXML
	if err := xml.Unmarshal([]byte(out), &parsed); err != nil {
		return nil, fmt.Errorf("解析 svn log 失败: %w", err)
	}
	res := make([]LogEntry, 0, len(parsed.Entries))
	for _, e := range parsed.Entries {
		res = append(res, LogEntry{Revision: e.Revision, Author: e.Author, Date: e.Date, Message: e.Msg})
	}
	return res, nil
}

// Log returns recent revisions for a path.
func (s *SVNService) Log(ctx context.Context, path string, limit int) ([]LogEntry, error) {
	if limit <= 0 {
		limit = 30
	}
	target := logTargetURL(ctx, path)
	key := target + "\x00" + fmt.Sprint(limit) + "\x00"
	if logs, ok := s.logCache.get(key); ok {
		return logs, nil
	}
	logs, err := s.runLog(ctx, []string{"log", "--xml", "--non-interactive", "-l", fmt.Sprint(limit), "--", target})
	if err == nil {
		s.logCache.set(key, logs, cacheTTL, 200)
	}
	return logs, err
}

// LogMore returns older revisions for a path, starting below beforeRevision.
func (s *SVNService) LogMore(ctx context.Context, path string, limit int, beforeRevision string) ([]LogEntry, error) {
	if limit <= 0 {
		limit = 30
	}
	start, err := strconv.Atoi(strings.TrimSpace(beforeRevision))
	if err != nil || start < 1 {
		return nil, errors.New("缺少有效的起始版本号")
	}
	target := logTargetURL(ctx, path)
	key := target + "\x00" + fmt.Sprint(limit) + "\x00" + strconv.Itoa(start)
	if logs, ok := s.logCache.get(key); ok {
		return logs, nil
	}
	logs, err := s.runLog(ctx, []string{"log", "--xml", "--non-interactive", "-l", fmt.Sprint(limit), "-r", fmt.Sprintf("%d:1", start), "--", target})
	if err == nil {
		s.logCache.set(key, logs, cacheTTL, 200)
	}
	return logs, err
}

type listXML struct {
	List struct {
		Entries []struct {
			Kind   string `xml:"kind,attr"`
			Name   string `xml:"name"`
			Size   string `xml:"size"`
			Commit struct {
				Revision string `xml:"revision,attr"`
				Author   string `xml:"author"`
				Date     string `xml:"date"`
			} `xml:"commit"`
		} `xml:"entry"`
	} `xml:"list"`
}

// ListRemote lists the children of a repository URL.
func (s *SVNService) ListRemote(ctx context.Context, url string) ([]RemoteEntry, error) {
	url = strings.TrimSpace(url)
	if url == "" {
		return nil, errors.New("仓库地址不能为空")
	}
	out, err := runSvn(ctx, "list", "--xml", "--non-interactive", url)
	if err != nil {
		return nil, err
	}
	var parsed listXML
	if err := xml.Unmarshal([]byte(out), &parsed); err != nil {
		return nil, fmt.Errorf("解析仓库目录失败: %w", err)
	}
	res := make([]RemoteEntry, 0, len(parsed.List.Entries))
	for _, e := range parsed.List.Entries {
		res = append(res, RemoteEntry{
			Name: e.Name, Kind: e.Kind, Size: e.Size,
			Revision: e.Commit.Revision, Author: e.Commit.Author, Date: e.Commit.Date,
		})
	}
	sort.Slice(res, func(i, j int) bool {
		if (res[i].Kind == "dir") != (res[j].Kind == "dir") {
			return res[i].Kind == "dir"
		}
		return res[i].Name < res[j].Name
	})
	return res, nil
}

// Checkout checks out url into dest and adds the result to the list.
func (s *SVNService) Checkout(ctx context.Context, url, dest string) (string, error) {
	url = strings.TrimSpace(url)
	dest = strings.TrimSpace(dest)
	if url == "" {
		return "", errors.New("仓库地址不能为空")
	}
	if dest == "" {
		return "", errors.New("请选择检出目录")
	}
	dest, err := filepath.Abs(dest)
	if err != nil {
		return "", err
	}
	s.logCache.clear()
	out, err := runSvn(ctx, "checkout", "--non-interactive", url, dest)
	if err != nil {
		return out, err
	}
	if _, err := s.Add(dest); err != nil {
		return out, fmt.Errorf("检出完成，但加入列表失败: %w", err)
	}
	return out, nil
}
