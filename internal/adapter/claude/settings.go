package claude

import (
	"cmp"
	"context"
	"fmt"

	"github.com/WAcry/lumi/internal/core"
)

var modes = map[core.Permission]string{
	core.PermissionAsk: "default", core.PermissionEdits: "acceptEdits", core.PermissionAuto: "auto", core.PermissionFull: "bypassPermissions",
}

func permission(mode string) core.Permission {
	for preset, m := range modes {
		if m == mode {
			return preset
		}
	}
	return ""
}

func (s *session) settings(ctx context.Context) error {
	var r struct {
		Applied struct{ Model, Effort string }
	}
	if err := s.control(ctx, object{"subtype": "get_settings"}, &r); err != nil {
		return err
	}
	s.defaults = core.Settings{Model: r.Applied.Model, Effort: r.Applied.Effort, Permission: permission(s.init.Mode)}
	s.effective = s.defaults
	return s.configure(ctx, s.spec.Settings)
}

func (s *session) configure(ctx context.Context, next core.Settings) error {
	if next.Model != s.chosen.Model {
		var r struct{ Model string }
		if err := s.control(ctx, object{"subtype": "set_model", "model": cmp.Or(next.Model, s.defaults.Model)}, &r); err != nil {
			return err
		}
		s.chosen.Model = next.Model
		s.effective.Model = r.Model
	}
	if next.Effort != s.chosen.Effort {
		effort := cmp.Or(next.Effort, s.defaults.Effort)
		var level any
		if effort != "" {
			level = effort
		}
		if err := s.control(ctx, object{"subtype": "apply_flag_settings", "settings": object{"effortLevel": level}}, nil); err != nil {
			return err
		}
		s.chosen.Effort = next.Effort
		s.effective.Effort = effort
	}
	if next.Permission != s.chosen.Permission {
		mode := s.init.Mode
		if next.Permission != "" {
			mode = modes[next.Permission]
		}
		if mode == "" {
			return fmt.Errorf("%w: unknown permission %q", core.ErrRejected, next.Permission)
		}
		if err := s.control(ctx, object{"subtype": "set_permission_mode", "mode": mode}, nil); err != nil {
			return err
		}
		s.chosen.Permission = next.Permission
		s.effective.Permission = permission(mode)
	}
	return nil
}
