package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	mmdb "github.com/oschwald/maxminddb-golang/v2"
)

func writeTrafficLog(out *strings.Builder, listen string) {
	fmt.Fprintf(out, ` log {
  output net udp/%s
  format filter {
   wrap json
   fields {
    request>headers delete
    request>uri delete
    request>tls delete
    resp_headers delete
    user_id delete
   }
  }
 }
`, listen)
}

func (c config) crowdSecHandlers() string {
	switch c.CrowdSec {
	case "ip":
		return "  crowdsec\n"
	case "appsec":
		return "  crowdsec\n  appsec\n"
	default:
		return ""
	}
}

// Without an AppSec URL the Caddy handler silently skips inspection.
// Require a body limit because this route also receives source archives.
type crowdSecConfig struct {
	API       string `json:"api_url"`
	AppSec    string `json:"appsec_url"`
	BodyLimit int    `json:"appsec_max_body_bytes"`
}

func (c *crowdSecConfig) validate(mode string) error {
	local := func(endpoint string) bool {
		address, ok := strings.CutPrefix(strings.TrimSuffix(endpoint, "/"), "http://")
		host, err := netip.ParseAddrPort(address)
		return ok && err == nil && host.Addr().IsLoopback() && host.Addr().Zone() == "" && host.Port() != 0
	}
	if c == nil || !local(c.API) {
		return errors.New("configure a global CrowdSec block with a numeric loopback http:// api_url in Caddy")
	}
	if mode == "appsec" && (!local(c.AppSec) || c.BodyLimit <= 0) {
		return errors.New("configure CrowdSec with a numeric loopback http:// appsec_url and positive appsec_max_body_bytes in Caddy")
	}
	return nil
}

func writeWAF(out *strings.Builder, blocked []string) {
	out.WriteString(`  @private_files path /.env /.env.* /.git /.git/* /.svn /.svn/* /.aws /.aws/* /.ssh /.ssh/* /.htpasswd
  respond @private_files 403
  @unsafe_methods method TRACE TRACK CONNECT
  respond @unsafe_methods 403
`)
	if len(blocked) > 0 {
		fmt.Fprintf(out, "  @blocked remote_ip %s\n  respond @blocked 403\n", strings.Join(blocked, " "))
	}
}

type visit struct {
	host   string
	ip     netip.Addr
	status int
	at     time.Time
}
type trafficBuffer struct {
	mu     sync.Mutex
	visits []visit
	next   int
	conn   net.PacketConn
	db     *mmdb.Reader
}

const maxVisits = 8192

func startTraffic(addr, dir string) *trafficBuffer {
	t := &trafficBuffer{}
	var err error
	t.db, err = mmdb.Open(filepath.Join(dir, "country.mmdb"))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		fmt.Fprintln(os.Stderr, "Country lookup unavailable:", err)
	}
	c, err := net.ListenPacket("udp", addr)
	if err != nil {
		fmt.Fprintln(os.Stderr, "Traffic analytics disabled:", err)
		return t
	}
	t.conn = c
	go func() {
		b := make([]byte, 4096)
		for {
			n, _, err := c.ReadFrom(b)
			if err != nil {
				return
			}
			t.record(b[:n], time.Now())
		}
	}()
	return t
}

func (t *trafficBuffer) close() {
	if t.conn != nil {
		t.conn.Close()
	}
	if t.db != nil {
		t.db.Close()
	}
}

func (t *trafficBuffer) record(b []byte, now time.Time) {
	var row struct {
		Request struct {
			Host     string
			RemoteIP string `json:"remote_ip"`
		}
		Status int
	}
	if json.Unmarshal(b, &row) != nil || row.Status < 100 || row.Status > 599 {
		return
	}
	ip, err := netip.ParseAddr(row.Request.RemoteIP)
	if err != nil || ip.Zone() != "" {
		return
	}
	host := row.Request.Host
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	if len(host) > 253 || host == "" {
		return
	}
	v := visit{strings.ToLower(strings.TrimSuffix(host, ".")), ip.Unmap(), row.Status, now}
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(t.visits) < maxVisits {
		t.visits = append(t.visits, v)
	} else {
		t.visits[t.next] = v
		t.next = (t.next + 1) % maxVisits
	}
}

type visitor struct {
	IP       string    `json:"ip"`
	Country  string    `json:"country"`
	Requests int       `json:"requests"`
	Last     time.Time `json:"last"`
}
type trafficView struct {
	Analytics  bool      `json:"analytics"`
	Available  bool      `json:"available"`
	Geo        bool      `json:"geo"`
	WAF        bool      `json:"waf"`
	CrowdSec   string    `json:"crowdsec,omitempty"`
	BlockedIPs []string  `json:"blockedIps"`
	Requests   int       `json:"requests"`
	Unique     int       `json:"unique"`
	Forbidden  int       `json:"forbidden"`
	Errors     int       `json:"errors"`
	Top        []visitor `json:"top"`
}

