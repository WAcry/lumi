package claude

import (
	"cmp"
	"context"
	"slices"
	"strings"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

var _ core.Lister = (*adapter)(nil)

type inventory struct {
	Commands []struct{ Name, Description, Source string }
	Skills   []struct{ Name, Source string }
	Servers  []struct{ Name, State, Scope string }
	Tools    []struct{ Name, Description, Server string }
}

func terminalCommand(name string) bool {
	switch name {
	case "help", "mcp", "theme", "status", "skills", "plugin", "plugins", "permissions", "config", "settings", "model", "effort",
		"agents", "hooks", "memory", "add-dir", "login", "logout", "resume", "rewind", "clear", "exit", "quit", "reset",
		"rename", "fork", "export", "doctor", "ide", "keybindings", "sandbox", "tasks", "usage", "color", "plan", "feedback",
		"remote-control", "context", "cost", "voice", "stats", "statusline":
		return true
	}
	return strings.HasSuffix(name, " (MCP)")
}

func (a *adapter) List(ctx context.Context, q core.ListQuery) (core.Listing, error) {
	if err := ctx.Err(); err != nil {
		return core.Listing{}, err
	}
	var out core.Listing
	want := func(k core.CapabilityKind) bool { return len(q.Kinds) == 0 || slices.Contains(q.Kinds, k) }
	var s *session
	if q.Session != nil {
		var ok bool
		s, ok = q.Session.(*session)
		if !ok {
			return out, errClosed
		}
		q.Instance, q.Env, q.Cwd = s.spec.Instance, s.spec.Env, s.spec.Cwd
	}
	c := readConfig(q)
	if s != nil {
		s.mu.Lock()
		c.Model = cmp.Or(c.Model, s.defaults.Model)
		c.Effort = cmp.Or(c.Effort, s.defaults.Effort)
		c.Permissions.DefaultMode = cmp.Or(c.Permissions.DefaultMode, modes[s.defaults.Permission])
		s.mu.Unlock()
	}
	if want(core.CapModel) {
		models := []string{"opus", "sonnet", "haiku"}
		if c.Model != "" && !slices.Contains(models, c.Model) {
			models = append(models, c.Model)
		}
		for _, m := range models {
			levels := []string{"low", "medium", "high", "xhigh", "max"}
			effort := cmp.Or(c.ModelSettings[m].Effort, c.Effort)
			out.Items = append(out.Items, core.Capability{Kind: core.CapModel, Name: m, Default: m == c.Model, Efforts: levels, DefaultEffort: effort})
		}
	}
	if want(core.CapPermission) {
		for _, p := range []core.Permission{core.PermissionAsk, core.PermissionEdits, core.PermissionAuto, core.PermissionFull} {
			if (p == core.PermissionAuto && c.Permissions.DisableAuto == "disable") ||
				(p == core.PermissionFull && (c.Permissions.DisableBypass == "disable" || slices.Contains(q.Instance.Args, "--restricted"))) {
				continue
			}
			out.Items = append(out.Items, core.Capability{Kind: core.CapPermission, Name: string(p), Default: p == permission(c.Permissions.DefaultMode)})
		}
	}
	commands := want(core.CapSkill) || want(core.CapCommand)
	if !commands && !want(core.CapTool) && !want(core.CapServer) {
		return out, nil
	}
	if commands || s == nil {
		c.discover(ctx, q)
	}
	if err := ctx.Err(); err != nil {
		return out, err
	}
	if s == nil {
		out.Partial = want(core.CapTool) || commands
		for _, item := range c.items {
			if want(item.Kind) {
				out.Items = append(out.Items, item)
			}
		}
		slices.SortFunc(out.Items, func(a, b core.Capability) int {
			return cmp.Or(cmp.Compare(a.Kind, b.Kind), cmp.Compare(a.Name, b.Name))
		})
		return out, nil
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	r, err := s.send(ctx, &call{Query: "list"})
	if err != nil {
		return out, err
	}
	inv := r.Inventory
	skills := map[string]bool{}
	for _, sk := range inv.Skills {
		skills[sk.Name] = true
	}
	for _, cmd := range inv.Commands {
		item := core.Capability{Kind: core.CapCommand, Name: cmd.Name, Scope: cmd.Source, Description: cmd.Description}
		if known, ok := c.items[cmd.Name]; ok && cmd.Source != "builtin" {
			item.Kind, item.Scope, item.Path = known.Kind, known.Scope, known.Path
		} else if skills[cmd.Name] && cmd.Source != "mcp" {
			item.Kind = core.CapSkill
		}
		item.Terminal = item.Kind == core.CapCommand && (terminalCommand(cmd.Name) || cmd.Source == "mcp")
		if want(item.Kind) {
			out.Items = append(out.Items, item)
		}
	}
	for _, server := range inv.Servers {
		if want(core.CapServer) {
			out.Items = append(out.Items, core.Capability{Kind: core.CapServer, Name: server.Name, Scope: server.Scope})
		}
		if want(core.CapTool) && (q.Server == "" || q.Server == server.Name) && server.State == "pending" {
			out.Partial = true
		}
	}
	if want(core.CapTool) {
		for _, tool := range inv.Tools {
			wire := strings.TrimPrefix(tool.Name, "mcp__")
			server, _, ok := strings.Cut(wire, "__")
			if !ok {
				continue
			}
			if tool.Server != "" {
				server = tool.Server
			}
			if q.Server != "" && server != q.Server {
				continue
			}
			name := strings.TrimPrefix(wire, mcpName(server)+"__")
			out.Items = append(out.Items, core.Capability{Kind: core.CapTool, Name: name, Server: server, Description: tool.Description})
		}
	}
	return out, nil
}
