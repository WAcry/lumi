package codex

import (
	"cmp"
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

// Empty fields preserve both the harness defaults and earlier sticky overrides.
func overrides(params object, prev, next core.Settings) (core.Settings, error) {
	if next.Model != "" && next.Model != prev.Model {
		params["model"] = next.Model
		prev.Model = next.Model
	}
	if next.Effort != "" && next.Effort != prev.Effort {
		params["effort"] = next.Effort
		prev.Effort = next.Effort
	}
	if next.Permission != "" && next.Permission != prev.Permission {
		for _, p := range presets {
			if p.name == next.Permission {
				params["approvalPolicy"] = p.policy
				params["approvalsReviewer"] = p.reviewer
				params["permissions"] = p.profile
				prev.Permission = p.name
				return prev, nil
			}
		}
		return prev, fmt.Errorf("codex: unknown permission preset %q", next.Permission)
	}
	return prev, nil
}

func (s *session) changed(next core.Settings) {
	prev := s.spec.Settings
	if next.Model != prev.Model {
		s.effective.Model = next.Model
	}
	if next.Effort != prev.Effort {
		s.effective.Effort = next.Effort
	}
	if next.Permission != prev.Permission {
		s.effective.Permission = next.Permission
	}
	s.spec.Settings = next
}

// Do not turn unrelated native updates (such as service tier) into overrides.
func (s *session) updateSettings(next core.Settings) {
	prev := s.effective
	if prev == next {
		return
	}
	if next.Model != prev.Model {
		s.spec.Settings.Model = next.Model
	}
	if next.Permission != prev.Permission {
		s.spec.Settings.Permission = next.Permission
	}
	if next.Effort != prev.Effort {
		s.spec.Settings.Effort = next.Effort
	}
	s.effective = next
	s.emit(core.Event{Kind: core.EvSettings, Settings: &next})
}
