package daemon

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/WAcry/lumi/internal/core"
)

func TestIdleUnloadSeconds(t *testing.T) {
	home := t.TempDir()
	for _, tc := range []struct {
		config string
		want   int
	}{
		{"", 120}, {"{}", 120}, {`{"idleUnloadSeconds":0}`, 0},
		{`{"idleUnloadSeconds":17}`, 17}, {`{"idleUnloadSeconds":-1}`, -1},
		{`{"idleUnloadSeconds":99999999999}`, -1},
	} {
		if tc.config != "" {
			if err := os.WriteFile(filepath.Join(home, "config.json"), []byte(tc.config), 0600); err != nil {
				t.Fatal(err)
			}
		}
		cfg, err := loadConfig(home)
		if (err != nil) != (tc.want < 0) || err == nil && cfg.IdleUnloadSeconds != tc.want {
			t.Fatalf("%s: got %d, %v", tc.config, cfg.IdleUnloadSeconds, err)
		}
	}
}

func TestChildEnv(t *testing.T) {
	t.Setenv("LUMI_HOME", t.TempDir())
	for _, k := range []string{"CODEX_THREAD_ID", "CODEX_SESSION_ID", "CODEX_TOOL_CALL_ID", "CODEX_CI", "CLAUDE_PID", "CLAUDECODE", "CLAUDE_CODE_MESSAGING_TOKEN",
		"CLAUDE_CODE_CHILD_NOTES_DIR", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_AGENT_SDK_VERSION", "CLAUDE_EFFORT",
		"CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_SESSION_ID",
		"CLAUDE_CODE_TASK_LIST_ID", "CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS", "T3CODE_THREAD_ID"} {
		t.Setenv(k, "remove")
	}
	for _, k := range []string{"ANTHROPIC_MODEL", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_AUTO_COMPACT_WINDOW", "CLAUDE_CODE_ELEGANT_MIST", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "LUMI_TEST_LOCAL"} {
		t.Setenv(k, "keep")
	}
	env, err := childEnv(core.Instance{Harness: core.HarnessCodex, ConfigDir: "override", Env: map[string]string{"EXAMPLE": "secret:LUMI_TEST_LOCAL", "ANTHROPIC_MODEL": "new"}})
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	for _, v := range env {
		k, value, _ := strings.Cut(v, "=")
		if sessionVar(k) {
			t.Fatalf("leaked %s", k)
		}
		got[k] = value
	}
	for _, k := range []string{"ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_AUTO_COMPACT_WINDOW", "CLAUDE_CODE_ELEGANT_MIST"} {
		if got[k] != "keep" {
			t.Fatal("missing", k)
		}
	}
	if got["EXAMPLE"] != "keep" || got["ANTHROPIC_MODEL"] != "new" || got["CODEX_HOME"] != "override" || got["CLAUDE_CONFIG_DIR"] != "keep" {
		t.Fatal("missing configuration or override")
	}
}
