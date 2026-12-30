package daemon

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"testing/synctest"
	"time"

	"github.com/WAcry/lumi/internal/adapter/fake"
	"github.com/WAcry/lumi/internal/core"
)

type countedLister struct {
	fake.Adapter
	queries []core.ListQuery
}

func (l *countedLister) List(ctx context.Context, q core.ListQuery) (core.Listing, error) {
	l.queries = append(l.queries, q)
	return l.Adapter.List(ctx, q)
}

type noLister struct{ core.Adapter }

func TestCapabilitiesCache(t *testing.T) {
	home := t.TempDir()
	cwd := t.TempDir()
	synctest.Test(t, func(t *testing.T) {
		l := new(countedLister)
		inst := core.Instance{ID: "test", Harness: fake.Harness, Env: map[string]string{"LUMI_LIST_TEST": "custom"}}
		instances := map[string]core.Instance{"test": inst}
		registry := map[core.Harness]core.Adapter{fake.Harness: l}
		list := capabilityLister(home, func(id string) (core.Instance, bool) { i, ok := instances[id]; return i, ok }, registry)
		q := core.ListQuery{Instance: core.Instance{ID: "test"}, Cwd: cwd, Kinds: []core.CapabilityKind{core.CapTool}, Server: "demo"}
		expect := func(n int, partial bool, items int) {
			t.Helper()
			got, err := list(t.Context(), q)
			if err != nil || got.Partial != partial || len(got.Items) != items || got.Items == nil || len(l.queries) != n {
				t.Fatal(err, got, len(l.queries))
			}
		}
		expect(1, true, 0)
		if !slices.Contains(l.queries[0].Env, "LUMI_LIST_TEST=custom") || l.queries[0].Instance.Harness != fake.Harness {
			t.Fatal("missing instance environment")
		}
		time.Sleep(29 * time.Second)
		expect(1, true, 0)
		time.Sleep(time.Second)
		expect(2, true, 0)
		if err := os.Mkdir(filepath.Join(cwd, ".codex"), 0700); err != nil {
			t.Fatal(err)
		}
		for i, path := range []string{filepath.Join(home, "config.json"), filepath.Join(cwd, ".codex", "config.toml")} {
			if err := os.WriteFile(path, []byte("{}"), 0600); err != nil {
				t.Fatal(err)
			}
			expect(i+3, true, 0)
		}
		live, err := l.Open(t.Context(), core.SessionSpec{Thread: "test"})
		if err != nil {
			t.Fatal(err)
		}
		defer live.Close(t.Context())
		q.Session = live
		expect(5, false, 1)
		expect(5, false, 1)
		q.Server = "other"
		expect(6, false, 0)
		q.Kinds = []core.CapabilityKind{core.CapModel}
		expect(7, false, 2)
		q.Cwd = home
		expect(8, false, 2)
		registry[fake.Harness] = noLister{l}
		expect(8, true, 0)
	})
}

func TestArchiveConfig(t *testing.T) {
	home := t.TempDir()
	defaults, err := loadConfig(home)
	if err != nil || defaults.ArchiveAfterDays != 7 {
		t.Fatal(defaults, err)
	}
	if err = os.WriteFile(filepath.Join(home, "config.json"), []byte(`{"archiveAfterDays":0}`), 0600); err != nil {
		t.Fatal(err)
	}
	off, err := loadConfig(home)
	if err != nil || off.ArchiveAfterDays != 0 {
		t.Fatal(off, err)
	}
}
