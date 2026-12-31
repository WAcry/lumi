package bus

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

func TestModelsForNewThread(t *testing.T) {
	run(t, func(r *rig) {
		r.cfg.Instances = map[string]core.Instance{
			"work": {ID: "work", Harness: core.HarnessCodex, Name: "Work", ConfigDir: "private-account",
				Defaults: core.Settings{Model: "large", Effort: "high"}, DisabledModels: []string{"hidden"}},
			"claude2": {ID: "claude2", Harness: core.HarnessClaude, Defaults: core.Settings{Model: "opus", Effort: "max"},
				DisabledModels: []string{"HAIKU", "claude-disabled"}},
			"offline": {ID: "offline", Harness: core.HarnessClaude, Env: map[string]string{"key": "private-secret"}},
		}
		r.cfg.Default = "claude2"
		id, err := r.Create(User, Spawn{Task: "caller", Harness: "work", Model: "small", Effort: "low", Cwd: "parent-dir"}, "")
		check(r.T, err)
		r.ready(id)
		cwd := "parent-dir"
		r.cfg.List = func(ctx context.Context, q core.ListQuery) (core.Listing, error) {
			if _, ok := r.Instance(q.Instance.ID); !ok || q.Cwd != cwd || q.Session != nil || !slices.Equal(q.Kinds, []core.CapabilityKind{core.CapModel}) {
				r.Errorf("wrong query for %s: cwd=%q live=%t kinds=%v", q.Instance.ID, q.Cwd, q.Session != nil, q.Kinds)
			}
			switch q.Instance.ID {
			case "offline":
				return core.Listing{}, errors.New("private-error")
			case "work":
				return core.Listing{Items: []core.Capability{
					{Kind: core.CapModel, Name: "small", Default: true, Efforts: []string{"low", "medium"}, DefaultEffort: "medium"},
					{Kind: core.CapModel, Name: "large", Efforts: []string{"medium", "high"}, DefaultEffort: "medium"},
					{Kind: core.CapModel, Name: "hidden"},
					{Kind: core.CapTool, Name: "private-tool"},
				}}, nil
			default:
				return core.Listing{Partial: true, Items: []core.Capability{
					{Kind: core.CapModel, Name: "opus", Resolved: "claude-opus-v", DefaultEffort: "high", Efforts: []string{"high", "max"}, Description: "private-text"},
					{Kind: core.CapModel, Name: "haiku", Resolved: "claude-haiku-v"},
					{Kind: core.CapModel, Name: "unused", Resolved: "claude-disabled"},
					{Kind: core.CapModel, Name: "plain", Default: true},
				}}, nil
			}
		}
		got, err := r.Models(r.Context(), id, ModelQuery{})
		check(r.T, err)
		want := ModelCatalog{DefaultHarness: "work", Harnesses: []HarnessModels{
			{Harness: "claude2", Agent: core.HarnessClaude, Defaults: &ModelDefaults{Model: "claude-opus-v", Effort: "max"}, Partial: true, Models: []ModelOption{
				{Model: "claude-opus-v", Alias: "opus", Efforts: []string{"high", "max"}, DefaultEffort: "high"},
				{Model: "plain"},
			}},
			{Harness: "offline", Agent: core.HarnessClaude, Unavailable: true, Models: []ModelOption{}},
			{Harness: "work", Agent: core.HarnessCodex, Name: "Work", Defaults: &ModelDefaults{Model: "large", Effort: "high"}, Models: []ModelOption{
				{Model: "small", Efforts: []string{"low", "medium"}, DefaultEffort: "medium"},
				{Model: "large", Efforts: []string{"medium", "high"}, DefaultEffort: "high"},
			}},
		}}
		if !reflect.DeepEqual(got, want) {
			r.Fatalf("catalog: %+v, want %+v", got, want)
		}
		data, err := json.Marshal(got)
		check(r.T, err)
		if strings.Contains(string(data), "private-") {
			r.Fatal("catalog exposed private fields")
		}
		// Reusing the caller after changing the instance must reflect the
		// new defaults, including a return to the native directory default.
		check(r.T, r.Reconfigure(func(cfg *Config, _ map[string]int) error {
			cfg.Instances = map[string]core.Instance{"work": {ID: "work", Harness: core.HarnessCodex, DisabledModels: []string{"hidden"}}}
			cfg.Default = "work"
			return nil
		}))
		cwd = "new-dir"
		got, err = r.Models(r.Context(), id, ModelQuery{Harness: "work", Cwd: cwd})
		check(r.T, err)
		if len(got.Harnesses) != 1 || got.Harnesses[0].Defaults == nil ||
			*got.Harnesses[0].Defaults != (ModelDefaults{Model: "small", Effort: "medium"}) ||
			len(got.Harnesses[0].Models) != 2 || got.Harnesses[0].Models[1].DefaultEffort != "medium" {
			r.Fatalf("after reconfigure: %+v", got)
		}
		if _, err = r.Models(r.Context(), id, ModelQuery{Harness: "claude2"}); err == nil || !strings.Contains(err.Error(), "work") {
			r.Fatal("unknown instance", err)
		}
		if _, err = r.Models(r.Context(), "missing", ModelQuery{}); err == nil {
			r.Fatal("unknown caller")
		}
	})
}

