package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"p0d/internal/authtest"
	"p0d/internal/sidecar/sidecartest"
)

// The test binary doubles as a fake legacy server when P0D_FAKE_LEGACY is set, so the
// sidecar manager can start it like the real one.
func TestMain(m *testing.M) {
	if os.Getenv("P0D_FAKE_LEGACY") == "1" {
		runFakeLegacy()
		return
	}
	os.Setenv("P0CODE_SECRET_BACKEND", "file")
	os.Exit(m.Run())
}

func runFakeLegacy() {
	var baseDir string
	for i, arg := range os.Args {
		if arg == "--base-dir" {
			baseDir = os.Args[i+1]
		}
	}
	if os.Getenv("P0D_FAKE_LEGACY_MIGRATE") == "upgrade" {
		// An older state database gets its new column from the startup migrations.
		db, err := sql.Open("sqlite", filepath.Join(baseDir, "userdata", "statev2.sqlite"))
		if err == nil {
			_, err = db.Exec(authtest.UpgradeSessionsSchema)
		}
		if err != nil {
			log.Fatal(err)
		}
		db.Close()
	}
	if os.Getenv("P0D_FAKE_LEGACY_MIGRATE") == "1" {
		// Stands in for the real server's startup migrations.
		os.MkdirAll(filepath.Join(baseDir, "userdata"), 0o700)
		db, err := sql.Open("sqlite", filepath.Join(baseDir, "userdata", "statev2.sqlite"))
		if err == nil {
			_, err = db.Exec(authtest.SessionsSchema)
		}
		if err != nil {
			log.Fatal(err)
		}
		db.Close()
	}
	token := os.Getenv("P0D_INTERNAL_TOKEN")
	var turns atomic.Int32
	mux := http.NewServeMux()
	mux.HandleFunc("/api/p0d/busy", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-P0d-Internal-Token") != token {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		json.NewEncoder(w).Encode(map[string]bool{"busy": turns.Load() > 0})
	})
	mux.HandleFunc("/api/echo", func(w http.ResponseWriter, r *http.Request) {
		cookie := "t3_session_9_abc"
		if r.Header.Get("X-Forwarded-Proto") == "https" {
			cookie = "__Host-" + cookie
		}
		http.SetCookie(w, &http.Cookie{Name: cookie, Value: "issued"})
		json.NewEncoder(w).Encode(map[string]string{
			"token":         r.Header.Get("X-P0d-Internal-Token"),
			"session":       r.Header.Get("X-P0d-Session-Id"),
			"authorization": r.Header.Get("Authorization"),
			"cookie":        r.Header.Get("Cookie"),
			"host":          r.Host,
			"forwardedFor":  r.Header.Get("X-Forwarded-For"),
		})
	})
	mux.HandleFunc("/api/assets/", func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]string{
			"session": r.Header.Get("X-P0d-Session-Id"), "authorization": r.Header.Get("Authorization"),
		})
	})
	mux.HandleFunc("/oauth/token", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		w.WriteHeader(http.StatusTeapot)
		json.NewEncoder(w).Encode(map[string]string{"body": string(body), "dpop": r.Header.Get("DPoP")})
	})
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-P0d-Internal-Token") != token {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		session := r.Header.Get("X-P0d-Session-Id")
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		ws.SetReadLimit(-1)
		ctx := r.Context()
		acks := make(chan struct{}, 8)
		write := func(v any) {
			b, _ := json.Marshal(v)
			ws.Write(ctx, websocket.MessageText, b)
		}
		for {
			_, data, err := ws.Read(ctx)
			if err != nil {
				return
			}
			var msg struct {
				Tag     string          `json:"_tag"`
				ID      json.RawMessage `json:"id"`
				Method  string          `json:"tag"`
				Payload json.RawMessage `json:"payload"`
			}
			json.Unmarshal(data, &msg)
			switch {
			case msg.Tag == "Ack":
				acks <- struct{}{}
			case msg.Tag == "Ping":
				write(map[string]string{"_tag": "Pong"})
			case msg.Method == "legacy.echo":
				write(map[string]any{"_tag": "Exit", "requestId": msg.ID, "exit": map[string]any{
					"_tag": "Success", "value": map[string]any{"session": session, "query": r.URL.RawQuery, "payload": msg.Payload},
				}})
			case msg.Method == "legacy.stream":
				go func(id json.RawMessage) {
					for i := 1; i <= 2; i++ {
						write(map[string]any{"_tag": "Chunk", "requestId": id, "values": []int{i}})
						<-acks
					}
					write(map[string]any{"_tag": "Exit", "requestId": id, "exit": map[string]any{"_tag": "Success", "value": nil}})
				}(msg.ID)
			case msg.Method == "legacy.defect":
				write(map[string]any{"_tag": "Defect", "defect": "fake defect"})
			case msg.Method == "legacy.startTurn":
				// Like thread.turn.start: answers at once, then works on, then leaves a marker.
				var turn struct {
					Ms     int    `json:"ms"`
					Marker string `json:"marker"`
				}
				json.Unmarshal(msg.Payload, &turn)
				turns.Add(1)
				go func() {
					time.Sleep(time.Duration(turn.Ms) * time.Millisecond)
					os.WriteFile(turn.Marker, []byte("done"), 0o600)
					turns.Add(-1)
				}()
				write(map[string]any{"_tag": "Exit", "requestId": msg.ID, "exit": map[string]any{"_tag": "Success", "value": nil}})
			case msg.Method == "legacy.hang":
			}
		}
	})
	sidecartest.Serve(mux)
}

