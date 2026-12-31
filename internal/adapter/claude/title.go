package claude

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os/exec"
	"strings"

	"github.com/WAcry/lumi/internal/adapter/child"
	"github.com/WAcry/lumi/internal/core"
)

func (*adapter) Title(ctx context.Context, spec core.SessionSpec, text string) (string, error) {
	model := spec.Instance.NamingModel()
	if spec.Instance.ModelDisabled(model) {
		return "", nil
	}
	env, dir := environment(spec)
	if dir != "" {
		env = append(env, "CLAUDE_CONFIG_DIR="+dir)
	}
	// --bare would also bypass the instance's ordinary subscription login.
	args := append([]string{}, spec.Instance.Args...)
	if model != "" {
		args = append(args, "--model", model)
	}
	args = append(args, "-p", "--safe-mode", "--effort", "low", "--max-turns", "1",
		"--output-format", "json", "--tools", "", "--strict-mcp-config", "--disable-slash-commands",
		"--no-session-persistence", "--permission-mode", "dontAsk", "--settings", `{"disableAllHooks":true,"autoMemoryEnabled":false,"claudeMdExcludes":["**"]}`,
		"--system-prompt", core.TitleInstructions)
	cmd := exec.Command(cmp.Or(spec.Instance.Binary, "claude"), args...)
	cmd.Env, cmd.Dir = env, spec.Cwd
	p, err := child.Start(cmd)
	if err != nil {
		return "", err
	}
	defer p.Close()
	stop := context.AfterFunc(ctx, func() { p.Kill() })
	defer stop()
	// The CLI expands @file even with no tools. Use a literal fullwidth
	// sign in the title copy alone. The conversation keeps the original.
	if _, err = io.WriteString(p.Stdin, strings.ReplaceAll(text, "@", "＠")); err != nil {
		return "", err
	}
	p.Stdin.Close()
	var result struct {
		IsError bool `json:"is_error"`
		Result  string
	}
	if err := json.NewDecoder(io.LimitReader(p.Stdout, 64<<10)).Decode(&result); err != nil {
		return "", err
	}
	if result.IsError {
		return "", errors.New("claude: could not generate title")
	}
	return result.Result, ctx.Err()
}
