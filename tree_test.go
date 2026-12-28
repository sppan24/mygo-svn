package main

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestTreeIncludesDeletedAndAdded(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	repo := filepath.Join(tmp, "repo")
	mustRun(t, "svnadmin", "create", repo)
	repoURL := "file://" + repo
	dest := filepath.Join(tmp, "wc")
	if out, err := exec.Command("svn", "checkout", repoURL, dest).CombinedOutput(); err != nil {
		t.Fatalf("checkout: %v %s", err, out)
	}
	oldDir := filepath.Join(dest, "olddir")
	if err := os.MkdirAll(filepath.Join(oldDir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(oldDir, "empty"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(oldDir, "old.txt"), []byte("old\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(oldDir, "sub", "deep.txt"), []byte("deep\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustRun(t, "svn", "add", oldDir)
	mustRun(t, "svn", "commit", "-m", "init", dest)

	mustRun(t, "svn", "delete", oldDir)
	newFile := filepath.Join(dest, "new.txt")
	if err := os.WriteFile(newFile, []byte("new\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustRun(t, "svn", "add", newFile)

	svc := &SVNService{file: filepath.Join(tmp, "wc.json")}
	tree, err := svc.Tree(ctx, dest)
	if err != nil {
		t.Fatalf("Tree: %v", err)
	}
	got := map[string]TreeEntry{}
	for _, e := range tree {
		if e.RelPath == "." || e.RelPath == "" {
			t.Fatalf("root directory should not be in tree: %+v", e)
		}
		got[e.RelPath] = e
	}
	for _, rel := range []string{"olddir", "olddir/old.txt", "olddir/sub", "olddir/sub/deep.txt", "olddir/empty"} {
		if got[rel].Status != "deleted" {
			t.Fatalf("deleted item %s missing: %+v", rel, tree)
		}
	}
	for _, rel := range []string{"olddir", "olddir/sub", "olddir/empty"} {
		if !got[rel].IsDir {
			t.Fatalf("deleted dir %s should be IsDir: %+v", rel, got[rel])
		}
	}
	if got["olddir/old.txt"].IsDir || got["olddir/sub/deep.txt"].IsDir {
		t.Fatalf("deleted files should not be IsDir: %+v", tree)
	}
	if got["new.txt"].Status != "added" {
		t.Fatalf("added file missing: %+v", tree)
	}
}

func TestRevisionFilesDetectsMove(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	repo := filepath.Join(tmp, "repo")
	mustRun(t, "svnadmin", "create", repo)
	repoURL := "file://" + repo
	dest := filepath.Join(tmp, "wc")
	if out, err := exec.Command("svn", "checkout", repoURL, dest).CombinedOutput(); err != nil {
		t.Fatalf("checkout: %v %s", err, out)
	}
	oldFile := filepath.Join(dest, "old.txt")
	if err := os.WriteFile(oldFile, []byte("content\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustRun(t, "svn", "add", oldFile)
	mustRun(t, "svn", "commit", "-m", "init", dest)
	newFile := filepath.Join(dest, "new.txt")
	mustRun(t, "svn", "move", oldFile, newFile)
	mustRun(t, "svn", "commit", "-m", "move", dest)

	svc := &SVNService{file: filepath.Join(tmp, "wc.json")}
	files, err := svc.RevisionFiles(ctx, dest, "2")
	if err != nil {
		t.Fatalf("RevisionFiles: %v", err)
	}
	var added, deleted *RevisionFile
	for i := range files {
		switch files[i].Action {
		case "A":
			added = &files[i]
		case "D":
			deleted = &files[i]
		}
	}
	if added == nil || deleted == nil {
		t.Fatalf("expected A and D entries: %+v", files)
	}
	if added.CopyFromPath != "/old.txt" || added.CopyFromRev != "1" {
		t.Fatalf("move source missing: %+v", *added)
	}
	if deleted.Path != "/old.txt" {
		t.Fatalf("unexpected deleted path: %+v", *deleted)
	}
}

func TestRevisionFilesExpandsDeletedDir(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	repo := filepath.Join(tmp, "repo")
	mustRun(t, "svnadmin", "create", repo)
	dest := filepath.Join(tmp, "wc")
	if out, err := exec.Command("svn", "checkout", "file://"+repo, dest).CombinedOutput(); err != nil {
		t.Fatalf("checkout: %v %s", err, out)
	}
	oldDir := filepath.Join(dest, "olddir")
	if err := os.MkdirAll(filepath.Join(oldDir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(oldDir, "a.txt"), []byte("a\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(oldDir, "sub", "b.txt"), []byte("b\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustRun(t, "svn", "add", oldDir)
	mustRun(t, "svn", "commit", "-m", "init", dest)
	mustRun(t, "svn", "rm", oldDir)
	mustRun(t, "svn", "commit", "-m", "drop", dest)

	svc := &SVNService{file: filepath.Join(tmp, "wc.json")}
	files, err := svc.RevisionFiles(ctx, dest, "2")
	if err != nil {
		t.Fatalf("RevisionFiles: %v", err)
	}
	got := map[string]string{}
	for _, f := range files {
		got[f.Path] = f.Kind
	}
	for path, kind := range map[string]string{
		"/olddir":           "dir",
		"/olddir/a.txt":     "file",
		"/olddir/sub":       "dir",
		"/olddir/sub/b.txt": "file",
	} {
		if got[path] != kind {
			t.Fatalf("deleted path %s (%s) missing: %+v", path, kind, files)
		}
	}
}