type harness struct {
	t     *testing.T
	home  *authtest.Home
	srv   *Server
	token string
}

func start(t *testing.T, legacy bool) *harness {
	t.Helper()
	return startWith(t, legacy, nil)
}

func startWith(t *testing.T, legacy bool, configure func(*authtest.Home, *Config)) *harness {
	t.Helper()
	return startOn(t, authtest.New(t), legacy, configure)
}

func startOn(t *testing.T, home *authtest.Home, legacy bool, configure func(*authtest.Home, *Config)) *harness {
	t.Helper()
	home.AddSession(t, "s1", "client", authtest.AllScopes, "")
	cfg := Config{Home: home.Dir, Host: "127.0.0.1", ReadyFile: home.Dir + "/ready.json", Version: "test", LegacyIdle: 200 * time.Millisecond,
		Logger: log.New(io.Discard, "", 0)}
	if configure != nil {
		configure(home, &cfg)
	}
	if legacy {
		t.Setenv("P0D_FAKE_LEGACY", "1")
		cfg.Legacy = []string{os.Args[0]}
	}
	srv, err := Start(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { srv.Close() })
	return &harness{t: t, home: home, srv: srv, token: home.SessionToken("s1", "client", time.Hour, "")}
}

type client struct {
	t  *testing.T
	ws *websocket.Conn
}

func (h *harness) dial(query string, token string) *client {
	h.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	url := strings.Replace(h.srv.URL(), "http", "ws", 1) + "/ws?orchestrationProtocol=2" + query
	ws, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": {"Bearer " + token}}, CompressionMode: websocket.CompressionContextTakeover,
	})
	if err != nil {
		h.t.Fatal(err)
	}
	ws.SetReadLimit(-1)
	h.t.Cleanup(func() { ws.CloseNow() })
	return &client{t: h.t, ws: ws}
}

func (c *client) send(frame string) {
	c.t.Helper()
	if err := c.ws.Write(context.Background(), websocket.MessageText, []byte(frame)); err != nil {
		c.t.Fatal(err)
	}
}

// next returns the next message that is not a heartbeat, joining frame parts.
func (c *client) next() map[string]any {
	c.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	pending := ""
	for {
		_, data, err := c.ws.Read(ctx)
		if err != nil {
			c.t.Fatal(err)
		}
		frame := string(data)
		if strings.HasPrefix(frame, "\x1e") {
			pending += frame[1:]
			continue
		}
		frame, pending = pending+frame, ""
		var msg map[string]any
		if err := json.Unmarshal([]byte(frame), &msg); err != nil {
			c.t.Fatalf("bad frame %q: %v", frame, err)
		}
		if msg["_tag"] != "Pong" {
			return msg
		}
	}
}

func exitOf(t *testing.T, msg map[string]any) map[string]any {
	t.Helper()
	if msg["_tag"] != "Exit" {
		t.Fatalf("want Exit, got %v", msg)
	}
	return msg["exit"].(map[string]any)
}

func TestHealthzAndReadyFile(t *testing.T) {
	h := start(t, false)
	res, err := http.Get(h.srv.URL() + "/healthz")
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("healthz: %v %v", res, err)
	}
	data, err := os.ReadFile(h.home.Dir + "/ready.json")
	if err != nil {
		t.Fatal(err)
	}
	var ready struct {
		Pid     int    `json:"pid"`
		Port    int    `json:"port"`
		URL     string `json:"url"`
		Version string `json:"version"`
	}
	json.Unmarshal(data, &ready)
	if ready.Pid != os.Getpid() || ready.Port != h.srv.Port() || ready.URL != h.srv.URL() || ready.Version != "test" {
		t.Fatalf("ready file %s", data)
	}
}

