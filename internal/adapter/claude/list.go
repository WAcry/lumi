package claude

import (
	"cmp"
	"context"
	"encoding/json"
	"maps"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

type slashCommand struct {
	Name, Description, Source string
	Builtin                   bool
}

type inventory struct {
	Defaults core.Settings `json:"-"`
	Mode     string        `json:"current_permission_mode"`
	Commands []slashCommand
	Models   []struct {
		Value, DisplayName, Description, ResolvedModel string
		SupportedEffortLevels                          []string
	}
	Account struct{ SubscriptionType string }
}

type probe struct {
	ready   chan struct{}
	expires time.Time
	data    inventory
	err     error
}

type adapter struct {
	mu    sync.Mutex
	cache map[string]*probe
}

func New() core.Adapter {
	return &adapter{cache: map[string]*probe{}}
}
func (*adapter) Harness() core.Harness { return core.HarnessClaude }

func (cmd slashCommand) skill() bool {
	return !cmd.Builtin && cmd.Source != "mcp" && !strings.HasPrefix(cmd.Name, "__")
}

// Share the same cold handshake across concurrent queries for different kinds.
func (a *adapter) probe(ctx context.Context, q core.ListQuery) (inventory, error) {
	data, _ := json.Marshal([]any{q.Instance, q.Cwd})
	key := string(data)
	a.mu.Lock()
	now := time.Now()
	maps.DeleteFunc(a.cache, func(_ string, p *probe) bool { return !p.expires.IsZero() && !p.expires.After(now) })
	if p := a.cache[key]; p != nil {
		a.mu.Unlock()
		select {
		case <-p.ready:
			return p.data, p.err
		case <-ctx.Done():
			return inventory{}, ctx.Err()
		}
	}
	p := &probe{ready: make(chan struct{})}
	a.cache[key] = p
	a.mu.Unlock()
	s, err := a.start(ctx, core.SessionSpec{Instance: q.Instance, Cwd: q.Cwd, Env: q.Env})
	if err == nil {
		err = s.settings(ctx)
		p.data = s.init
		p.data.Defaults = s.defaults
		s.shutdown()
	}
	a.mu.Lock()
	if err != nil {
		delete(a.cache, key)
	}
	p.expires = time.Now().Add(30 * time.Second)
	p.err = err
	close(p.ready)
	a.mu.Unlock()
	return p.data, p.err
}

func (a *adapter) List(ctx context.Context, q core.ListQuery) (core.Listing, error) {
	out := core.Listing{Items: []core.Capability{}}
	want := func(k core.CapabilityKind) bool { return len(q.Kinds) == 0 || slices.Contains(q.Kinds, k) }
	var inv inventory
	var defaults core.Settings
	s, _ := q.Session.(*session)
	if s != nil {
		inv, defaults = s.init, s.defaults
		q.Env = s.spec.Env
	} else {
		var err error
		inv, err = a.probe(ctx, q)
		defaults = inv.Defaults
		if err != nil {
			return out, err
		}
	}
	if want(core.CapModel) {
		out.Items = append(out.Items, inv.models(defaults)...)
	}
	if want(core.CapPermission) {
		for _, p := range []core.Permission{core.PermissionAsk, core.PermissionEdits, core.PermissionAuto, core.PermissionFull} {
			if p == core.PermissionFull && !allowsBypass(q.Env) {
				continue
			}
			out.Items = append(out.Items, core.Capability{Kind: core.CapPermission, Name: string(p), Default: p == permission(inv.Mode)})
		}
	}
	if want(core.CapSkill) {
		for _, cmd := range inv.Commands {
			if cmd.skill() {
				out.Items = append(out.Items, core.Capability{Kind: core.CapSkill, Name: cmd.Name, Description: cmd.Description, Scope: cmd.Source})
			}
		}
	}
	if !want(core.CapServer) && !want(core.CapTool) {
		return out, nil
	}
	if s == nil {
		out.Partial = true
		return out, nil
	}
	var r struct {
		MCPServers []struct {
			Name, Scope, Status string
			Tools               []struct{ Name, Description string }
		}
	}
	err := s.do(ctx, func() error { return s.control(ctx, object{"subtype": "mcp_status"}, &r) })
	if err != nil {
		return out, err
	}
	for _, server := range r.MCPServers {
		if want(core.CapServer) {
			out.Items = append(out.Items, core.Capability{Kind: core.CapServer, Name: server.Name, Scope: server.Scope})
		}
		if !want(core.CapTool) || q.Server != "" && q.Server != server.Name {
			continue
		}
		if server.Status == "pending" {
			out.Partial = true
		}
		for _, tool := range server.Tools {
			out.Items = append(out.Items, core.Capability{Kind: core.CapTool, Server: server.Name, Name: tool.Name, Description: tool.Description})
		}
	}
	return out, nil
}

// Keep the CLI invocation name and the resolved version together. "default"
// often points at the same API model as an alias like "opus".
func (inv inventory) models(defaults core.Settings) []core.Capability {
	var result []core.Capability
	seen := make(map[string]int)
	selected := defaults.Model
	for _, m := range inv.Models {
		if m.Value == "default" && (selected == "" || selected == "default") {
			selected = m.ResolvedModel
		}
	}
	for _, m := range inv.Models {
		id := cmp.Or(m.ResolvedModel, m.Value)
		if id == "" || id == "default" {
			continue
		}
		name := m.Value
		if name == "default" || name == "" {
			name = id
		}
		effort := defaults.Effort
		if len(m.SupportedEffortLevels) > 0 && !slices.Contains(m.SupportedEffortLevels, effort) {
			effort = ""
		}
		entry := core.Capability{Kind: core.CapModel, Name: name, Resolved: id, DisplayName: m.DisplayName, Description: m.Description,
			Efforts: m.SupportedEffortLevels, DefaultEffort: effort, Default: name == selected || id == selected}
		if i, ok := seen[id]; ok {
			if m.Value != "default" {
				entry.Default = entry.Default || result[i].Default
				result[i] = entry
			}
			continue
		}
		seen[id] = len(result)
		result = append(result, entry)
	}
	if selected != "" && selected != "default" && !slices.ContainsFunc(result, func(it core.Capability) bool { return it.Default }) {
		result = append(result, core.Capability{Kind: core.CapModel, Name: selected, Default: true, DefaultEffort: defaults.Effort})
	}
	return result
}
