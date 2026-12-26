package auth

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/zalando/go-keyring"
)

// The legacy server keeps credentials as <secretsDir>/<name>.bin. Only with
// P0CODE_SECRET_BACKEND=keychain does it keep them in the OS keychain and leave this
// marker in the secrets folder (see packages/shared/src/credentialKeychain.ts).
const (
	keychainService    = "p0code"
	keychainMarkerFile = "keychain-backend"
)

var errSecretMissing = errors.New("secret not found")

// readSecret loads a credential the legacy server created. It never creates one.
func readSecret(secretsDir, name string) ([]byte, error) {
	data, err := os.ReadFile(filepath.Join(secretsDir, name+".bin"))
	if err == nil && len(data) > 0 {
		return data, nil
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if !keychainBacked(secretsDir) {
		return nil, errSecretMissing
	}
	return keychainReads.await(filepath.Join(secretsDir, name), func() ([]byte, error) {
		return readKeychainSecret(secretsDir, name)
	})
}

// keychainBacked mirrors the legacy server: reading the keychain nobody asked for
// would raise a macOS prompt, whatever marker an older version left behind.
func keychainBacked(secretsDir string) bool {
	backend := os.Getenv("P0CODE_SECRET_BACKEND")
	if backend == "" {
		backend = os.Getenv("HHHCODE_SECRET_BACKEND")
	}
	if !strings.EqualFold(strings.TrimSpace(backend), "keychain") {
		return false
	}
	_, err := os.Stat(filepath.Join(secretsDir, keychainMarkerFile))
	return err == nil
}

// credentialNamespace mirrors credentialNamespace(): sha256 of the resolved secrets
// folder, first 16 hex chars. A folder under ~/.p0code hashes as its pre-rename ~/.hhh
// path so moved homes keep their keychain entries (see previousAppHomePath()).
func credentialNamespace(secretsDir string) string {
	abs := resolvePath(secretsDir)
	if home, err := os.UserHomeDir(); err == nil {
		home = resolvePath(home)
		next := filepath.Join(home, ".p0code")
		if abs == next || strings.HasPrefix(abs, next+string(filepath.Separator)) {
			abs = filepath.Join(home, ".hhh", strings.TrimPrefix(abs, next))
		}
	}
	sum := sha256.Sum256([]byte(abs))
	return hex.EncodeToString(sum[:])[:16]
}

func resolvePath(path string) string {
	abs, err := filepath.Abs(path)
	if err != nil {
		return path
	}
	if real, err := filepath.EvalSymlinks(abs); err == nil {
		return real
	}
	return abs
}

var chunkedHead = regexp.MustCompile(`^c:([0-9a-f]+):(\d+)$`)

func readKeychainSecret(secretsDir, name string) ([]byte, error) {
	ns := credentialNamespace(secretsDir)
	head, err := keyring.Get(keychainService, ns+":"+name)
	if errors.Is(err, keyring.ErrNotFound) {
		return nil, errSecretMissing
	}
	if err != nil {
		return nil, fmt.Errorf("read %s from keychain: %w", name, err)
	}
	if b64, ok := strings.CutPrefix(head, "b:"); ok {
		return base64.StdEncoding.DecodeString(b64)
	}
	m := chunkedHead.FindStringSubmatch(head)
	if m == nil {
		return nil, fmt.Errorf("unrecognized keychain entry for %s", name)
	}
	count, _ := strconv.Atoi(m[2])
	var b64 strings.Builder
	for i := range count {
		chunk, err := keyring.Get(keychainService, fmt.Sprintf("%s#%s.%d:%s", ns, m[1], i, name))
		if err != nil {
			return nil, fmt.Errorf("keychain entry %s is incomplete: %w", name, err)
		}
		b64.WriteString(chunk)
	}
	return base64.StdEncoding.DecodeString(b64.String())
}

var errKeychainWaiting = errors.New("the OS keychain is waiting to be unlocked or allowed on this server's computer")

// A keychain lookup can sit behind a prompt that nobody is there to answer.
var keychainReads = &boundedReads{wait: 3 * time.Second, retry: time.Minute}

// boundedReads runs one lookup per key at a time and never holds a caller longer than
// wait after the lookup started. A late answer serves later callers; a failed lookup is
// not repeated, and so does not prompt again, until retry has passed.
type boundedReads struct {
	wait, retry time.Duration
	mu          sync.Mutex
	reads       map[string]*boundedRead
}

type boundedRead struct {
	started time.Time
	done    chan struct{}
	// Written before done closes, read only after.
	finished time.Time
	value    []byte
	err      error
}

func (b *boundedReads) await(key string, read func() ([]byte, error)) ([]byte, error) {
	b.mu.Lock()
	r := b.reads[key]
	if r != nil {
		select {
		case <-r.done:
			if r.err != nil && time.Since(r.finished) >= b.retry {
				r = nil
			}
		default:
		}
	}
	if r == nil {
		r = &boundedRead{started: time.Now(), done: make(chan struct{})}
		if b.reads == nil {
			b.reads = map[string]*boundedRead{}
		}
		b.reads[key] = r
		go func() {
			r.value, r.err = read()
			r.finished = time.Now()
			close(r.done)
		}()
	}
	b.mu.Unlock()

	timer := time.NewTimer(b.wait - time.Since(r.started))
	defer timer.Stop()
	select {
	case <-r.done:
	case <-timer.C:
		// Both may be ready; a finished lookup wins.
		select {
		case <-r.done:
		default:
			return nil, errKeychainWaiting
		}
	}
	return r.value, r.err
}

const (
	replayMarkerPrefix = "dpop-proof-"
	// replayMarkerMaxAge is REPLAY_MARKER_MAX_AGE in apps/server/src/auth/replayMarkers.ts. The
	// proof's own time check rejects a replay long before that.
	replayMarkerMaxAge = 24 * time.Hour
)

// PruneReplayMarkers removes markers of proofs that are too old to be replayed.
func (a *Authenticator) PruneReplayMarkers() error {
	entries, err := os.ReadDir(a.secretsDir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	cutoff := a.Now().Add(-replayMarkerMaxAge)
	for _, entry := range entries {
		if !strings.HasPrefix(entry.Name(), replayMarkerPrefix) || !strings.HasSuffix(entry.Name(), ".bin") {
			continue
		}
		info, statErr := entry.Info()
		if statErr == nil && info.ModTime().Before(cutoff) {
			statErr = os.Remove(filepath.Join(a.secretsDir, entry.Name()))
		}
		// The legacy server prunes the same folder.
		if statErr != nil && !errors.Is(statErr, os.ErrNotExist) {
			err = errors.Join(err, statErr)
		}
	}
	return err
}

// createMarker writes a single-use marker file, failing with os.ErrExist when it is
// already there. DPoP replay markers are shared with the legacy server this way.
func createMarker(secretsDir, name string, content []byte) error {
	if err := os.MkdirAll(secretsDir, 0o700); err != nil {
		return err
	}
	f, err := os.OpenFile(filepath.Join(secretsDir, name+".bin"), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, err = f.Write(content)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	return err
}
