package claude

import (
	"bufio"
	"cmp"
	"context"
	"encoding/json"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/WAcry/lumi/internal/core"
)

// Only read catalog metadata. Never invoke a skill, a plugin or an MCP
// executable to populate a new-thread picker.
type config struct {
	Model         string
	Effort        string `json:"effortLevel"`
	ModelSettings map[string]struct {
		Effort string `json:"effortLevel"`
	}
	Permissions struct {
		DefaultMode   string
		DisableBypass string `json:"disableBypassPermissionsMode"`
		DisableAuto   string `json:"disableAutoMode"`
	}
	EnabledPlugins    map[string]bool
	dir, home         string
	roots, pluginDirs []string
	items             map[string]core.Capability
}

func readJSON(path string, dest any) {
	data, err := os.ReadFile(path)
	if err == nil {
		_ = json.Unmarshal(data, dest)
	}
}

func readConfig(q core.ListQuery) *config {
	env := map[string]string{}
	for _, v := range q.Env {
		key, value, _ := strings.Cut(v, "=")
		env[strings.ToUpper(key)] = value
	}
	home := cmp.Or(env["USERPROFILE"], env["HOME"])
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	c := &config{dir: cmp.Or(q.Instance.ConfigDir, env["CLAUDE_CONFIG_DIR"], filepath.Join(home, ".claude")), home: home, items: map[string]core.Capability{}}
	for dir := filepath.Clean(q.Cwd); filepath.IsAbs(dir); dir = filepath.Dir(dir) {
		c.roots = append(c.roots, dir)
		if _, err := os.Stat(filepath.Join(dir, ".git")); err == nil || filepath.Dir(dir) == dir || dir == home {
			break
		}
	}
	readJSON(filepath.Join(c.dir, "settings.json"), c)
	for _, dir := range slices.Backward(c.roots) {
		for _, name := range []string{"settings.json", "settings.local.json"} {
			readJSON(filepath.Join(dir, ".claude", name), c)
		}
	}
	c.Model = cmp.Or(env["ANTHROPIC_MODEL"], c.Model)
	c.Effort = cmp.Or(env["CLAUDE_CODE_EFFORT_LEVEL"], c.Effort)
	args := q.Instance.Args
	for i := 0; i < len(args); i++ {
		flag, value, inline := strings.Cut(args[i], "=")
		if flag == "--dangerously-skip-permissions" {
			c.Permissions.DefaultMode = "bypassPermissions"
			continue
		}
		if !inline && i+1 < len(args) {
			value = args[i+1]
		}
		switch flag {
		case "--model":
			c.Model = value
		case "--effort":
			c.Effort = value
		case "--permission-mode":
			c.Permissions.DefaultMode = value
		case "--plugin-dir":
			if !filepath.IsAbs(value) {
				value = filepath.Join(q.Cwd, value)
			}
			c.pluginDirs = append(c.pluginDirs, value)
		default:
			continue
		}
		if !inline {
			i++
		}
	}
	return c
}

func (c *config) discover(ctx context.Context, q core.ListQuery) {
	c.scan(ctx, c.dir, "user", "")
	for _, dir := range c.roots {
		c.scan(ctx, filepath.Join(dir, ".claude"), "project", "")
	}
	var installed struct {
		Plugins map[string][]struct{ InstallPath, ProjectPath, Scope string }
	}
	readJSON(filepath.Join(c.dir, "plugins", "installed_plugins.json"), &installed)
	for id, enabled := range c.EnabledPlugins {
		if !enabled {
			continue
		}
		for _, p := range installed.Plugins[id] {
			if p.InstallPath != "" && (p.ProjectPath == "" || slices.Contains(c.roots, filepath.Clean(p.ProjectPath))) {
				c.pluginDirs = append(c.pluginDirs, p.InstallPath)
			}
		}
	}
	for _, dir := range c.pluginDirs {
		var m struct {
			Name             string
			Skills, Commands json.RawMessage
		}
		readJSON(filepath.Join(dir, ".claude-plugin", "plugin.json"), &m)
		name := cmp.Or(m.Name, filepath.Base(dir))
		c.scan(ctx, dir, "plugin", name+":")
		c.markdown(filepath.Join(dir, "SKILL.md"), name, "plugin", core.CapSkill)
		for kind, raw := range map[core.CapabilityKind]json.RawMessage{core.CapSkill: m.Skills, core.CapCommand: m.Commands} {
			var paths []string
			var single string
			if json.Unmarshal(raw, &single) == nil {
				paths = []string{single}
			} else {
				_ = json.Unmarshal(raw, &paths)
			}
			for _, rel := range paths {
				if !filepath.IsLocal(rel) {
					continue
				}
				path := filepath.Join(dir, rel)
				if kind == core.CapSkill {
					c.skills(ctx, path, "plugin", name+":")
				} else {
					c.commands(ctx, path, "plugin", name+":")
				}
			}
		}
		c.servers(filepath.Join(dir, ".mcp.json"), "plugin", "plugin:"+name+":", "")
	}
	if c.dir == filepath.Join(c.home, ".claude") {
		c.servers(filepath.Join(c.home, ".claude.json"), "user", "", q.Cwd)
	}
	c.servers(filepath.Join(c.dir, ".claude.json"), "user", "", q.Cwd)
	for _, dir := range c.roots {
		c.servers(filepath.Join(dir, ".mcp.json"), "project", "", "")
	}
	for _, name := range []string{"help", "mcp", "status", "plugins", "skills", "model", "effort", "compact"} {
		if _, ok := c.items[name]; !ok {
			c.items[name] = core.Capability{Kind: core.CapCommand, Name: name, Scope: "builtin", Terminal: terminalCommand(name)}
		}
	}
}

