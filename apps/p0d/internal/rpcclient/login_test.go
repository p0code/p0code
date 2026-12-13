package rpcclient

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestSignInAtSendsTheCredentialOnlyToTheExpectedEnvironment(t *testing.T) {
	serve := func(envID string, got *string) *httptest.Server {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/base/.well-known/t3/environment":
				json.NewEncoder(w).Encode(map[string]any{"environmentId": envID})
			case "/base/oauth/token":
				r.ParseForm()
				*got = r.PostForm.Get("subject_token")
				json.NewEncoder(w).Encode(map[string]any{"access_token": "session", "token_type": "Bearer", "expires_in": 60})
			default:
				http.NotFound(w, r)
			}
		}))
		t.Cleanup(srv.Close)
		return srv
	}
	var strangerGot, peerGot string
	stranger, peer := serve("someone-else", &strangerGot), serve("env-1", &peerGot)

	creds, err := SignInAt(t.Context(), []string{stranger.URL + "/base", peer.URL + "/base/"}, "env-1", "one-time", "p0tui")
	if err != nil || creds.Token != "session" {
		t.Fatalf("SignInAt = %+v, %v", creds, err)
	}
	if strangerGot != "" {
		t.Fatalf("a different environment received the credential %q", strangerGot)
	}
	if peerGot != "one-time" {
		t.Fatalf("the linked environment got %q", peerGot)
	}
	if _, err := SignInAt(t.Context(), []string{stranger.URL + "/base"}, "env-1", "one-time", "p0tui"); err == nil || strangerGot != "" {
		t.Fatalf("only a wrong environment: err %v, sent %q", err, strangerGot)
	}
}

func TestExpiredSignInsAreIgnored(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	now := time.Now()
	if !(&Credentials{ExpiresAt: now.Add(-time.Second)}).Expired(now) || (&Credentials{}).Expired(now) {
		t.Fatal("Expired")
	}
	SaveEnvironment(Environment{ID: "old", ExpiresAt: now.Add(-time.Minute)})
	SaveEnvironment(Environment{ID: "live", ExpiresAt: now.Add(time.Hour)})
	SaveEnvironment(Environment{ID: "forever"})
	ForgetEnvironment("forever")
	envs := LoadEnvironments()
	if len(envs) != 1 || envs[0].ID != "live" {
		t.Fatalf("environments %+v", envs)
	}
}
