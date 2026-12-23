package main

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"
)

// Admins are listed one by one: no whole email domains, because an admin
// controls every container on the server.
func (a *adminList) normalize() error {
	a.Emails, a.Usernames = slices.Clone(a.Emails), slices.Clone(a.Usernames)
	for i, email := range a.Emails {
		a.Emails[i] = strings.ToLower(strings.TrimSpace(email))
		if !emailPattern.MatchString(a.Emails[i]) {
			return errors.New("invalid email address in admin list")
		}
	}
	for i, username := range a.Usernames {
		a.Usernames[i] = strings.ToLower(strings.TrimSpace(username))
		if !labelPattern.MatchString(a.Usernames[i]) {
			return errors.New("invalid GitHub username in admin list")
		}
	}
	return nil
}

// The provider reduced to who may administer the server. The app allow list
// never grants portal access.
func (st state) adminProvider() signInProvider {
	p := st.Provider
	p.Emails, p.Domains, p.Usernames = st.Admins.Emails, nil, nil
	if p.Type == "github" {
		p.Usernames = st.Admins.Usernames
	}
	return p
}

func (st state) adminSignInReady() bool {
	p := st.adminProvider()
	return st.signInReady() && (len(p.Emails) > 0 || len(p.Usernames) > 0)
}

// Ends OAuth portal sessions that the new settings would no longer create, and
// the tokens a removed administrator made. A new provider alone keeps tokens.
func (st *state) revokeAdmins(next signInProvider, admins adminList) {
	same := next.Type == st.Provider.Type && next.Issuer == st.Provider.Issuer && next.ClientID == st.Provider.ClientID
	st.Tokens = slices.DeleteFunc(st.Tokens, func(c credential) bool {
		if c.Email == "" && c.Username == "" {
			return false
		}
		allowed := c.Email != "" && listed(admins.Emails, c.Email) ||
			c.Username != "" && listed(admins.Usernames, c.Username)
		return !allowed || c.Session && !same
	})
}

func (s *signIn) adminStart(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Referrer-Policy", "no-referrer")
	st, err := s.store.read()
	admin := st.Config.url(st.Config.Admin)
	if err != nil || !st.adminSignInReady() || "https://"+r.Host != admin {
		http.Error(w, "Panel sign-in is not configured at this address. Open the configured panel hostname, or ask the server owner to run sudo -u p0server p0s pair.", http.StatusServiceUnavailable)
		return
	}
	ctx, cancel := context.WithTimeout(oidc.ClientContext(r.Context(), s.client), 20*time.Second)
	defer cancel()
	config, _, err := oauthConfig(ctx, st.Provider, admin)
	if err != nil {
		http.Error(w, "The sign-in provider could not be reached. Try again, or ask the server owner for a fresh p0s pair code.", http.StatusBadGateway)
		return
	}
	browser := secret()
	record := loginRecord{admin: true, epoch: st.AuthEpoch, callbackBrowser: digest(browser), verifier: oauth2.GenerateVerifier(), nonce: secret()}
	key := s.admins.put(record, 5*time.Minute)
	if key == "" {
		http.Error(w, "Too many sign-in attempts are in progress. Wait a few minutes and try again, or use a p0s pair code.", http.StatusServiceUnavailable)
		return
	}
	browserCookie(w, oauthCookie, browser, 300)
	options := []oauth2.AuthCodeOption{oauth2.S256ChallengeOption(record.verifier)}
	if st.Provider.Type == "oidc" {
		options = append(options, oidc.Nonce(record.nonce))
	}
	http.Redirect(w, r, config.AuthCodeURL(key, options...), http.StatusFound)
}

// Completes the callback when it belongs to a portal sign-in. App sign-ins
// share the redirect URI, so it reports false for those.
func (s *signIn) adminFinish(ctx context.Context, w http.ResponseWriter, r *http.Request, st state, browser string) bool {
	record, ok := s.admins.get(r.URL.Query().Get("state"), func(record loginRecord) bool {
		return record.admin && record.epoch == st.AuthEpoch && matches(record.callbackBrowser, digest(browser))
	}, true)
	if !ok {
		return false
	}
	browserCookie(w, oauthCookie, "", -1)
	failed := func() { http.Redirect(w, r, "/?signin=denied", http.StatusSeeOther) }
	code := r.URL.Query().Get("code")
	if code == "" || !st.adminSignInReady() {
		failed()
		return true
	}
	who, err := authenticate(ctx, st.adminProvider(), st.Config.url(st.Config.Admin), code, record)
	if err != nil {
		failed()
		return true
	}
	var token string
	var c credential
	err = s.store.access(func(current *state) error {
		// The settings may have changed while the provider was answering.
		if current.AuthEpoch != record.epoch {
			return errors.New("sign-in settings changed")
		}
		c, token = issue(current, "oauth", true)
		last := &current.Tokens[len(current.Tokens)-1]
		last.Email, last.Username = who.Email, who.Username
		return s.store.save(current)
	})
	if err != nil {
		failed()
		return true
	}
	portalCookie(w, token, c.Expires)
	http.Redirect(w, r, "/", http.StatusSeeOther)
	return true
}
