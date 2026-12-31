package daemon

import (
	"context"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

// Each daemon owns one machine. Live tools can differ even for two sessions
// in the same working directory.
type listKey struct {
	instance, configDir, cwd, kinds, server, session string
}

type cachedList struct {
	list    core.Listing
	expires time.Time
	files   []configStamp
}

func capabilityLister(home string, lookup func(string) (core.Instance, bool), adapters map[core.Harness]core.Adapter) func(context.Context, core.ListQuery) (core.Listing, error) {
	var mu sync.Mutex
	cache := map[listKey]cachedList{}
	return func(ctx context.Context, q core.ListQuery) (core.Listing, error) {
		inst, ok := lookup(q.Instance.ID)
		if !ok {
			return core.Listing{}, fmt.Errorf("unknown instance %q", q.Instance.ID)
		}
		if q.PreviewDir != nil {
			// A newly added account starts with the stock client. Do not
			// inherit another instance's arguments or secret environment.
			dir := *q.PreviewDir
			if dir != "" {
				info, err := os.Stat(dir)
				if err != nil || !info.IsDir() || !filepath.IsAbs(dir) {
					return core.Listing{}, fmt.Errorf("找不到配置目录")
				}
			}
			inst = core.Instance{ID: "preview:" + string(inst.Harness), Harness: inst.Harness, ConfigDir: dir}
		}
		lister, ok := adapters[inst.Harness].(core.Lister)
		if !ok {
			return core.Listing{Items: []core.Capability{}, Partial: true}, nil
		}
		env, err := childEnv(inst)
		if err != nil {
			return core.Listing{}, err
		}
		q.Instance, q.Env = inst, env
		// Claude caches its handshake across kinds and learns command exclusions
		// at turn boundaries. Live status must not be hidden by a listing cache.
		if inst.Harness == core.HarnessClaude {
			return lister.List(ctx, q)
		}
		key := listKey{instance: inst.ID, configDir: inst.ConfigDir, cwd: q.Cwd, kinds: fmt.Sprint(q.Kinds), server: q.Server}
		if q.Session != nil {
			key.session = q.Session.NativeID()
		}
		files := configFiles(home, q)
		mu.Lock()
		hit, ok := cache[key]
		mu.Unlock()
		if ok && time.Now().Before(hit.expires) && slices.Equal(hit.files, files) {
			return hit.list, nil
		}
		list, err := lister.List(ctx, q)
		if err != nil {
			return core.Listing{}, err
		}
		if list.Items == nil {
			list.Items = []core.Capability{}
		}
		// Cold lookups and live sessions have separate cache keys. Never
		// freeze a still-starting MCP server for the full cache interval.
		if list.Partial && q.Session != nil {
			return list, nil
		}
		now := time.Now()
		mu.Lock()
		maps.DeleteFunc(cache, func(_ listKey, entry cachedList) bool { return !now.Before(entry.expires) })
		cache[key] = cachedList{list, now.Add(30 * time.Second), files}
		mu.Unlock()
		return list, nil
	}
}

type configStamp struct {
	path string
	mod  time.Time
	size int64
}

// Check the configuration files on lookup. No watcher or child process.
func configFiles(home string, q core.ListQuery) []configStamp {
	user, _ := os.UserHomeDir()
	codex := filepath.Join(user, ".codex")
	for _, entry := range q.Env {
		name, value, _ := strings.Cut(entry, "=")
		if name == "CODEX_HOME" {
			codex = value
		}
	}
	var files []configStamp
	check := func(dir string, names ...string) {
		for _, name := range names {
			p := filepath.Join(dir, name)
			if f, err := os.Stat(p); err == nil {
				files = append(files, configStamp{p, f.ModTime(), f.Size()})
			}
		}
	}
	check(home, "config.json")
	check(codex, "config.toml")
	for dir := filepath.Clean(q.Cwd); ; dir = filepath.Dir(dir) {
		check(dir, ".codex/config.toml")
		if filepath.Dir(dir) == dir {
			break
		}
	}
	return files
}
