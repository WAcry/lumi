package codex

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"

	"github.com/WAcry/lumi/internal/core"
)

// rust-v0.180.0: utils/approval-presets/src/lib.rs and tui/src/app.rs
// (auto_review_mode). The TUI's preset named "auto" is Lumi's edits.
// Use the built-in profiles, never combine permissions with sandboxPolicy.
var presets = []struct {
	name                               core.Permission
	profile, sandbox, policy, reviewer string
}{
	{core.PermissionAsk, ":read-only", "readOnly", "on-request", "user"},
	{core.PermissionEdits, ":workspace", "workspaceWrite", "on-request", "user"},
	{core.PermissionAuto, ":workspace", "workspaceWrite", "on-request", "auto_review"},
	{core.PermissionFull, ":danger-full-access", "dangerFullAccess", "never", "user"},
}

func permission(sandbox string, policy json.RawMessage, reviewer string) core.Permission {
	var ask string
	if len(policy) > 0 && json.Unmarshal(policy, &ask) != nil {
		return ""
	}
	if reviewer == "guardian_subagent" {
		reviewer = "auto_review"
	}
	for _, p := range presets {
		if sandbox != p.sandbox && sandbox != p.profile {
			continue
		}
		if ask != "" && ask != p.policy {
			continue
		}
		if p.name != core.PermissionFull && cmp.Or(reviewer, "user") != p.reviewer {
			continue
		}
		return p.name
	}
	return ""
}

type nativeSettings struct {
	Model, ReasoningEffort, Effort, ApprovalsReviewer string
	ApprovalPolicy                                    json.RawMessage
	Sandbox, SandboxPolicy                            struct{ Type string }
}

func (n nativeSettings) settings() core.Settings {
	return core.Settings{Model: n.Model, Effort: cmp.Or(n.ReasoningEffort, n.Effort),
		Permission: permission(cmp.Or(n.Sandbox.Type, n.SandboxPolicy.Type), n.ApprovalPolicy, n.ApprovalsReviewer)}
}

// Omission preserves sticky turn overrides. Resume also restores permissions
// and, unless either model or effort is supplied, the saved model and effort.
func (s *session) overrides(ctx context.Context, params object, next core.Settings, opening bool) (core.Settings, error) {
	prev, actual := s.spec.Settings, s.effective
	if opening {
		prev = core.Settings{}
	}
	resume := opening && s.NativeID() != ""
	resetModel := next.Model == "" && (prev.Model != "" || resume && next.Effort == "")
	resetEffort := next.Effort == "" && (prev.Effort != "" || !opening && prev.Model != next.Model && actual.Effort != "")
	resetPermission := next.Permission == "" && (prev.Permission != "" || resume)
	var cfg configuration
	if resetModel || resetEffort || resetPermission {
		p := s.instance.proc
		var err error
		cfg, err = p.config(ctx, s.spec.Cwd)
		if err != nil {
			return actual, err
		}
		if resetModel && cfg.Model == "" || resetEffort && cfg.Effort == "" {
			// Unconfigured reasoning effort is a property of the target model.
			if !resetModel {
				cfg.Model = cmp.Or(next.Model, actual.Model)
			}
			var list core.Listing
			if err := p.models(ctx, cfg, &list); err != nil {
				return actual, err
			}
			for _, m := range list.Items {
				if m.Default {
					cfg.Model, cfg.Effort = m.Name, m.DefaultEffort
					break
				}
			}
		}
	}
	if resetModel || next.Model != prev.Model {
		actual.Model = cmp.Or(next.Model, cfg.Model)
		if actual.Model == "" {
			return actual, fmt.Errorf("codex: no default model")
		}
		params["model"] = actual.Model
	}
	if resetEffort || next.Effort != prev.Effort {
		actual.Effort = cmp.Or(next.Effort, cfg.Effort)
		if actual.Effort == "" {
			return actual, fmt.Errorf("codex: no default reasoning effort for %q", actual.Model)
		}
		params["effort"] = actual.Effort
	}
	if resetPermission {
		var err error
		actual.Permission, err = s.defaultPermission(ctx, params, cfg, resume)
		return actual, err
	}
	if next.Permission != prev.Permission {
		for _, p := range presets {
			if p.name == next.Permission {
				params["approvalPolicy"] = p.policy
				params["approvalsReviewer"] = p.reviewer
				params["permissions"] = p.profile
				actual.Permission = p.name
				return actual, nil
			}
		}
		return actual, fmt.Errorf("codex: unknown permission preset %q", next.Permission)
	}
	return actual, nil
}

func (s *session) defaultPermission(ctx context.Context, params object, cfg configuration, resume bool) (core.Permission, error) {
	if cfg.Reviewer != "" && len(cfg.Approval) > 0 && string(cfg.Approval) != "null" &&
		(cfg.Profile != "" || cfg.Sandbox == "read-only" || cfg.Sandbox == "danger-full-access") {
		params["approvalPolicy"] = cfg.Approval
		params["approvalsReviewer"] = cfg.Reviewer
		params["permissions"] = cmp.Or(cfg.Profile, ":"+cfg.Sandbox)
		return cfg.permission(), nil
	}
	// config/read omits implicit choices (project trust, platform and
	// reviewer). Ask Codex to resolve them without loading any MCP servers,
	// starting a turn or saving a rollout.
	probe := object{"ephemeral": true, "environments": []string{}, "isolatedDynamicTools": true,
		"baseInstructions": "", "developerInstructions": "", "config": object{"thread_unload_delay_secs": 0}}
	if s.spec.Cwd != "" {
		probe["cwd"] = s.spec.Cwd
	}
	var r struct {
		Thread, ActivePermissionProfile struct{ ID string }
		ApprovalPolicy, Sandbox         json.RawMessage
		ApprovalsReviewer               string
	}
	p := s.instance.proc
	if err := p.call(ctx, "thread/start", probe, &r); err != nil {
		return "", err
	}
	if err := p.call(ctx, "thread/unsubscribe", object{"threadId": r.Thread.ID}, nil); err != nil {
		return "", err
	}
	params["approvalPolicy"], params["approvalsReviewer"] = r.ApprovalPolicy, r.ApprovalsReviewer
	var sandbox struct{ Type string }
	if err := json.Unmarshal(r.Sandbox, &sandbox); err != nil {
		return "", err
	}
	if r.ActivePermissionProfile.ID != "" {
		params["permissions"] = r.ActivePermissionProfile.ID
	} else if resume {
		params["sandbox"] = cfg.Sandbox
	} else {
		params["sandboxPolicy"] = r.Sandbox
	}
	return permission(sandbox.Type, r.ApprovalPolicy, r.ApprovalsReviewer), nil
}

// Match the bus's EvSettings handling. A native change to an unselected
// field must not turn the next delivery's empty value into a reset.
func (s *session) updateSettings(next core.Settings) {
	prev := s.effective
	if prev == next {
		return
	}
	if s.spec.Settings.Model == prev.Model {
		s.spec.Settings.Model = next.Model
	}
	if s.spec.Settings.Permission == prev.Permission {
		s.spec.Settings.Permission = next.Permission
	}
	if s.spec.Settings.Effort == prev.Effort {
		s.spec.Settings.Effort = next.Effort
	}
	s.effective = next
	s.emit(core.Event{Kind: core.EvSettings, Settings: &next})
}
