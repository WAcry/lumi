package codex

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/WAcry/lumi/internal/core"
)

func structuredInput(in core.Input) []object {
	text := in.Text
	if len(in.Answers) != 0 {
		// Match the user's native async reply. A thread's answer travels as
		// delegation output instead and never impersonates a user.
		text = asyncReply(in.Answers)
	}
	out := []object{{"type": "text", "text": text}}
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

// Keep model-written questions from triggering skill or file mentions in
// user input. The native UI limits each echoed title and id to 512 bytes.
func asyncReply(answers []core.Answer) string {
	field := func(s string) string {
		data, _ := json.Marshal(s)
		return strings.NewReplacer("$", `\u0024`, "@", `\u0040`).Replace(string(data))
	}
	entries := make([]string, 0, len(answers))
	for _, a := range answers {
		if len(a.ID) > 512 {
			a.ID = ""
		}
		if len(a.Question) > 512 {
			a.Question = a.Question[:512]
			for !utf8.ValidString(a.Question) {
				a.Question = a.Question[:len(a.Question)-1]
			}
		}
		value, _ := json.Marshal(a.Answer)
		entries = append(entries, fmt.Sprintf(`{"answer":%s,"question":%s,"questionItemId":%s}`, value, field(strings.ReplaceAll(a.Question, "\r", " ")), field(a.ID)))
	}
	return "<send_user_message_question_reply>\n[" + strings.Join(entries, ",") + "]\n</send_user_message_question_reply>"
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
