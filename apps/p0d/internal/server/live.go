package server

import (
	"maps"
	"slices"
	"sync"
)

// liveSessions counts the open sockets of each session.
type liveSessions struct {
	mu    sync.Mutex
	count map[string]int
}

// hold records one open socket and returns its release.
func (l *liveSessions) hold(id string) func() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.count == nil {
		l.count = map[string]int{}
	}
	l.count[id]++
	return func() {
		l.mu.Lock()
		defer l.mu.Unlock()
		if l.count[id]--; l.count[id] <= 0 {
			delete(l.count, id)
		}
	}
}

func (l *liveSessions) ids() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return slices.Collect(maps.Keys(l.count))
}
