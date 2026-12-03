package main

import (
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	sampleEvery  = 15 * time.Second
	sampleKeep   = int(24 * time.Hour / sampleEvery)
	samplePoints = 240
)

type sample struct {
	At     time.Time `json:"at"`
	CPU    float64   `json:"cpu"`    // percent of all cores
	Memory float64   `json:"memory"` // bytes in use
	Rx     float64   `json:"rx"`     // bytes per second
	Tx     float64   `json:"tx"`
}

type hostInfo struct {
	Hostname      string     `json:"hostname"`
	Cores         int        `json:"cores"`
	UptimeSeconds float64    `json:"uptimeSeconds"`
	Load          [3]float64 `json:"load"`
	MemoryTotal   float64    `json:"memoryTotal"`
	DiskTotal     uint64     `json:"diskTotal"`
	DiskUsed      uint64     `json:"diskUsed"`
}

type metricsView struct {
	Host    hostInfo `json:"host"`
	Samples []sample `json:"samples"`
}

type counters struct{ busy, total, rx, tx float64 }

// History lives in memory: a restart starts the charts over.
type metrics struct {
	mu      sync.Mutex
	proc    string
	samples []sample
	last    counters
	lastAt  time.Time
}

func (m *metrics) read(name string) string {
	data, _ := os.ReadFile(filepath.Join(m.proc, name))
	return string(data)
}

func number(raw string) float64 {
	n, _ := strconv.ParseFloat(raw, 64)
	return n
}

func (m *metrics) memory() (total, used float64) {
	var available float64
	for line := range strings.Lines(m.read("meminfo")) {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		switch fields[0] {
		case "MemTotal:":
			total = number(fields[1]) * 1024
		case "MemAvailable:":
			available = number(fields[1]) * 1024
		}
	}
	return total, max(total-available, 0)
}

func (m *metrics) counters() counters {
	var c counters
	first, _, _ := strings.Cut(m.read("stat"), "\n")
	// user nice system idle iowait irq softirq steal; guest time is already in user.
	for i, raw := range strings.Fields(first) {
		if i == 0 || i > 8 {
			continue
		}
		c.total += number(raw)
		if i != 4 && i != 5 {
			c.busy += number(raw)
		}
	}
	for line := range strings.Lines(m.read("net/dev")) {
		name, rest, ok := strings.Cut(line, ":")
		name = strings.TrimSpace(name)
		fields := strings.Fields(rest)
		// Count real uplinks only; container bridges would count traffic twice.
		virtual := name == "lo" || strings.HasPrefix(name, "veth") || strings.HasPrefix(name, "br-") || strings.HasPrefix(name, "docker")
		if !ok || virtual || len(fields) < 9 {
			continue
		}
		c.rx += number(fields[0])
		c.tx += number(fields[8])
	}
	return c
}

func (m *metrics) collect(now time.Time) {
	m.mu.Lock()
	defer m.mu.Unlock()
	next := m.counters()
	if !m.lastAt.IsZero() {
		_, used := m.memory()
		s := sample{At: now.UTC(), Memory: used}
		if total := next.total - m.last.total; total > 0 {
			s.CPU = math.Round((next.busy-m.last.busy)/total*1000) / 10
		}
		if seconds := now.Sub(m.lastAt).Seconds(); seconds > 0 {
			// Counters restart at zero when an interface is recreated.
			s.Rx = math.Round(max(next.rx-m.last.rx, 0) / seconds)
			s.Tx = math.Round(max(next.tx-m.last.tx, 0) / seconds)
		}
		m.samples = append(m.samples, s)
		if extra := len(m.samples) - sampleKeep; extra > 0 {
			m.samples = m.samples[extra:]
		}
	}
	m.last, m.lastAt = next, now
}

func (m *metrics) run() {
	m.collect(time.Now())
	// A first point soon after start, so the charts are not empty for long.
	time.Sleep(2 * time.Second)
	for {
		m.collect(time.Now())
		time.Sleep(sampleEvery)
	}
}

// Averages neighbouring samples so a chart never gets more than samplePoints.
func downsample(samples []sample) []sample {
	step := (len(samples) + samplePoints - 1) / samplePoints
	if step <= 1 {
		return append([]sample{}, samples...)
	}
	result := make([]sample, 0, samplePoints)
	for start := 0; start < len(samples); start += step {
		group := samples[start:min(start+step, len(samples))]
		average := sample{At: group[len(group)-1].At}
		for _, s := range group {
			n := float64(len(group))
			average.CPU += s.CPU / n
			average.Memory += s.Memory / n
			average.Rx += s.Rx / n
			average.Tx += s.Tx / n
		}
		result = append(result, average)
	}
	return result
}

func (m *metrics) view(window time.Duration) metricsView {
	m.mu.Lock()
	defer m.mu.Unlock()
	info := hostInfo{Cores: runtime.NumCPU()}
	info.Hostname, _ = os.Hostname()
	info.MemoryTotal, _ = m.memory()
	if fields := strings.Fields(m.read("uptime")); len(fields) > 0 {
		info.UptimeSeconds = number(fields[0])
	}
	if fields := strings.Fields(m.read("loadavg")); len(fields) >= 3 {
		info.Load = [3]float64{number(fields[0]), number(fields[1]), number(fields[2])}
	}
	var disk syscall.Statfs_t
	if syscall.Statfs("/", &disk) == nil {
		block := uint64(disk.Bsize)
		info.DiskTotal = disk.Blocks * block
		info.DiskUsed = (disk.Blocks - disk.Bfree) * block
	}
	cutoff := time.Now().Add(-window)
	start := 0
	for start < len(m.samples) && m.samples[start].At.Before(cutoff) {
		start++
	}
	return metricsView{Host: info, Samples: downsample(m.samples[start:])}
}