func TestUpgradeRejections(t *testing.T) {
	h := start(t, false)
	ws := strings.Replace(h.srv.URL(), "http", "ws", 1) + "/ws"
	ctx := context.Background()
	if _, res, err := websocket.Dial(ctx, ws, nil); err == nil || res.StatusCode != http.StatusUpgradeRequired {
		t.Fatalf("missing protocol: %v %v", res, err)
	}
	_, res, err := websocket.Dial(ctx, ws+"?orchestrationProtocol=2", nil)
	if err == nil || res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("missing credential: %v %v", res, err)
	}
	var body map[string]string
	json.NewDecoder(res.Body).Decode(&body)
	if body["_tag"] != "EnvironmentAuthInvalidError" || body["reason"] != "missing_credential" {
		t.Fatalf("401 body %v", body)
	}
}

func TestNativeMethods(t *testing.T) {
	h := start(t, false)
	c := h.dial("", h.token)

	c.send(`{"_tag":"Ping"}`)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, data, err := c.ws.Read(ctx); err != nil || string(data) != `{"_tag":"Pong"}` {
		t.Fatalf("ping: %s %v", data, err)
	}

	c.send(`{"_tag":"Request","id":0,"tag":"server.probe","payload":{},"headers":[]}`)
	msg := c.next()
	exit := exitOf(t, msg)
	if msg["requestId"] != float64(0) || exit["_tag"] != "Success" || exit["value"].(map[string]any)["serverTime"] == "" {
		t.Fatalf("probe: %v", msg)
	}

	// String ids come back as strings; batches are allowed.
	c.send(`[{"_tag":"Request","id":"a","tag":"nope","payload":{},"headers":[]},{"_tag":"Request","id":"b","tag":"server.probe","payload":{},"headers":[]}]`)
	first, second := c.next(), c.next()
	if first["requestId"] != "a" || second["requestId"] != "b" {
		t.Fatalf("batch: %v %v", first, second)
	}
	cause := exitOf(t, first)["cause"].([]any)[0].(map[string]any)
	if cause["_tag"] != "Die" || cause["defect"] != "Unknown request tag: nope" {
		t.Fatalf("unknown tag: %v", first)
	}

	c.send(`{"_tag":"Request","id":5,"tag":"p0d.subscribeStatus","payload":{},"headers":[]}`)
	chunk := c.next()
	values := chunk["values"].([]any)
	if chunk["_tag"] != "Chunk" || values[0].(map[string]any)["version"] != "test" {
		t.Fatalf("status chunk: %v", chunk)
	}
	c.send(`{"_tag":"Ack","requestId":5}`)
	c.send(`{"_tag":"Interrupt","requestId":5,"interruptors":[]}`)
	cause = exitOf(t, c.next())["cause"].([]any)[0].(map[string]any)
	if cause["_tag"] != "Interrupt" {
		t.Fatalf("interrupt: %v", cause)
	}

	c.send(`{"_tag":"Bogus"}`)
	if msg := c.next(); msg["_tag"] != "Defect" || msg["defect"] != "Unknown request tag: Bogus" {
		t.Fatalf("bogus: %v", msg)
	}
}

func TestScopeCheck(t *testing.T) {
	h := start(t, false)
	h.home.AddSession(t, "limited", "client", []string{"access:read"}, "")
	c := h.dial("", h.home.SessionToken("limited", "client", time.Hour, ""))
	c.send(`{"_tag":"Request","id":1,"tag":"server.probe","payload":{},"headers":[]}`)
	cause := exitOf(t, c.next())["cause"].([]any)[0].(map[string]any)
	failure := cause["error"].(map[string]any)
	if cause["_tag"] != "Fail" || failure["_tag"] != "EnvironmentAuthorizationError" || failure["requiredScope"] != "orchestration:read" {
		t.Fatalf("scope failure: %v", cause)
	}
}

// waitClosed reads until the server ends the socket.
func (c *client) waitClosed() {
	c.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for {
		_, data, err := c.ws.Read(ctx)
		if err == nil {
			if strings.Contains(string(data), "Exit") {
				c.t.Fatalf("request answered after its session ended: %s", data)
			}
			continue
		}
		if websocket.CloseStatus(err) != websocket.StatusNormalClosure {
			c.t.Fatalf("want normal close, got %v", err)
		}
		return
	}
}

func setFor[T any](t *testing.T, target *T, value T) {
	old := *target
	*target = value
	t.Cleanup(func() { *target = old })
}

