package proto

import (
	"cmp"
	"context"
	"errors"
	"io/fs"
	"maps"
	"os/exec"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"
)

type fileCache struct {
	mu   sync.Mutex
	dirs map[string]fileList
}

type fileList struct {
	entries []fileEntry
	expires time.Time
}

type fileEntry struct {
	Path string `json:"path"`
	Type string `json:"type"`
}

func (c *fileCache) files(ctx context.Context, cwd string) ([]fileEntry, error) {
	c.mu.Lock()
	cached := c.dirs[cwd]
	c.mu.Unlock()
	if time.Now().Before(cached.expires) {
		return cached.entries, nil
	}
	entries, err := listFiles(ctx, cwd)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	now := time.Now()
	if c.dirs == nil {
		c.dirs = map[string]fileList{}
	}
	maps.DeleteFunc(c.dirs, func(_ string, f fileList) bool { return !now.Before(f.expires) })
	c.dirs[cwd] = fileList{entries, now.Add(5 * time.Second)}
	return entries, nil
}

func listFiles(ctx context.Context, cwd string) ([]fileEntry, error) {
	cmd := exec.CommandContext(ctx, "git", "ls-files", "-co", "--exclude-standard", "-z")
	cmd.Dir = cwd
	data, err := cmd.Output()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	var files []fileEntry
	if err == nil {
		dirs := map[string]bool{}
		last := ""
		for name := range strings.SplitSeq(string(data), "\x00") {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			// During a merge, ls-files lists an unmerged path once per stage.
			if name == "" || name == last {
				continue
			}
			last = name
			for dir := path.Dir(name); dir != "." && !dirs[dir]; dir = path.Dir(dir) {
				dirs[dir] = true
				files = append(files, fileEntry{dir, "directory"})
			}
			files = append(files, fileEntry{name, "file"})
		}
		return files, nil
	}
	// Outside Git, cap both directory depth and entries visited. WalkDir
	// never follows directory symlinks.
	err = filepath.WalkDir(cwd, func(name string, d fs.DirEntry, err error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if name == cwd {
			if err != nil {
				return err
			}
			if !d.IsDir() {
				return errors.New("cwd must be a directory")
			}
			return nil
		}
		if err != nil {
			return nil
		}
		if len(files) >= 20000 {
			return fs.SkipAll
		}
		rel, err := filepath.Rel(cwd, name)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if d.IsDir() {
			if d.Name() == ".git" {
				return fs.SkipDir
			}
			files = append(files, fileEntry{rel, "directory"})
			if strings.Count(rel, "/") >= 7 {
				return fs.SkipDir
			}
		} else {
			files = append(files, fileEntry{rel, "file"})
		}
		return nil
	})
	return files, err
}

func (c *fileCache) search(ctx context.Context, cwd, query string, limit int) ([]fileEntry, error) {
	if cwd == "" || limit < 0 {
		return nil, errors.New("cwd and a nonnegative limit required")
	}
	if limit == 0 {
		limit = 50
	}
	files, err := c.files(ctx, filepath.Clean(cwd))
	if err != nil {
		return nil, err
	}
	q := []rune(strings.ToLower(filepath.ToSlash(query)))
	type hit struct {
		fileEntry
		gaps int
	}
	var matches []hit
	for _, file := range files {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		n, gaps := 0, 0
		for _, r := range file.Path {
			if n == len(q) {
				break
			}
			if unicode.ToLower(r) == q[n] {
				n++
			} else if n > 0 {
				gaps++
			}
		}
		if n == len(q) {
			matches = append(matches, hit{file, gaps})
		}
	}
	slices.SortFunc(matches, func(a, b hit) int {
		return cmp.Or(cmp.Compare(a.gaps, b.gaps), cmp.Compare(len(a.Path), len(b.Path)), strings.Compare(a.Path, b.Path))
	})
	result := make([]fileEntry, min(limit, len(matches)))
	for i := range result {
		result[i] = matches[i].fileEntry
	}
	return result, ctx.Err()
}
