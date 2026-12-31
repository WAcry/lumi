package codex

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"slices"

	"github.com/WAcry/lumi/internal/core"
)

func (*adapter) Title(ctx context.Context, spec core.SessionSpec, text string) (string, error) {
	model := spec.Instance.NamingModel()
	if spec.Instance.ModelDisabled(model) {
		return "", nil
	}
	// Isolate the short request from the shared instance dispatcher: waiting
	// for its turn must never block a real session or an approval.
	i := &instance{cfg: spec.Instance, env: spec.Env}
	p, err := i.launch(ctx)
	if err != nil {
		return "", err
	}
	defer p.close()
	cfg, err := p.configuration(ctx, spec.Cwd)
	if err != nil {
		return "", err
	}
	var models core.Listing
	if err := p.models(ctx, cfg, &models); err != nil {
		return "", err
	}
	// Leave the native default unset on the request. A configured model
	// must still be available, even when the client offers a replacement.
	selected := slices.IndexFunc(models.Items, func(m core.Capability) bool {
		return m.Name == model || model == "" && m.Default
	})
	if model != "" && selected < 0 {
		return "", nil
	}
	// An isolated thread takes exactly the supplied tools and instructions.
	// Disabling individual features still exposes model-provided Code Mode
	// declarations on clients which advertise them in additional_tools.
	config := object{"model_reasoning_summary": "none", "features.hooks": false}
	params := object{
		"config": config, "ephemeral": true, "isolatedDynamicTools": true, "threadSource": "thread_title",
		// Codex can repeat custom base instructions in the developer messages.
		"baseInstructions": "", "developerInstructions": core.TitleInstructions,
		"permissions": ":read-only", "approvalPolicy": "never", "environments": []string{},
		"runtimeWorkspaceRoots": []string{}, "selectedCapabilityRoots": []string{}, "dynamicTools": []string{},
	}
	if model != "" {
		params["model"] = model
	}
	if selected >= 0 && slices.Contains(models.Items[selected].Efforts, "low") {
		config["model_reasoning_effort"] = "low"
	}
	if spec.Cwd != "" {
		params["cwd"] = spec.Cwd
	}
	if cfg.Provider != "" {
		params["modelProvider"] = cfg.Provider
	}
	var opened struct {
		nativeSettings
		IsolatedDynamicTools bool
		Thread               struct{ ID string }
	}
	if err = p.call(ctx, "thread/start", params, &opened); err != nil {
		return "", err
	}
	if !opened.IsolatedDynamicTools {
		return "", errors.New("codex: no title isolation")
	}
	id := opened.Thread.ID
	if id == "" || cmp.Or(opened.Sandbox.Type, opened.SandboxPolicy.Type) != "readOnly" {
		return "", errors.New("codex: no read-only title session")
	}
	if opened.Model == "" || model != "" && opened.Model != model || spec.Instance.ModelDisabled(opened.Model) {
		return "", nil
	}
	var started struct{ Turn turn }
	err = p.call(ctx, "turn/start", object{
		"threadId": id, "environments": []string{}, "permissions": ":read-only", "runtimeWorkspaceRoots": []string{},
		"input": []object{{"type": "text", "text": text}},
	}, &started)
	if err != nil {
		return "", err
	}
	return p.titleResult(ctx, id, started.Turn.ID)
}

func (p *process) titleResult(ctx context.Context, id, turnID string) (string, error) {
	var result string
	for {
		var msg packet
		if len(p.queue) > 0 {
			msg, p.queue = p.queue[0], p.queue[1:]
		} else {
			select {
			case <-ctx.Done():
				return "", ctx.Err()
			case m, ok := <-p.wire:
				if !ok {
					return "", p.err
				}
				msg = m
			}
		}
		if msg.ID != nil && msg.Method != "" {
			return "", errors.New("codex: unexpected request while naming a conversation")
		}
		if msg.Method != "item/completed" && msg.Method != "turn/completed" {
			continue
		}
		var n notification
		if json.Unmarshal(msg.Params, &n) != nil || n.ThreadID != id {
			continue
		}
		if n.TurnID == turnID && n.Item.Type == "agentMessage" {
			result = n.Item.Text
		}
		if n.Turn.ID == turnID {
			if n.Turn.Status != "completed" {
				return "", errors.New("codex: title turn did not complete")
			}
			return result, nil
		}
	}
}
