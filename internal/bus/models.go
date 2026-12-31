package bus

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

// Capabilities resolves the desktop's instance ID before asking the adapter.
func (b *Bus) Capabilities(ctx context.Context, q core.ListQuery) (core.Listing, error) {
	inst, ok := b.Instance(q.Instance.ID)
	if !ok {
		return core.Listing{}, fmt.Errorf("unknown instance %q", q.Instance.ID)
	}
	q.Instance = inst
	return b.listCapabilities(ctx, q)
}

func (b *Bus) listCapabilities(ctx context.Context, q core.ListQuery) (core.Listing, error) {
	if err := ctx.Err(); err != nil {
		return core.Listing{}, err
	}
	if b.cfg.List == nil {
		return core.Listing{Partial: true}, nil
	}
	return b.cfg.List(ctx, q)
}

type ModelQuery struct {
	Harness string `json:"harness,omitempty" jsonschema:"Limit results to one instance ID. Omit for all instances on this machine."`
	Cwd     string `json:"cwd,omitempty" jsonschema:"Working directory for the new thread. Defaults to yours."`
}

type ModelCatalog struct {
	DefaultHarness string          `json:"default_harness"`
	Harnesses      []HarnessModels `json:"harnesses"`
}

// Only include public selectors. Instance configuration and adapter errors can
// contain private environment values, arguments and paths.
type HarnessModels struct {
	Harness     string         `json:"harness"`
	Agent       core.Harness   `json:"agent"`
	Name        string         `json:"name,omitempty"`
	Defaults    *ModelDefaults `json:"defaults,omitempty"`
	Models      []ModelOption  `json:"models"`
	Partial     bool           `json:"partial,omitempty"`
	Unavailable bool           `json:"unavailable,omitempty"`
}

// ModelDefaults applies when both model and effort are omitted. Naming a model
// explicitly may select a different effort, e.g. with a floating CLI alias.
type ModelDefaults struct {
	Model  string `json:"model"`
	Effort string `json:"effort,omitempty"`
}

type ModelOption struct {
	Model         string   `json:"model"`
	Alias         string   `json:"alias,omitempty"`
	Efforts       []string `json:"efforts,omitempty"`
	DefaultEffort string   `json:"default_effort,omitempty"`
}

func unknownInstance(id string, instances map[string]core.Instance) error {
	return fmt.Errorf("No agent instance has the id %q. Available instances: %s.", id, strings.Join(slices.Sorted(maps.Keys(instances)), ", "))
}

// Models describes a fresh child in its target directory. A live session may
// have a different model, account or effort from the new-thread defaults.
func (b *Bus) Models(ctx context.Context, from ID, q ModelQuery) (ModelCatalog, error) {
	b.mu.Lock()
	caller, ok := b.state.Threads[from]
	instances := b.cfg.Instances // immutable snapshot
	b.mu.Unlock()
	if !ok || caller.NativeAgent || caller.State == ledger.Stopped {
		return ModelCatalog{}, errors.New("inactive parent")
	}
	ids := slices.Sorted(maps.Keys(instances))
	if q.Harness != "" {
		if _, ok := instances[q.Harness]; !ok {
			return ModelCatalog{}, unknownInstance(q.Harness, instances)
		}
		ids = []string{q.Harness}
	}
	out := ModelCatalog{DefaultHarness: caller.Instance, Harnesses: make([]HarnessModels, len(ids))}
	cwd := cmp.Or(q.Cwd, caller.Cwd)
	// Cold lookups can launch clients. Bound both startup concurrency and
	// total wait, without holding up unrelated bus operations.
	probe, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	slots := make(chan struct{}, 4)
	var wg sync.WaitGroup
	for i, id := range ids {
		slots <- struct{}{}
		wg.Go(func() {
			defer func() { <-slots }()
			inst := instances[id]
			inst.ID = id
			out.Harnesses[i] = b.instanceModels(probe, inst, cwd)
		})
	}
	wg.Wait()
	return out, ctx.Err()
}

func (b *Bus) instanceModels(ctx context.Context, inst core.Instance, cwd string) HarnessModels {
	h := HarnessModels{Harness: inst.ID, Agent: inst.Harness, Models: []ModelOption{}}
	if inst.Name != inst.ID && inst.Name != inst.Harness.DisplayName() {
		h.Name = inst.Name
	}
	list, err := b.listCapabilities(ctx, core.ListQuery{Instance: inst, Cwd: cwd, Kinds: []core.CapabilityKind{core.CapModel}})
	if err != nil {
		h.Unavailable = true
		return h
	}
	h.Partial = list.Partial
	defaults := inst.NewSettings(core.Settings{})
	if inst.Harness == core.HarnessClaude && defaults.Model == "default" {
		defaults.Model = ""
	}
	for _, m := range list.Items {
		id := cmp.Or(m.Resolved, m.Name)
		if m.Kind != core.CapModel || id == "" || inst.ModelDisabled(id) || inst.ModelDisabled(m.Name) {
			continue
		}
		effort := func(settings core.Settings) string {
			level := cmp.Or(settings.Effort, m.DefaultEffort)
			if level != "" && len(m.Efforts) > 0 && !slices.Contains(m.Efforts, level) {
				h.Partial = true
				return ""
			}
			return level
		}
		choice := inst.NewSettings(core.Settings{Model: id})
		opt := ModelOption{Model: id, Efforts: m.Efforts, DefaultEffort: effort(choice)}
		if m.Name != id {
			opt.Alias = m.Name
		}
		selected := m.Default
		if defaults.Model != "" {
			selected = defaults.Model == id || defaults.Model == m.Name
		}
		if selected {
			h.Defaults = &ModelDefaults{Model: id, Effort: effort(defaults)}
		}
		h.Models = append(h.Models, opt)
	}
	if defaults.Model != "" && h.Defaults == nil {
		h.Partial = true
	}
	return h
}
