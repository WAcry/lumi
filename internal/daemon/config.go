package daemon

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

type Config struct {
	Default           string          `json:"default"`
	Budget            int             `json:"wakeBudget"`
	ArchiveAfterDays  int             `json:"archiveAfterDays"`
	IdleUnloadSeconds int             `json:"idleUnloadSeconds"`
	Instances         []core.Instance `json:"instances"`
}

func Home() (string, error) {
	if path := os.Getenv("LUMI_HOME"); path != "" {
		return filepath.Abs(path)
	}
	dir, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, ".lumi"), nil
}
func loadConfig(home string) (Config, error) {
	data, err := os.ReadFile(filepath.Join(home, "config.json"))
	if errors.Is(err, os.ErrNotExist) {
		data = []byte("{}")
	} else if err != nil {
		return Config{}, err
	}
	return decodeConfig(data)
}

func decodeConfig(data []byte) (Config, error) {
	cfg := Config{Default: "claude", Budget: 30, ArchiveAfterDays: 7, IdleUnloadSeconds: 120}
	if err := json.Unmarshal(data, &cfg); err != nil {
		return cfg, err
	}
	if cfg.IdleUnloadSeconds < 0 || int64(cfg.IdleUnloadSeconds) > int64((1<<63-1)/time.Second) {
		return cfg, errors.New("idleUnloadSeconds must be a nonnegative duration in seconds")
	}
	return cfg, nil
}

// Strip launch/session metadata, including the variables seen inside a Codex
// shell. Do not strip configuration such as CODEX_HOME, CLAUDE_CONFIG_DIR,
// ANTHROPIC_* or user-defined provider variables.
func sessionVar(name string) bool {
	switch name {
	case "CLAUDECODE", "CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS", "CLAUDE_CODE_SESSION_ID",
		"CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_MESSAGING_SOCKET",
		"CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_CHILD_NOTES_DIR", "CLAUDE_CODE_TASK_LIST_ID",
		"CLAUDE_CODE_EXECPATH", "CLAUDE_PID", "CLAUDE_EFFORT", "CLAUDE_AGENT_SDK_VERSION",
		"CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS", "CODEX_CI", "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
		"CODEX_SESSION_ID", "CODEX_THREAD_ID", "CODEX_TOOL_CALL_ID", "CODEX_VERSION",
		"CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED", "CODEX_PERMISSION_PROFILE":
		return true
	}
	return strings.HasPrefix(name, "T3CODE_")
}

func childEnv(inst core.Instance) ([]string, error) {
	var env []string
	positions := map[string]int{}
	put := func(key, value string) {
		entry := key + "=" + value
		if runtime.GOOS == "windows" {
			key = strings.ToUpper(key)
		}
		if i, ok := positions[key]; ok {
			env[i] = entry
			return
		}
		positions[key] = len(env)
		env = append(env, entry)
	}
	for _, entry := range os.Environ() {
		k, v, _ := strings.Cut(entry, "=")
		name := k
		if runtime.GOOS == "windows" {
			name = strings.ToUpper(k)
		}
		if !sessionVar(name) {
			put(k, v)
		}
	}
	if inst.ConfigDir != "" {
		key := "CLAUDE_CONFIG_DIR"
		if inst.Harness == core.HarnessCodex {
			key = "CODEX_HOME"
		}
		put(key, inst.ConfigDir)
	}
	for k, v := range inst.Env {
		if name, ok := strings.CutPrefix(v, "secret:"); ok {
			v, ok = os.LookupEnv(name)
			if !ok {
				return nil, fmt.Errorf("missing local secret %q", name)
			}
		}
		put(k, v)
	}
	return env, nil
}