func (t *trafficBuffer) view(st *state, name string) (trafficView, error) {
	a, ok := st.Apps[name]
	if !ok {
		return trafficView{}, errMissing
	}
	v := trafficView{Analytics: !a.AnalyticsSince.IsZero(), Available: t != nil && t.conn != nil, Geo: t != nil && t.db != nil, WAF: a.WAF, CrowdSec: st.Config.CrowdSec, BlockedIPs: append([]string{}, a.BlockedIPs...), Top: []visitor{}}
	if t == nil || !v.Analytics {
		return v, nil
	}
	cutoff := time.Now().Add(-24 * time.Hour)
	hosts := map[string]bool{a.Subdomain + "." + st.Config.BaseDomain: true}
	for _, d := range a.Domains {
		hosts[d] = true
	}
	byIP := map[netip.Addr]visitor{}
	t.mu.Lock()
	rows := slices.Clone(t.visits)
	t.mu.Unlock()
	for _, r := range rows {
		if r.at.Before(cutoff) || r.at.Before(a.AnalyticsSince) || !hosts[r.host] {
			continue
		}
		v.Requests++
		if r.status == 403 {
			v.Forbidden++
		}
		if r.status >= 500 {
			v.Errors++
		}
		item := byIP[r.ip]
		item.Requests++
		if r.at.After(item.Last) {
			item.Last = r.at
		}
		byIP[r.ip] = item
	}
	v.Unique = len(byIP)
	for ip, item := range byIP {
		item.IP = ip.String()
		v.Top = append(v.Top, item)
	}
	slices.SortFunc(v.Top, func(a, b visitor) int {
		if a.Requests != b.Requests {
			return b.Requests - a.Requests
		}
		return strings.Compare(a.IP, b.IP)
	})
	if len(v.Top) > 20 {
		v.Top = v.Top[:20]
	}
	if t.db != nil {
		for i, p := range v.Top {
			var record struct {
				Country struct {
					ISO string `maxminddb:"iso_code"`
				} `maxminddb:"country"`
			}
			if t.db.Lookup(netip.MustParseAddr(p.IP)).Decode(&record) == nil {
				v.Top[i].Country = record.Country.ISO
			}
		}
	}
	return v, nil
}

type trafficInput struct {
	Name       string    `json:"name"`
	WAF        *bool     `json:"waf,omitempty"`
	Analytics  *bool     `json:"analytics,omitempty"`
	BlockedIPs *[]string `json:"blockedIps,omitempty"`
}

// access takes the deployment lock and checks the caller again under it.
func (s service) setTraffic(ctx context.Context, in trafficInput, access func(func(*state) error) error) (trafficView, error) {
	var view trafficView
	err := access(func(st *state) error {
		a, ok := st.Apps[in.Name]
		if !ok {
			return errMissing
		}
		if err := st.claimApp(in.Name); err != nil {
			return err
		}
		if in.WAF == nil && in.Analytics == nil && in.BlockedIPs == nil {
			return errors.New("choose a setting to change")
		}
		if in.WAF != nil {
			a.WAF = *in.WAF
		}
		if in.Analytics != nil {
			if !*in.Analytics {
				a.AnalyticsSince = time.Time{}
			} else if a.AnalyticsSince.IsZero() {
				if s.traffic == nil || s.traffic.conn == nil {
					return errors.New("analytics listener unavailable")
				}
				a.AnalyticsSince = time.Now().UTC()
			}
		}
		if in.BlockedIPs != nil {
			if len(*in.BlockedIPs) > 64 {
				return errors.New("at most 64 IPs or networks")
			}
			a.BlockedIPs = nil
			for _, raw := range *in.BlockedIPs {
				if ip, err := netip.ParseAddr(raw); err == nil && ip.Zone() == "" {
					a.BlockedIPs = append(a.BlockedIPs, ip.Unmap().String())
				} else if p, err := netip.ParsePrefix(raw); err == nil && p.Bits() != 0 && p == p.Masked() {
					a.BlockedIPs = append(a.BlockedIPs, p.String())
				} else {
					return errors.New("use individual IPs or canonical CIDR networks, excluding /0")
				}
			}
		}
		st.Apps[in.Name] = a
		if err := s.apply(ctx, st); err != nil {
			return err
		}
		view, _ = s.traffic.view(st, in.Name)
		return nil
	})
	return view, err
}

func (s service) registerTraffic(mux *http.ServeMux) {
	s.portalRoute(mux, "GET /api/portal/traffic", func(_ context.Context, w http.ResponseWriter, r *http.Request, st state) (any, error) {
		w.Header().Set("Cache-Control", "no-store")
		return s.traffic.view(&st, r.URL.Query().Get("name"))
	})
	s.portalRoute(mux, "POST /api/portal/traffic", func(ctx context.Context, w http.ResponseWriter, r *http.Request, _ state) (any, error) {
		var in trafficInput
		if err := decode(w, r, &in); err != nil {
			return nil, err
		}
		return s.setTraffic(ctx, in, func(fn func(*state) error) error { return s.adminAccess(r, fn) })
	})
}

func (s service) trafficTools(server *mcp.Server) {
	mcp.AddTool(server, &mcp.Tool{Name: "app_traffic", Description: "Read app WAF settings and recent traffic (up to 24h, last 8192 requests across apps since restart). Top 20 peer IPs, optional country codes. 403 includes app refusals.", Annotations: &mcp.ToolAnnotations{ReadOnlyHint: true}}, func(_ context.Context, _ *mcp.CallToolRequest, in mcpAppInput) (*mcp.CallToolResult, trafficView, error) {
		st, err := s.store.read()
		if err != nil {
			return nil, trafficView{}, err
		}
		v, err := s.traffic.view(&st, in.Name)
		return nil, v, err
	})
	mcp.AddTool(server, &mcp.Tool{Name: "configure_app_traffic", Description: "Set waf or analytics per app. Optional blockedIps replaces the entire list (up to 64 direct peer IPs/CIDRs, [] clears) enforced only with WAF on. Analytics retains peer IPs in memory."}, func(ctx context.Context, req *mcp.CallToolRequest, in trafficInput) (*mcp.CallToolResult, trafficView, error) {
		ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		v, err := s.setTraffic(ctx, in, func(fn func(*state) error) error { return s.mcpAccess(req, fn) })
		return nil, v, err
	})
}
