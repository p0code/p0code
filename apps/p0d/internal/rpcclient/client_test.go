package rpcclient

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"strings"
	"testing"
	"time"

	"p0d/internal/authtest"
	"p0d/internal/rpc"
	"p0d/internal/server"
)

func TestMain(m *testing.M) {
	os.Setenv("P0CODE_SECRET_BACKEND", "file")
	os.Exit(m.Run())
}

func startP0d(t *testing.T) (*server.Server, string) {
	t.Helper()
	home := authtest.New(t)
	home.AddSession(t, "s1", "tui", authtest.AllScopes, "")
	srv, err := server.Start(server.Config{Home: home.Dir, Host: "127.0.0.1", Version: "test", Logger: log.New(io.Discard, "", 0)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { srv.Close() })
	return srv, home.SessionToken("s1", "tui", time.Hour, "")
}

func TestCallStreamAndFailures(t *testing.T) {
	srv, token := startP0d(t)
	big := strings.Repeat("é", 40*1024)
	srv.Registry().Stream("test.count", "", func(ctx context.Context, call *rpc.Call, emit func(...any) error) error {
		for i := range 3 {
			if err := emit(i); err != nil {
				return err
			}
		}
		return emit(big)
	})
	srv.Registry().Unary("test.fail", "", func(ctx context.Context, call *rpc.Call) (any, error) {
		return nil, rpc.Fail(map[string]string{"_tag": "NopeError", "message": "nope"})
	})
	blocked := make(chan struct{})
	srv.Registry().Stream("test.forever", "", func(ctx context.Context, call *rpc.Call, emit func(...any) error) error {
		emit("ready")
		<-ctx.Done()
		close(blocked)
		return ctx.Err()
	})

	ctx := t.Context()
	c, err := Dial(ctx, srv.URL(), token, "tui")
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()

	var probe struct {
		ServerTime string `json:"serverTime"`
	}
	if err := c.Call(ctx, "server.probe", nil, &probe); err != nil || probe.ServerTime == "" {
		t.Fatalf("probe: %v %+v", err, probe)
	}

	var got []json.RawMessage
	if err := c.Stream(ctx, "test.count", nil, func(v json.RawMessage) { got = append(got, v) }); err != nil {
		t.Fatal(err)
	}
	if len(got) != 4 || string(got[2]) != "2" {
		t.Fatalf("stream values: %d", len(got))
	}
	var s string
	json.Unmarshal(got[3], &s)
	if s != big {
		t.Fatal("split frame was not reassembled")
	}

	var failure *Failure
	if err := c.Call(ctx, "test.fail", nil, nil); !errors.As(err, &failure) || failure.Tag != "NopeError" || failure.Message != "nope" {
		t.Fatalf("expected NopeError, got %v", err)
	}
	if err := c.Call(ctx, "no.such.method", nil, nil); !errors.As(err, &failure) || failure.Tag != "Die" {
		t.Fatalf("expected Die, got %v", err)
	}

	sctx, cancel := context.WithCancel(ctx)
	err = c.Stream(sctx, "test.forever", nil, func(json.RawMessage) { cancel() })
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected cancel, got %v", err)
	}
	select {
	case <-blocked:
	case <-time.After(5 * time.Second):
		t.Fatal("server handler was not interrupted")
	}
}

func TestDialRejectsBadToken(t *testing.T) {
	srv, _ := startP0d(t)
	if _, err := Dial(t.Context(), srv.URL(), "bogus", "tui"); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expected unauthorized, got %v", err)
	}
}

func TestParsePairingURL(t *testing.T) {
	origin, token, err := ParsePairingURL("https://box.example:3773/pair#token=abc123")
	if err != nil || origin != "https://box.example:3773" || token != "abc123" {
		t.Fatalf("%q %q %v", origin, token, err)
	}
	if _, _, err := ParsePairingURL("https://box.example/pair"); err == nil {
		t.Fatal("expected missing-token error")
	}
}
