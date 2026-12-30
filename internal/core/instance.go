package core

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

	// FakeTerminal enables the echo-only terminal on test instances.
	FakeTerminal bool `json:"fakeTerminal,omitempty"`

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

	// KeepNativeSubagents leaves the harness's own subagents enabled. By
	// default Lumi turns them off so delegation goes through Lumi threads.
	KeepNativeSubagents bool `json:"keepNativeSubagents,omitempty"`
}
