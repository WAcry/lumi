package codex

import (
	"cmp"
	"context"
	"encoding/json"
	"maps"
	"slices"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

var _ core.Lister = (*adapter)(nil)

type configuration struct {
	Model    string
	Summary  string                             `json:"model_reasoning_summary"`
	Provider string                             `json:"model_provider"`
	Effort   string                             `json:"model_reasoning_effort"`
	Approval json.RawMessage                    `json:"approval_policy"`
	Reviewer string                             `json:"approvals_reviewer"`
	Sandbox  string                             `json:"sandbox_mode"`
	Profile  string                             `json:"default_permissions"`
	Servers  map[string]struct{ Enabled *bool } `json:"mcp_servers"`
}

func (p *process) configuration(ctx context.Context, cwd string) (configuration, error) {
	var r struct{ Config configuration }
	params := object{"includeLayers": false, "excludeOrigins": true}
	if cwd != "" {
		params["cwd"] = cwd
	}
	err := p.call(ctx, "config/read", params, &r)
	return r.Config, err
}

func (c configuration) permission() core.Permission {
	sandbox := cmp.Or(c.Profile, c.Sandbox)
	if sandbox == "workspace-write" {
		sandbox = ":workspace"
	}
	if sandbox == "read-only" || sandbox == "danger-full-access" {
		sandbox = ":" + sandbox
	}
	// The native combination is displayed as unrestricted access. This
	// discovery result never grants approvals: only an explicit Lumi
	// selection configures the granular Full preset for a session.
	if (sandbox == ":danger-full-access" || sandbox == "dangerFullAccess") && string(c.Approval) == `"never"` {
		return core.PermissionFull
	}
	return permission(sandbox, c.Approval, c.Reviewer)
}

// config/read leaves implicit settings null on a fresh install. Resolve
// them with the same isolated, turn-free probe used for a settings reset.
func (p *process) resolveImplicit(ctx context.Context, cwd string, cfg *configuration) error {
	if (cfg.Profile != "" || cfg.Sandbox != "") && len(cfg.Approval) > 0 && string(cfg.Approval) != "null" {
		return nil
	}
	d, err := p.probeDefaults(ctx, cwd, cfg.Model)
	if err != nil {
		return err
	}
	var sandbox struct{ Type string }
	if err := json.Unmarshal(d.Sandbox, &sandbox); err != nil {
		return err
	}
	cfg.Profile, cfg.Sandbox = d.ActivePermissionProfile.ID, sandbox.Type
	cfg.Approval, cfg.Reviewer = d.ApprovalPolicy, d.ApprovalsReviewer
	cfg.Model, cfg.Effort = cmp.Or(cfg.Model, d.Model), cmp.Or(cfg.Effort, d.ReasoningEffort)
	return nil
}

func (a *adapter) List(ctx context.Context, q core.ListQuery) (core.Listing, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var out core.Listing
	want := func(k core.CapabilityKind) bool { return len(q.Kinds) == 0 || slices.Contains(q.Kinds, k) }
	var s *session
	var i *instance
	if q.Session != nil {
		var ok bool
		s, ok = q.Session.(*session)
		if !ok {
			return out, errClosed
		}
		i = s.instance
		q.Cwd = cmp.Or(q.Cwd, s.spec.Cwd)
	} else {
		out.Partial = want(core.CapTool)
	}
	config := want(core.CapModel) || want(core.CapPermission) || want(core.CapServer) || (s != nil && want(core.CapTool) && q.Server == "")
	if !config && !want(core.CapSkill) && (s == nil || !want(core.CapTool)) {
		return out, nil
	}
	if q.PreviewDir != nil {
		i = &instance{cfg: q.Instance, env: q.Env}
	} else if i == nil {
		i = a.instance(core.SessionSpec{Instance: q.Instance, Env: q.Env})
	}
	// One operation per query. The instance loop closes a cold app-server
	// when this operation returns without any open threads.
	read := func() error {
		if s != nil && i.sessions[s.NativeID()] != s {
			return errClosed
		}
		if i.proc == nil {
			p, err := i.launch(ctx)
			if err != nil {
				return err
			}
			i.proc = p
		}
		var cfg configuration
		if config {
			var err error
			cfg, err = i.proc.configuration(ctx, q.Cwd)
			if err != nil {
				return err
			}
		}
		if want(core.CapPermission) {
			if err := i.proc.resolveImplicit(ctx, q.Cwd, &cfg); err != nil {
				return err
			}
			selected := cfg.permission()
			for _, p := range presets {
				out.Items = append(out.Items, core.Capability{Kind: core.CapPermission, Name: string(p.name), Default: p.name == selected})
			}
		}
		if want(core.CapModel) {
			if err := i.proc.models(ctx, cfg, &out); err != nil {
				return err
			}
		}
		if want(core.CapSkill) {
			if err := i.proc.skills(ctx, q.Cwd, &out); err != nil {
				return err
			}
		}
		names := map[string]bool{}
		for name, server := range cfg.Servers {
			if server.Enabled == nil || *server.Enabled {
				names[name] = true
			}
		}
		if s != nil {
			for name := range s.servers {
				names[name] = true
			}
			if q.Server != "" && want(core.CapTool) {
				names[q.Server] = true
			}
		}
		for _, name := range slices.Sorted(maps.Keys(names)) {
			if name == "" {
				continue
			}
			if want(core.CapServer) {
				out.Items = append(out.Items, core.Capability{Kind: core.CapServer, Name: name})
			}
			if s != nil && want(core.CapTool) && (q.Server == "" || name == q.Server) {
				if state := s.servers[name]; state != "" && state != "ready" {
					out.Partial = true
					continue
				}
				if err := i.proc.tools(ctx, s.NativeID(), name, &out); err != nil {
					return err
				}
			}
		}
		return nil
	}
	var err error
	if q.PreviewDir != nil {
		err = read()
		if i.proc != nil {
			i.proc.close()
		}
	} else {
		err = i.do(ctx, read)
	}
	return out, err
}

func (p *process) models(ctx context.Context, cfg configuration, out *core.Listing) error {
	params := object{}
	if cfg.Provider != "" {
		params["modelProvider"] = cfg.Provider
	}
	found := false
	for {
		var r struct {
			NextCursor string
			Data       []struct {
				ID, Model, DisplayName, Description, DefaultReasoningEffort string
				Hidden, IsDefault                                           bool
				SupportedReasoningEfforts                                   []struct{ ReasoningEffort string }
			}
		}
		if err := p.call(ctx, "model/list", params, &r); err != nil {
			return err
		}
		for _, m := range r.Data {
			name := cmp.Or(m.Model, m.ID)
			if name == "" || m.Hidden {
				continue
			}
			def := cfg.Model == name || (cfg.Model == "" && m.IsDefault)
			found = found || def
			item := core.Capability{Kind: core.CapModel, Name: name, DisplayName: m.DisplayName, Description: m.Description, Default: def, DefaultEffort: m.DefaultReasoningEffort}
			for _, e := range m.SupportedReasoningEfforts {
				item.Efforts = append(item.Efforts, e.ReasoningEffort)
			}
			if cfg.Effort != "" && (def || slices.Contains(item.Efforts, cfg.Effort)) {
				item.DefaultEffort = cfg.Effort
			}
			out.Items = append(out.Items, item)
		}
		if r.NextCursor == "" {
			break
		}
		params["cursor"] = r.NextCursor
	}
	if !found && cfg.Model != "" {
		out.Items = append(out.Items, core.Capability{Kind: core.CapModel, Name: cfg.Model, Default: true, DefaultEffort: cfg.Effort})
	}
	return nil
}

func (p *process) skills(ctx context.Context, cwd string, out *core.Listing) error {
	var r struct {
		Data []struct {
			Skills []struct {
				Name, Path, Scope, Description, ShortDescription, PluginID string
				Enabled                                                    bool
				Interface                                                  struct{ ShortDescription string }
			}
			Errors []json.RawMessage
		}
	}
	dirs := []string{}
	if cwd != "" {
		dirs = []string{cwd}
	}
	if err := p.call(ctx, "skills/list", object{"cwds": dirs, "forceReload": false}, &r); err != nil {
		return err
	}
	for _, group := range r.Data {
		if len(group.Errors) > 0 {
			out.Partial = true
		}
		for _, skill := range group.Skills {
			if !skill.Enabled {
				continue
			}
			scope := skill.Scope
			switch scope {
			case "repo":
				scope = "project"
			case "system", "admin":
				scope = "builtin"
			}
			if skill.PluginID != "" {
				scope = "plugin"
			}
			out.Items = append(out.Items, core.Capability{Kind: core.CapSkill, Name: skill.Name, Scope: scope, Path: skill.Path,
				Description: cmp.Or(skill.Description, skill.Interface.ShortDescription, skill.ShortDescription)})
		}
	}
	return nil
}

func (p *process) tools(ctx context.Context, thread, name string, out *core.Listing) error {
	// Omitting either key can make app-server start fresh MCP connections.
	if thread == "" || name == "" {
		out.Partial = true
		return nil
	}
	params := object{"threadId": thread, "serverName": name, "detail": "toolsAndAuthOnly"}
	for {
		var r struct {
			NextCursor string
			Data       []struct {
				Name, ToolsError, RuntimeStatus string
				Tools                           map[string]struct{ Name, Description string }
			}
		}
		if err := p.call(ctx, "mcpServerStatus/list", params, &r); err != nil {
			return err
		}
		if len(r.Data) == 0 {
			out.Partial = true
		}
		for _, server := range r.Data {
			if server.Name != name {
				continue
			}
			if server.ToolsError != "" || (server.RuntimeStatus != "" && server.RuntimeStatus != "connected") {
				out.Partial = true
			}
			for _, key := range slices.Sorted(maps.Keys(server.Tools)) {
				tool := server.Tools[key]
				out.Items = append(out.Items, core.Capability{Kind: core.CapTool, Name: cmp.Or(tool.Name, key), Server: name, Description: tool.Description})
			}
		}
		if r.NextCursor == "" {
			return nil
		}
		params["cursor"] = r.NextCursor
	}
}
