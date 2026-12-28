package main

import (
	"sync"
	"time"
)

type cacheEntry[T any] struct {
	val     T
	expires time.Time
}

// ttlCache 是带过期时间和条目上限的简单内存缓存，零值可直接使用。
type ttlCache[T any] struct {
	mu    sync.Mutex
	items map[string]cacheEntry[T]
	order []string
}

func (c *ttlCache[T]) get(key string) (T, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.items[key]
	if !ok || time.Now().After(e.expires) {
		var zero T
		return zero, false
	}
	return e.val, true
}

func (c *ttlCache[T]) set(key string, val T, ttl time.Duration, max int) {
	if max <= 0 {
		max = 100
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.items == nil {
		c.items = make(map[string]cacheEntry[T])
	}
	if _, exists := c.items[key]; !exists {
		for len(c.items) >= max && len(c.order) > 0 {
			oldest := c.order[0]
			c.order = c.order[1:]
			delete(c.items, oldest)
		}
		c.order = append(c.order, key)
	}
	c.items[key] = cacheEntry[T]{val: val, expires: time.Now().Add(ttl)}
}

func (c *ttlCache[T]) clear() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.items = nil
	c.order = nil
}
