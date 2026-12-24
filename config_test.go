package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestMigrateOldConfig(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	base, err := os.UserConfigDir()
	if err != nil {
		t.Fatal(err)
	}
	oldDir := filepath.Join(base, "svn-client")
	if err := os.MkdirAll(oldDir, 0o755); err != nil {
		t.Fatal(err)
	}
	data := `[{"path":"/tmp/wc","name":"wc","url":"http://example.com/svn/wc","revision":"1","repoRoot":"http://example.com/svn"}]`
	if err := os.WriteFile(filepath.Join(oldDir, "working-copies.json"), []byte(data), 0o644); err != nil {
		t.Fatal(err)
	}
	svc, err := NewSVNService()
	if err != nil {
		t.Fatal(err)
	}
	if len(svc.items) != 1 || svc.items[0].Path != "/tmp/wc" {
		t.Fatalf("migration failed: %+v", svc.items)
	}
	if _, err := os.Stat(filepath.Join(base, "MygoSVN", "working-copies.json")); err != nil {
		t.Fatalf("new config missing: %v", err)
	}
	if _, err := os.Stat(filepath.Join(oldDir, "working-copies.json")); !os.IsNotExist(err) {
		t.Fatalf("old config should be removed: %v", err)
	}
}
