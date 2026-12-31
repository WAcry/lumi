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

// Compaction has no clientUserMessageId. Record intent before sending
// so a crash cannot turn a retry into a second compaction.
func (s *session) compactReceipt(id core.MessageID) string {
	return filepath.Join(s.spec.StateDir, fmt.Sprintf("codex-compact-%x", string(id)))
}

func (s *session) compact(ctx context.Context, p *process, sub *submission, changes object, next core.Settings) error {
	if len(changes) > 0 {
		changes["threadId"] = s.NativeID()
		if err := p.call(ctx, "thread/settings/update", changes, nil); err != nil {
			return err
		}
		s.spec.Settings, s.effective = sub.Settings, next
	}
	for _, id := range sub.Markers {
		if err := os.WriteFile(s.compactReceipt(id), []byte("pending"), 0600); err != nil {
			return err
		}
	}
	if err := p.call(ctx, "thread/compact/start", object{"threadId": s.NativeID()}, nil); err != nil {
		return err
	}
	// The RPC returns {}. turn/started confirms the submission.
	s.inputs = append(s.inputs, sub)
	return nil
}
