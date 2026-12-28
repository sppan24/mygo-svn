package main

import (
	"testing"
	"time"
)

func TestTTLCache(t *testing.T) {
	var c ttlCache[int]
	c.set("a", 1, 50*time.Millisecond, 2)
	if v, ok := c.get("a"); !ok || v != 1 {
		t.Fatalf("get a = %v, %v", v, ok)
	}
	c.set("b", 2, 50*time.Millisecond, 2)
	c.set("c", 3, 50*time.Millisecond, 2)
	if _, ok := c.get("a"); ok {
		t.Fatal("expected oldest entry evicted")
	}
	time.Sleep(60 * time.Millisecond)
	if _, ok := c.get("b"); ok {
		t.Fatal("expected entry expired")
	}
	c.set("d", 4, time.Minute, 2)
	c.clear()
	if _, ok := c.get("d"); ok {
		t.Fatal("expected clear to remove entries")
	}
}
