package core

import (
	"cmp"
	"errors"
	"slices"
	"strings"
)

// Harness names a vendor harness Lumi drives. Lumi never runs a model loop of
// its own.
type Harness string

const (
	HarnessClaude Harness = "claude"
	HarnessCodex  Harness = "codex"
)

func (h Harness) DisplayName() string {
	switch h {
	case HarnessClaude:
		return "Claude Code"
	case HarnessCodex:
		return "Codex"
	default:
		return string(h)
	}
}

// Instance is one user-configured way to run a harness, for example
// "Claude (subscription)" next to "Claude (API key)". Lumi inherits the user's
// environment and configuration; an instance only adds to it.
type Instance struct {
	ID      string  `json:"id"`
	Harness Harness `json:"harness"`
	Name    string  `json:"name"`
	Color   string  `json:"color,omitempty"`

	// A template for new conversations. Saved threads keep their choices.
	Defaults       Settings `json:"defaults,omitzero"`
	DisabledModels []string `json:"disabledModels,omitempty"`
	FirstLineTitle bool     `json:"firstLineTitle,omitempty"`
	TitleModel     string   `json:"titleModel,omitempty"`

	// Env is added to the inherited environment. Values of the form
	// "secret:<name>" are resolved by lumid on the machine it runs on and
	// are never sent to a client.
	Env map[string]string `json:"env,omitempty"`

	// ConfigDir overrides CLAUDE_CONFIG_DIR or CODEX_HOME, for running two
	// accounts side by side. Empty means the user's default.
	ConfigDir string `json:"configDir,omitempty"`

	// Binary overrides the executable found on PATH.
	Binary string `json:"binary,omitempty"`

	// Args are appended to the harness command line (Claude) or passed as
	// config overrides (Codex, "key=value").
	Args []string `json:"args,omitempty"`
}

func (i Instance) ValidateDefaults() error {
	switch i.Defaults.Permission {
	case "", PermissionAsk, PermissionEdits, PermissionAuto, PermissionFull:
	default:
		return errors.New("权限模式无效")
	}
	if len(i.DisabledModels) != 0 {
		for _, model := range []string{i.Defaults.Model, i.NamingModel()} {
			if model == "" || i.ModelDisabled(model) || i.Harness == HarnessClaude && strings.EqualFold(model, "default") {
				return errors.New("请选择已启用的模型")
			}
		}
	}
	for _, name := range append(slices.Clone(i.DisabledModels), i.Defaults.Model, i.Defaults.Effort, i.TitleModel) {
		if strings.TrimSpace(name) != name || strings.ContainsAny(name, "\x00\r\n") || len(name) > 512 {
			return errors.New("模型或推理强度无效")
		}
	}
	return nil
}

// NamingModel follows the new-thread default until a model is pinned.
// An empty selector leaves the choice to the harness in the thread's directory.
func (i Instance) NamingModel() string {
	return cmp.Or(i.TitleModel, i.Defaults.Model)
}

// The instance stores both invocation aliases and resolved model IDs.
func (i Instance) ModelDisabled(id string) bool {
	return slices.ContainsFunc(i.DisabledModels, func(disabled string) bool {
		return strings.EqualFold(disabled, id)
	})
}

func (i Instance) NewSettings(chosen Settings) Settings {
	next := chosen
	next.Model = cmp.Or(chosen.Model, i.Defaults.Model)
	// The CLI's floating "default" can resolve to a disabled model.
	if i.Harness == HarnessClaude && len(i.DisabledModels) > 0 && strings.EqualFold(next.Model, "default") {
		next.Model = i.Defaults.Model
	}
	// Effort names and ranges differ between models.
	if next.Model == i.Defaults.Model {
		next.Effort = cmp.Or(chosen.Effort, i.Defaults.Effort)
	}
	next.Permission = cmp.Or(chosen.Permission, i.Defaults.Permission)
	return next
}
