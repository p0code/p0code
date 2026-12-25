package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"runtime"
	"strings"
	"time"
)

type publishedRelease struct {
	Tag        string `json:"tag_name"`
	Draft      bool   `json:"draft"`
	Prerelease bool   `json:"prerelease"`
	Assets     []struct {
		Name string `json:"name"`
	} `json:"assets"`
}

// Discovery supplies only a version. The privileged installer constructs its own
// download URLs and verifies the architecture-specific checksum.
func checkRelease(ctx context.Context, current string) (string, error) {
	nightly := strings.Contains(current, "-nightly.")
	path := "/latest"
	if nightly {
		path = "?per_page=20"
	}
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://api.github.com/repos/p0code/p0code/releases"+path, nil)
	if err != nil {
		return "", err
	}
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		return "", errors.New("Could not reach GitHub. Check server connectivity and try again.")
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return "", errors.New("GitHub release check failed (" + res.Status + "). Try again later.")
	}
	return releaseTarget(io.LimitReader(res.Body, 8<<20), nightly, runtime.GOARCH)
}

func releaseTarget(body io.Reader, nightly bool, arch string) (string, error) {
	var releases []publishedRelease
	decoder := json.NewDecoder(body)
	var err error
	if nightly {
		err = decoder.Decode(&releases)
	} else {
		releases = make([]publishedRelease, 1)
		err = decoder.Decode(&releases[0])
	}
	if err != nil {
		return "", errors.New("Could not read the release list from GitHub.")
	}
	archive := "p0s-linux-" + arch + ".tar.gz"
	best := ""
	for _, r := range releases {
		v, ok := strings.CutPrefix(r.Tag, "v")
		if !ok || r.Draft || !validUpdateVersion(v) || r.Prerelease != nightly {
			continue
		}
		_, suffix, _ := strings.Cut(v, "-")
		if nightly && !strings.HasPrefix(suffix, "nightly.") || !nightly && suffix != "" {
			continue
		}
		binary, checksum := false, false
		for _, a := range r.Assets {
			binary = binary || a.Name == archive
			checksum = checksum || a.Name == archive+".sha256"
		}
		if binary && checksum && (best == "" || compareRelease(v, best) > 0) {
			best = v
		}
	}
	if best == "" {
		return "", errors.New("No compatible p0server release with a checksum was found for this channel.")
	}
	return best, nil
}