func TestModelEffortMatchesSpawnSelectors(t *testing.T) {
	run(t, func(r *rig) {
		r.adapter.Echo = true
		r.cfg.List = r.adapter.List
		inst := r.cfg.Instances["fake"]
		inst.Defaults = core.Settings{Effort: "high"}
		r.cfg.Instances["fake"] = inst
		id := r.create(User)
		synctest.Wait()
		catalog, err := r.Models(r.Context(), id, ModelQuery{})
		check(r.T, err)
		h := catalog.Harnesses[0]
		if h.Defaults == nil || h.Defaults.Model != "echo" || h.Defaults.Effort != "high" || h.Models[0].DefaultEffort != "low" {
			r.Fatal(h)
		}
		for _, tc := range []struct{ model, effort string }{{"", h.Defaults.Effort}, {h.Models[0].Model, h.Models[0].DefaultEffort}} {
			child, err := r.Create(id, Spawn{Task: "compare", Model: tc.model}, "")
			check(r.T, err)
			time.Sleep(debounce)
			synctest.Wait()
			childThread, _, err := r.Lookup(child)
			check(r.T, err)
			if childThread.Effective.Effort != tc.effort {
				r.Fatalf("model %q got %q, advertised %q", tc.model, childThread.Effective.Effort, tc.effort)
			}
		}
	})
}

func TestModelsSlowInstance(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		b := &Bus{state: ledger.State{Threads: map[ID]Thread{"caller": {Instance: "fast"}}}}
		b.cfg.Instances = map[string]core.Instance{"fast": {}, "slow": {}}
		b.cfg.List = func(ctx context.Context, q core.ListQuery) (core.Listing, error) {
			if q.Instance.ID == "slow" {
				<-ctx.Done()
				return core.Listing{}, ctx.Err()
			}
			return core.Listing{Items: []core.Capability{{Kind: core.CapModel, Name: "available", Default: true}}}, nil
		}
		start := time.Now()
		got, err := b.Models(t.Context(), "caller", ModelQuery{Harness: "fast"})
		check(t, err)
		if len(got.Harnesses) != 1 || !time.Now().Equal(start) {
			t.Fatal("filtered lookup waited on another instance", got)
		}
		got, err = b.Models(t.Context(), "caller", ModelQuery{})
		check(t, err)
		if len(got.Harnesses) != 2 || got.Harnesses[0].Defaults == nil || got.Harnesses[0].Defaults.Model != "available" || !got.Harnesses[1].Unavailable {
			t.Fatal("timeout lost available options", got)
		}
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		if _, err = b.Models(ctx, "caller", ModelQuery{}); !errors.Is(err, context.Canceled) {
			t.Fatal("cancellation", err)
		}
	})
}
