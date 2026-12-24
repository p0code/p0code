package rpcclient

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"
)

// Credentials is a saved sign-in to one backend.
type Credentials struct {
	URL       string    `json:"url"`
	Token     string    `json:"token"`
	ExpiresAt time.Time `json:"expiresAt,omitzero"`
	// Local marks a sign-in made with this machine's own install; its URL is looked up
	// again on every launch because the backend's port changes.
	Local bool `json:"local,omitempty"`
	// EnvironmentID is the machine this signs in to; empty on sign-ins saved without it.
	EnvironmentID string `json:"environmentId,omitempty"`
}

// Expired reports whether the server has stopped accepting the token. A zero ExpiresAt
// is a server that didn't say.
func (c *Credentials) Expired(now time.Time) bool {
	return !c.ExpiresAt.IsZero() && !now.Before(c.ExpiresAt)
}

// ParsePairingURL splits "https://host/pair#token=..." into the backend origin and the
// pairing token. A bare token is not accepted; it needs an origin.
func ParsePairingURL(raw string) (origin, token string, err error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" {
		return "", "", errors.New("expected a pairing link like https://host/pair#token=…")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return "", "", errors.New("the pairing link must start with http:// or https://")
	}
	values, _ := url.ParseQuery(u.Fragment)
	token = values.Get("token")
	if token == "" {
		token = u.Query().Get("token")
	}
	if token == "" {
		return "", "", errors.New("the pairing link has no token")
	}
	return u.Scheme + "://" + u.Host, token, nil
}

// A redirect would resend a credential to wherever it points, so none are followed.
var noRedirect = &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

// ErrApprovalPending means the host must approve this device before the exchange works.
var ErrApprovalPending = errors.New("waiting for the host to approve this device")

// ExchangePairingToken trades a one-time pairing token for a bearer access token.
func ExchangePairingToken(ctx context.Context, origin, token, label string) (*Credentials, error) {
	form := url.Values{
		"grant_type":           {"urn:ietf:params:oauth:grant-type:token-exchange"},
		"subject_token":        {token},
		"subject_token_type":   {"urn:t3:params:oauth:token-type:environment-bootstrap"},
		"requested_token_type": {"urn:ietf:params:oauth:token-type:access_token"},
		"client_label":         {label},
		"client_device_type":   {"desktop"},
		"client_os":            {runtime.GOOS},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, origin+"/oauth/token", strings.NewReader(form.Encode()))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := noRedirect.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	var body struct {
		AccessToken string  `json:"access_token"`
		TokenType   string  `json:"token_type"`
		ExpiresIn   float64 `json:"expires_in"`
		Code        string  `json:"code"`
		Reason      string  `json:"reason"`
		Error       string  `json:"error"`
	}
	json.NewDecoder(resp.Body).Decode(&body)
	if resp.StatusCode != http.StatusOK {
		if body.Code == "connect_approval_pending" {
			return nil, ErrApprovalPending
		}
		detail := strings.Join(nonEmpty(body.Code, body.Reason, body.Error), ": ")
		if detail == "" {
			detail = resp.Status
		}
		return nil, fmt.Errorf("sign-in failed: %s", detail)
	}
	if body.TokenType != "Bearer" {
		return nil, fmt.Errorf("server issued a %s token; this client only supports Bearer", body.TokenType)
	}
	creds := &Credentials{URL: origin, Token: body.AccessToken}
	if body.ExpiresIn > 0 {
		creds.ExpiresAt = time.Now().Add(time.Duration(body.ExpiresIn) * time.Second)
	}
	return creds, nil
}

func nonEmpty(values ...string) []string {
	var out []string
	for _, v := range values {
		if v != "" {
			out = append(out, v)
		}
	}
	return out
}

// CredentialsPath is where the TUI keeps its sign-in.
func CredentialsPath() (string, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "p0tui", "credentials.json"), nil
}