func (c *config) servers(path, scope, prefix, cwd string) {
	type servers struct{ MCPServers map[string]json.RawMessage }
	var cfg struct {
		servers
		Projects map[string]servers
	}
	readJSON(path, &cfg)
	add := func(s servers, scope string) {
		for name := range s.MCPServers {
			c.items["server:"+prefix+name] = core.Capability{Kind: core.CapServer, Name: prefix + name, Scope: scope}
		}
	}
	add(cfg.servers, scope)
	if cwd != "" {
		add(cfg.Projects[cwd], "project")
	}
}

func (c *config) scan(ctx context.Context, root, scope, prefix string) {
	c.skills(ctx, filepath.Join(root, "skills"), scope, prefix)
	c.commands(ctx, filepath.Join(root, "commands"), scope, prefix)
}

func (c *config) skills(ctx context.Context, root, scope, prefix string) {
	if strings.EqualFold(filepath.Base(root), "SKILL.md") {
		root = filepath.Dir(root)
	}
	c.markdown(filepath.Join(root, "SKILL.md"), prefix+filepath.Base(root), scope, core.CapSkill)
	dirs, _ := os.ReadDir(root)
	for _, dir := range dirs {
		if ctx.Err() != nil {
			return
		}
		if dir.IsDir() || dir.Type()&fs.ModeSymlink != 0 {
			c.markdown(filepath.Join(root, dir.Name(), "SKILL.md"), prefix+dir.Name(), scope, core.CapSkill)
		}
	}
}

func (c *config) commands(ctx context.Context, root, scope, prefix string) {
	_ = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if ctx.Err() != nil {
			return fs.SkipAll
		}
		if err != nil || !d.Type().IsRegular() || filepath.Ext(path) != ".md" {
			return nil
		}
		rel, _ := filepath.Rel(root, path)
		if rel == "." {
			rel = filepath.Base(path)
		}
		name := strings.ReplaceAll(strings.TrimSuffix(filepath.ToSlash(rel), ".md"), "/", ":")
		c.markdown(path, prefix+name, scope, core.CapCommand)
		return nil
	})
}

func (c *config) markdown(path, name, scope string, kind core.CapabilityKind) {
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	// A bounded frontmatter scan. The live list remains authoritative
	// for dynamic descriptions, hidden commands and conditional skills.
	scan := bufio.NewScanner(io.LimitReader(f, 64<<10))
	desc := ""
	if scan.Scan() && strings.TrimSpace(strings.TrimPrefix(scan.Text(), "\ufeff")) == "---" {
		for scan.Scan() {
			line := scan.Text()
			if strings.TrimSpace(line) == "---" {
				break
			}
			key, value, ok := strings.Cut(line, ":")
			if !ok {
				continue
			}
			value = strings.Trim(strings.TrimSpace(value), "\"'")
			switch key {
			case "name":
				if value != "" && kind == core.CapSkill {
					if scope == "plugin" {
						plugin, _, _ := strings.Cut(name, ":")
						name = plugin + ":" + value
					} else {
						name = value
					}
				}
			case "description":
				desc = value
			case "user-invocable":
				if strings.EqualFold(value, "false") {
					return
				}
			}
		}
	}
	if old, ok := c.items[name]; ok && (old.Kind == core.CapSkill || kind == core.CapCommand) {
		return
	}
	cap := core.Capability{Kind: kind, Scope: scope, Name: name, Description: desc}
	if kind == core.CapSkill {
		cap.Path = path
	}
	c.items[name] = cap
}
