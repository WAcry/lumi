package codex

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"reflect"

	"github.com/WAcry/lumi/internal/core"
)

// rust-v0.180.0: utils/approval-presets/src/lib.rs and tui/src/app.rs
// (auto_review_mode).
// Use the built-in profiles, never combine permissions with sandboxPolicy.
var presets = []struct {
	name             core.Permission
	profile, sandbox string
	policy           any
	reviewer         string
}{
	{core.PermissionAsk, ":read-only", "readOnly", "on-request", "user"},
	{core.PermissionEdits, ":workspace", "workspaceWrite", "on-request", "user"},
	{core.PermissionAuto, ":workspace", "workspaceWrite", "on-request", "auto_review"},
	// Keep app and browser elicitations interactive. "never" denies them
	// in Codex before Lumi can show the request.
	{core.PermissionFull, ":danger-full-access", "dangerFullAccess", object{"granular": object{
		"mcp_elicitations": true, "request_permissions": false, "rules": false,
		"sandbox_approval": false, "skill_approval": false,
	}}, "user"},
}

func permission(sandbox string, policy json.RawMessage, reviewer string) core.Permission {
	var ask any
	if json.Unmarshal(policy, &ask) != nil {
		return ""
	}
	if reviewer == "guardian_subagent" {
		reviewer = "auto_review"
	}
	for _, p := range presets {
		if sandbox != p.sandbox && sandbox != p.profile {
			continue
		}
		if !reflect.DeepEqual(ask, p.policy) {
			continue
		}
		if cmp.Or(reviewer, "user") != p.reviewer {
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

// Omission preserves sticky turn overrides. Resume can also restore them
// from the rollout, so resolve empty fields before rejoining the thread.
func (s *session) overrides(ctx context.Context, params object, next core.Settings, opening bool) (core.Settings, error) {
	prev, actual := s.spec.Settings, s.effective
	if opening {
		prev = core.Settings{}
	}
	resume := opening && s.NativeID() != ""
	resetModel := next.Model == "" && (resume || prev.Model != "")
	resetEffort := next.Effort == "" && (resume || prev.Effort != "" || !opening && prev.Model != next.Model && actual.Effort != "")
	resetPermission := next.Permission == "" && (resume || prev.Permission != "")
	var defaults threadDefaults
	if resetModel || resetEffort || resetPermission {
		model := next.Model
		if !resetModel {
			model = cmp.Or(model, actual.Model)
		}
		var err error
		defaults, err = s.probeDefaults(ctx, model)
		if err != nil {
			return actual, err
		}
	}
	if resetModel || next.Model != prev.Model {
		actual.Model = cmp.Or(next.Model, defaults.Model)
		params["model"] = actual.Model
	}
	if resetEffort || next.Effort != prev.Effort {
		actual.Effort = cmp.Or(next.Effort, defaults.ReasoningEffort)
		// A null probe effort means the model decides. Passing model on
		// resume already does that. On a loaded thread null keeps the old
		// override, so only this case needs the catalog's explicit value.
		if actual.Effort == "" && !resume {
			cfg := configuration{Model: defaults.Model, Provider: defaults.ModelProvider}
			var list core.Listing
			if err := s.instance.proc.models(ctx, cfg, &list); err != nil {
				return actual, err
			}
			for _, m := range list.Items {
				if m.Default {
					actual.Effort = m.DefaultEffort
					break
				}
			}
			if actual.Effort == "" {
				return actual, fmt.Errorf("codex: no default reasoning effort for %q", defaults.Model)
			}
		}
		if actual.Effort != "" {
			params["effort"] = actual.Effort
		}
	}
	if resetPermission {
		var sandbox struct{ Type string }
		if err := json.Unmarshal(defaults.Sandbox, &sandbox); err != nil {
			return actual, err
		}
		params["approvalPolicy"], params["approvalsReviewer"] = defaults.ApprovalPolicy, defaults.ApprovalsReviewer
		if defaults.ActivePermissionProfile.ID != "" {
			params["permissions"] = defaults.ActivePermissionProfile.ID
		} else if resume {
			// Resume accepts a mode, while a live update takes the full policy.
			params["sandbox"] = map[string]string{
				"readOnly":         "read-only",
				"workspaceWrite":   "workspace-write",
				"dangerFullAccess": "danger-full-access",
			}[sandbox.Type]
		} else {
			params["sandboxPolicy"] = defaults.Sandbox
		}
		actual.Permission = permission(sandbox.Type, defaults.ApprovalPolicy, defaults.ApprovalsReviewer)
	} else if next.Permission != "" && (next.Permission != prev.Permission || next.Permission != actual.Permission) {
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

type threadDefaults struct {
	Thread, ActivePermissionProfile                          struct{ ID string }
	Model, ModelProvider, ReasoningEffort, ApprovalsReviewer string
	ApprovalPolicy, Sandbox                                  json.RawMessage
}

// Let Codex resolve project and runtime defaults without starting a turn,
// opening MCP connections or saving a rollout.
func (s *session) probeDefaults(ctx context.Context, model string) (threadDefaults, error) {
	probe := object{"ephemeral": true, "environments": []string{}, "isolatedDynamicTools": true,
		"baseInstructions": "", "developerInstructions": "", "config": object{"thread_unload_delay_secs": 0}}
	if s.spec.Cwd != "" {
		probe["cwd"] = s.spec.Cwd
	}
	if model != "" {
		probe["model"] = model
	}
	var r threadDefaults
	p := s.instance.proc
	if err := p.call(ctx, "thread/start", probe, &r); err != nil {
		return r, err
	}
	return r, p.call(ctx, "thread/unsubscribe", object{"threadId": r.Thread.ID}, nil)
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
	// A native report describes the effective policy. Only an explicit
	// choice by the user can authorize automatic approvals.
	if s.spec.Settings.Effort == prev.Effort {
		s.spec.Settings.Effort = next.Effort
	}
	s.effective = next
	s.emit(core.Event{Kind: core.EvSettings, Settings: &next})
}
