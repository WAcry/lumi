package daemon

import (
	"strings"
	"testing"

	"github.com/WAcry/lumi/internal/core"
)

func TestChildEnv(t *testing.T) {
	t.Setenv("LUMI_HOME", t.TempDir())
	for _, k := range []string{"CODEX_THREAD_ID", "CODEX_SESSION_ID", "CODEX_TOOL_CALL_ID", "CODEX_CI", "CLAUDE_PID", "CLAUDECODE", "CLAUDE_CODE_MESSAGING_TOKEN", "T3CODE_THREAD_ID"} {
		t.Setenv(k, "remove")
	}
	for _, k := range []string{"ANTHROPIC_MODEL", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "LUMI_TEST_LOCAL"} {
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
	if got["EXAMPLE"] != "keep" || got["ANTHROPIC_MODEL"] != "new" || got["CODEX_HOME"] != "override" || got["CLAUDE_CONFIG_DIR"] != "keep" {
		t.Fatal("missing configuration or override")
	}
}