func TestSessionRevocationClosesSocket(t *testing.T) {
	setFor(t, &sessionCheckInterval, 50*time.Millisecond)
	h := start(t, false)
	c := h.dial("", h.token)
	h.home.Revoke(t, "s1")
	c.waitClosed()
}

func TestRequestAfterRevocationIsRefused(t *testing.T) {
	setFor(t, &sessionCheckInterval, time.Hour)
	setFor(t, &requestCheckAge, 0)
	h := start(t, false)
	c := h.dial("", h.token)
	probe := `{"_tag":"Request","id":1,"tag":"server.probe","payload":{},"headers":[]}`
	c.send(probe)
	if exitOf(t, c.next())["_tag"] != "Success" {
		t.Fatal("live session refused")
	}
	h.home.Revoke(t, "s1")
	c.send(probe)
	c.waitClosed()
}

func TestSocketClosesAtExpiry(t *testing.T) {
	setFor(t, &sessionCheckInterval, time.Hour)
	h := start(t, false)
	h.home.ExpireAt(t, "s1", time.Now().Add(time.Second))
	h.dial("", h.token).waitClosed()
}

func TestReplayMarkersArePruned(t *testing.T) {
	home := authtest.New(t)
	marker := filepath.Join(home.Dir, "secrets", "dpop-proof-old.bin")
	if err := os.WriteFile(marker, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	aged := time.Now().Add(-25 * time.Hour)
	if err := os.Chtimes(marker, aged, aged); err != nil {
		t.Fatal(err)
	}
	srv, err := Start(Config{Home: home.Dir, Host: "127.0.0.1", Logger: log.New(io.Discard, "", 0)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { srv.Close() })
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		if _, err := os.Stat(marker); os.IsNotExist(err) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("old marker still there")
		}
	}
}

func TestProxyToLegacy(t *testing.T) {
	oldIdle := upstreamIdle
	upstreamIdle = 100 * time.Millisecond
	t.Cleanup(func() { upstreamIdle = oldIdle })
	h := start(t, true)
	if st, _ := h.srv.Legacy().Status(); st.State != "stopped" {
		t.Fatalf("legacy started eagerly: %+v", st)
	}

	c := h.dial("&clientSurface=web&frameParts=1&dpop=ignored", h.token)
	big := strings.Repeat("é", 60*1024)
	c.send(`{"_tag":"Request","id":1,"tag":"legacy.echo","payload":{"text":"` + big + `"},"headers":[]}`)
	c.send(`{"_tag":"Request","id":2,"tag":"server.probe","payload":{},"headers":[]}`)
	got := map[float64]map[string]any{}
	for range 2 {
		msg := c.next()
		got[msg["requestId"].(float64)] = exitOf(t, msg)
	}
	echo := got[1]["value"].(map[string]any)
	if echo["session"] != "s1" || echo["query"] != "clientSurface=web&orchestrationProtocol=2" {
		t.Fatalf("legacy saw %v", echo)
	}
	if echo["payload"].(map[string]any)["text"] != big {
		t.Fatal("large proxied frame did not survive frame parts")
	}
	if got[2]["_tag"] != "Success" {
		t.Fatalf("native call next to proxied call: %v", got[2])
	}

	c.send(`{"_tag":"Request","id":3,"tag":"legacy.stream","payload":{},"headers":[]}`)
	for i := 1; i <= 2; i++ {
		chunk := c.next()
		if chunk["_tag"] != "Chunk" || chunk["values"].([]any)[0] != float64(i) {
			t.Fatalf("chunk %d: %v", i, chunk)
		}
		c.send(`{"_tag":"Ack","requestId":3}`)
	}
	if exitOf(t, c.next())["_tag"] != "Success" {
		t.Fatal("stream did not end")
	}

	// A legacy socket defect fails only the proxied requests in flight.
	c.send(`{"_tag":"Request","id":4,"tag":"legacy.hang","payload":{},"headers":[]}`)
	c.send(`{"_tag":"Request","id":5,"tag":"legacy.defect","payload":{},"headers":[]}`)
	for range 2 {
		cause := exitOf(t, c.next())["cause"].([]any)[0].(map[string]any)
		if cause["_tag"] != "Die" || cause["defect"] != "fake defect" {
			t.Fatalf("defect: %v", cause)
		}
	}

	// HTTP: a verified credential becomes the trusted session header; spoofed headers are dropped.
	req, _ := http.NewRequest("GET", h.srv.URL()+"/api/echo", nil)
	req.Header.Set("Authorization", "Bearer "+h.token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	var seen map[string]string
	json.NewDecoder(res.Body).Decode(&seen)
	if seen["session"] != "s1" || seen["authorization"] != "" || seen["token"] == "" || seen["forwardedFor"] != "127.0.0.1" {
		t.Fatalf("legacy saw %v", seen)
	}
	if !strings.HasPrefix(res.Header.Get("Set-Cookie"), h.srv.auth.CookieName+"=issued") {
		t.Fatalf("cookie not renamed: %s", res.Header.Get("Set-Cookie"))
	}
	req, _ = http.NewRequest("GET", h.srv.URL()+"/api/echo", nil)
	req.Header.Set("X-Forwarded-Proto", "https")
	req.Header.Set("Cookie", "__Host-"+h.srv.auth.CookieName+"="+h.token)
	res, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	seen = nil
	json.NewDecoder(res.Body).Decode(&seen)
	if seen["session"] != "s1" || seen["cookie"] != "" {
		t.Fatalf("legacy saw %v over HTTPS", seen)
	}
	if !strings.HasPrefix(res.Header.Get("Set-Cookie"), "__Host-"+h.srv.auth.CookieName+"=issued") {
		t.Fatalf("HTTPS cookie not renamed: %s", res.Header.Get("Set-Cookie"))
	}
	req, _ = http.NewRequest("GET", h.srv.URL()+"/api/echo", nil)
	req.Header.Set("X-P0d-Session-Id", "s1")
	req.Header.Set("X-P0d-Internal-Token", "guess")
	res, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	seen = nil
	json.NewDecoder(res.Body).Decode(&seen)
	if seen["session"] != "" || seen["token"] != "" {
		t.Fatalf("spoofed identity reached legacy: %v", seen)
	}

	// A ticket is not a session: the legacy server decides which routes take it.
	res, err = http.Get(h.srv.URL() + "/api/echo?wsTicket=" + h.home.Ticket("s1", "media", ""))
	if err != nil {
		t.Fatal(err)
	}
	seen = nil
	json.NewDecoder(res.Body).Decode(&seen)
	if seen["session"] != "" || seen["token"] != "" {
		t.Fatalf("media ticket became a session: %v", seen)
	}

	// Idle: the client's legacy socket closes, then the legacy server stops.
	deadline := time.Now().Add(10 * time.Second)
	for {
		st, _ := h.srv.Legacy().Status()
		if st.State == "stopped" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("legacy never went idle: %+v", st)
		}
		time.Sleep(50 * time.Millisecond)
	}

	// It starts again on demand.
	c.send(`{"_tag":"Request","id":6,"tag":"legacy.echo","payload":{},"headers":[]}`)
	if exitOf(t, c.next())["_tag"] != "Success" {
		t.Fatal("legacy did not restart")
	}
}

