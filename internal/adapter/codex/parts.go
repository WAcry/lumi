package codex

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/WAcry/lumi/internal/core"
)

func structuredInput(in core.Input) []object {
	out := []object{{"type": "text", "text": in.Text}}
	seen := map[string]bool{}
	for _, part := range in.Parts {
		var item object
		switch part.Kind {
		case core.PartSkill:
			item = object{"type": "skill", "name": part.Name, "path": part.Path}
		case core.PartTool:
			item = object{"type": "mention", "name": part.Server, "path": "mcp://" + part.Server}
		case core.PartImage:
			item = object{"type": "localImage", "path": part.Path}
		default:
			continue
		}
		key := item["type"].(string) + "\x00" + item["path"].(string)
		if !seen[key] {
			seen[key] = true
			out = append(out, item)
		}
	}
	return out
}

func commandRPC(in core.Input) (string, object, error) {
	if in.Origin != core.OriginUser {
		return "", nil, nil
	}
	for _, part := range in.Parts {
		if part.Kind != core.PartCommand {
			continue
		}
		name := strings.TrimPrefix(part.Name, "/")
		args := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(in.Text), "/"+name))
		switch name {
		case "compact":
			if args != "" {
				return "", nil, fmt.Errorf("%w: codex: /compact does not accept arguments", core.ErrRejected)
			}
			return "thread/compact/start", object{}, nil
		case "review":
			target := object{"type": "uncommittedChanges"}
			if args != "" {
				target = object{"type": "custom", "instructions": args}
			}
			for _, p := range in.Parts {
				if p.Kind == core.PartImage {
					return "", nil, fmt.Errorf("%w: codex: /review cannot attach images", core.ErrRejected)
				}
			}
			return "review/start", object{"target": target}, nil
		default:
			return "", nil, fmt.Errorf("%w: codex: unsupported command /%s (no RPC)", core.ErrRejected, name)
		}
	}
	return "", nil, nil
}

// Neither command RPC accepts clientUserMessageId. Remember the intent
// before sending the RPC. On a crash in the gap, fail reconciliation
// instead of re-running the command or guessing that it succeeded.
func (s *session) receipt(id core.MessageID) string {
	return filepath.Join(s.spec.StateDir, fmt.Sprintf("codex-command-%x", string(id)))
}

func (s *session) runCommand(ctx context.Context, p *process, sub *submission, method string, params, changes object, next core.Settings) error {
	if len(changes) > 0 {
		changes["threadId"] = s.NativeID()
		if err := p.call(ctx, "thread/settings/update", changes, nil); err != nil {
			return err
		}
		s.spec.Settings, s.effective = sub.Settings, next
	}
	for _, id := range sub.Markers {
		if err := os.WriteFile(s.receipt(id), []byte("pending"), 0600); err != nil {
			return err
		}
	}
	params["threadId"] = s.NativeID()
	var result struct{ Turn struct{ ID string } }
	if err := p.call(ctx, method, params, &result); err != nil {
		return err
	}
	// compact returns {}. Both RPCs start a native turn, but neither
	// creates a normal userMessage item to acknowledge.
	sub.turn = result.Turn.ID
	sub.command = true
	s.inputs = append(s.inputs, sub)
	return nil
}
