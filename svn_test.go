package main

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func mustRun(t *testing.T, name string, args ...string) string {
	t.Helper()
	out, err := exec.Command(name, args...).CombinedOutput()
	if err != nil {
		t.Fatalf("%s %v: %v\n%s", name, args, err, out)
	}
	return string(out)
}

func TestSVNBasics(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	repo := filepath.Join(tmp, "repo")
	mustRun(t, "svnadmin", "create", repo)
	repoURL := "file://" + repo

	dest := filepath.Join(tmp, "wc")
	cmd := exec.Command("svn", "checkout", repoURL, dest)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("checkout: %v %s", err, out)
	}
	if err := os.WriteFile(filepath.Join(dest, "hello.txt"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustRun(t, "svn", "add", filepath.Join(dest, "hello.txt"))
	mustRun(t, "svn", "commit", "-m", "init", dest)

	svc := &SVNService{file: filepath.Join(tmp, "wc.json")}
	if _, err := svc.Add(dest); err != nil {
		t.Fatalf("Add: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dest, "hello.txt"), []byte("hello world\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dest, "new.txt"), []byte("new\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	st, err := svc.Status(ctx, dest)
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if len(st) != 2 {
		t.Fatalf("status = %+v", st)
	}
	byName := map[string]StatusEntry{}
	for _, e := range st {
		byName[e.RelPath] = e
	}
	if byName["hello.txt"].Status != "modified" || byName["new.txt"].Status != "unversioned" {
		t.Fatalf("unexpected status: %+v", st)
	}
	tree, err := svc.Tree(ctx, dest)
	if err != nil || len(tree) != 2 {
		t.Fatalf("Tree: %v %+v", err, tree)
	}

	diff, err := svc.Diff(ctx, byName["hello.txt"].Path)
	if err != nil || !strings.Contains(diff, "+hello world") {
		t.Fatalf("Diff: %v %q", err, diff)
	}
	udiff, err := svc.Diff(ctx, byName["new.txt"].Path)
	if err != nil || !strings.Contains(udiff, "+new") {
		t.Fatalf("unversioned Diff: %v %q", err, udiff)
	}

	logs, err := svc.Log(ctx, dest, 10)
	if err != nil || len(logs) != 1 || logs[0].Message != "init" {
		t.Fatalf("Log: %v %+v", err, logs)
	}

	if _, err := svc.AddPaths(ctx, []string{byName["new.txt"].Path}); err != nil {
		t.Fatalf("AddPaths: %v", err)
	}
	if _, err := svc.Commit(ctx, []string{byName["hello.txt"].Path, byName["new.txt"].Path}, "second"); err != nil {
		t.Fatalf("Commit: %v", err)
	}
	st, _ = svc.Status(ctx, dest)
	if len(st) != 0 {
		t.Fatalf("expected clean after commit, got %+v", st)
	}

	// 修改后还原
	_ = os.WriteFile(filepath.Join(dest, "hello.txt"), []byte("changed\n"), 0o644)
	if _, err := svc.Revert(ctx, []string{filepath.Join(dest, "hello.txt")}); err != nil {
		t.Fatalf("Revert: %v", err)
	}
	st, _ = svc.Status(ctx, dest)
	if len(st) != 0 {
		t.Fatalf("expected clean after revert, got %+v", st)
	}

	// 未跟踪文件删除
	_ = os.WriteFile(filepath.Join(dest, "junk.txt"), []byte("x\n"), 0o644)
	if _, err := svc.DeletePaths(ctx, []string{filepath.Join(dest, "junk.txt")}); err != nil {
		t.Logf("delete unversioned failed: %v", err)
	} else if _, statErr := os.Stat(filepath.Join(dest, "junk.txt")); statErr == nil {
		t.Logf("delete unversioned left file on disk")
	}

	revDiff, err := svc.DiffRevision(ctx, filepath.Join(dest, "hello.txt"), "2")
	if err != nil || !strings.Contains(revDiff, "+hello world") || !strings.Contains(revDiff, "new.txt") || !strings.Contains(revDiff, "+new") {
		t.Fatalf("DiffRevision: %v %q", err, revDiff)
	}
	revFiles, err := svc.RevisionFiles(ctx, filepath.Join(dest, "hello.txt"), "2")
	if err != nil || len(revFiles) != 2 {
		t.Fatalf("RevisionFiles: %v %+v", err, revFiles)
	}
	fileDiff, err := svc.DiffRevisionFile(ctx, filepath.Join(dest, "hello.txt"), "2", "/new.txt")
	if err != nil || !strings.Contains(fileDiff, "+new") {
		t.Fatalf("DiffRevisionFile new: %v %q", err, fileDiff)
	}
	modDiff, err := svc.DiffRevisionFile(ctx, filepath.Join(dest, "hello.txt"), "2", "/hello.txt")
	if err != nil || !strings.Contains(modDiff, "+hello world") {
		t.Fatalf("DiffRevisionFile modified: %v %q", err, modDiff)
	}

	ownDiff, err := svc.DiffFile(ctx, filepath.Join(dest, "hello.txt"), "2")
	if err != nil || !strings.Contains(ownDiff, "+hello world") || strings.Contains(ownDiff, "new.txt") {
		t.Fatalf("DiffFile: %v %q", err, ownDiff)
	}

	remotes, err := svc.ListRemote(ctx, repoURL)
	if err != nil || len(remotes) != 2 {
		t.Fatalf("ListRemote: %v %+v", err, remotes)
	}

	// 已删除的文件：按 peg URL 仍能查日志和单版本 diff
	mustRun(t, "svn", "rm", filepath.Join(dest, "new.txt"))
	mustRun(t, "svn", "commit", "-m", "drop new", dest)
	newURL, err := svc.FileURL(ctx, dest, "/new.txt", "2")
	if err != nil || newURL != repoURL+"/new.txt@2" {
		t.Fatalf("FileURL: %v %q", err, newURL)
	}
	if pegLogs, err := svc.Log(ctx, newURL, 10); err != nil || len(pegLogs) != 1 || pegLogs[0].Revision != "2" {
		t.Fatalf("Log peg URL: %v %+v", err, pegLogs)
	}
	if pegDiff, err := svc.DiffFile(ctx, newURL, "2"); err != nil || !strings.Contains(pegDiff, "+new") {
		t.Fatalf("DiffFile peg URL: %v %q", err, pegDiff)
	}
}