func TestClosePreservesReplacementReadyFile(t *testing.T) {
	h := start(t, false)
	path := h.home.Dir + "/ready.json"
	replacement := []byte(`{"pid":123456,"url":"http://127.0.0.1:12345"}`)
	if err := os.WriteFile(path, replacement, 0600); err != nil {
		t.Fatal(err)
	}
	h.srv.Close()
	got, err := os.ReadFile(path)
	if err != nil || string(got) != string(replacement) {
		t.Fatalf("replacement ready file lost: %s, %v", got, err)
	}
}

// A turn outlives the RPC that started it; the idle sidecar must not be stopped under it.
func TestLegacyStaysUpWhileTurnRuns(t *testing.T) {
	oldIdle := upstreamIdle
	upstreamIdle = 100 * time.Millisecond
	t.Cleanup(func() { upstreamIdle = oldIdle })
	h := start(t, true)
	marker := filepath.Join(t.TempDir(), "turn-done")

	c := h.dial("&frameParts=1", h.token)
	c.send(`{"_tag":"Request","id":1,"tag":"legacy.startTurn","payload":{"ms":2000,"marker":` + strconvQuote(marker) + `},"headers":[]}`)
	if exitOf(t, c.next())["_tag"] != "Success" {
		t.Fatal("turn did not start")
	}
	started, _ := h.srv.Legacy().Status()

	// Upstream idle (100ms) and sidecar idle (200ms) both expire several times over.
	time.Sleep(1200 * time.Millisecond)
	if st, _ := h.srv.Legacy().Status(); st.State != "running" || st.Pid != started.Pid || st.Users != 0 {
		t.Fatalf("legacy did not stay up for the turn: %+v (started %+v)", st, started)
	}

	deadline := time.Now().Add(10 * time.Second)
	for {
		if st, _ := h.srv.Legacy().Status(); st.State == "stopped" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("legacy never stopped after the turn ended")
		}
		time.Sleep(50 * time.Millisecond)
	}
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("turn was cut short: %v", err)
	}
}

func strconvQuote(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}