func LoadCredentials() (*Credentials, error) {
	path, err := CredentialsPath()
	if err != nil {
		return nil, err
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var c Credentials
	return &c, json.Unmarshal(b, &c)
}

func SaveCredentials(c *Credentials) error {
	path, err := CredentialsPath()
	if err != nil {
		return err
	}
	return writePrivate(path, c)
}

// writePrivate replaces path with v as JSON that only this user can read, whatever mode
// an existing file or folder had.
func writePrivate(path string, v any) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return err
	}
	// CreateTemp makes the file 0600, and the rename swaps it in whole.
	f, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	b, _ := json.MarshalIndent(v, "", "  ")
	_, err = f.Write(b)
	if err := errors.Join(err, f.Close()); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

// DeleteCredentials forgets every saved sign-in: this one and other machines'.
func DeleteCredentials() error {
	path, err := CredentialsPath()
	if err != nil {
		return err
	}
	for _, p := range []string{path, filepath.Join(filepath.Dir(path), "environments.json")} {
		if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}

// Environment is a saved sign-in to another machine, reached through a peer link.
type Environment struct {
	ID        string    `json:"id"`
	Label     string    `json:"label"`
	URL       string    `json:"url"`
	Token     string    `json:"token"`
	ExpiresAt time.Time `json:"expiresAt,omitzero"`
}

func environmentsPath() (string, error) {
	path, err := CredentialsPath()
	if err != nil {
		return "", err
	}
	return filepath.Join(filepath.Dir(path), "environments.json"), nil
}

func LoadEnvironments() []Environment {
	path, err := environmentsPath()
	if err != nil {
		return nil
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var envs []Environment
	json.Unmarshal(b, &envs)
	now := time.Now()
	return slices.DeleteFunc(envs, func(e Environment) bool { return !e.ExpiresAt.IsZero() && !now.Before(e.ExpiresAt) })
}

// SaveEnvironment adds env, replacing an earlier sign-in to the same environment.
func SaveEnvironment(env Environment) error {
	others := slices.DeleteFunc(LoadEnvironments(), func(e Environment) bool { return e.ID == env.ID })
	return writeEnvironments(append([]Environment{env}, others...))
}

// ForgetEnvironment deletes the saved sign-in to environment id.
func ForgetEnvironment(id string) error {
	return writeEnvironments(slices.DeleteFunc(LoadEnvironments(), func(e Environment) bool { return e.ID == id }))
}

func writeEnvironments(envs []Environment) error {
	path, err := environmentsPath()
	if err != nil {
		return err
	}
	return writePrivate(path, envs)
}

// SignInAt exchanges a pairing credential at the first of urls that is environmentID.
// An address can go stale and land on another machine, which must not get the credential.
func SignInAt(ctx context.Context, urls []string, environmentID, credential, label string) (*Credentials, error) {
	var last error = errors.New("no address to reach it at")
	for _, u := range urls {
		parsed, err := url.Parse(u)
		if err != nil || parsed.Host == "" {
			continue
		}
		base := parsed.Scheme + "://" + parsed.Host + strings.TrimSuffix(parsed.Path, "/")
		if err := CheckEnvironment(ctx, base, environmentID); err != nil {
			last = err
			continue
		}
		creds, err := ExchangePairingToken(ctx, base, credential, label)
		if err == nil {
			return creds, nil
		}
		last = err
	}
	return nil, last
}

// CheckEnvironment fails unless base is still the environment environmentID. Call it
// before sending that environment's credential or session token.
func CheckEnvironment(ctx context.Context, base, environmentID string) error {
	id, err := EnvironmentID(ctx, base)
	if err != nil {
		return err
	}
	if id != environmentID {
		return fmt.Errorf("%s is now a different machine", base)
	}
	return nil
}

// EnvironmentID asks base which environment it is.
func EnvironmentID(ctx context.Context, base string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/.well-known/t3/environment", nil)
	if err != nil {
		return "", err
	}
	resp, err := noRedirect.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	var d struct {
		EnvironmentID string `json:"environmentId"`
	}
	if resp.StatusCode != http.StatusOK || json.NewDecoder(resp.Body).Decode(&d) != nil {
		return "", fmt.Errorf("%s is not a p0code environment", base)
	}
	return d.EnvironmentID, nil
}
