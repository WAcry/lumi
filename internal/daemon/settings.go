package daemon

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
	"github.com/WAcry/lumi/internal/proto"
)

var hexColor = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)

func (cfg Config) instances(registry map[core.Harness]core.Adapter) (map[string]core.Instance, error) {
	instances := make(map[string]core.Instance)
	for h := range registry {
		instances[string(h)] = core.Instance{ID: string(h), Harness: h, Name: h.DisplayName()}
	}
	for _, i := range cfg.Instances {
		if i.ID == "" || registry[i.Harness] == nil || i.Color != "" && !hexColor.MatchString(i.Color) {
			return nil, fmt.Errorf("invalid instance %q (%s)", i.ID, i.Harness)
		}
		if err := i.ValidateDefaults(); err != nil {
			return nil, fmt.Errorf("%s: %w", i.ID, err)
		}
		i.Name = cmp.Or(i.Name, instances[i.ID].Name, i.ID)
		instances[i.ID] = i
	}
	if _, ok := instances[cfg.Default]; !ok {
		return nil, errors.New("默认实例不存在")
	}
	if cfg.Budget < 1 || cfg.Budget > 1000 {
		return nil, errors.New("自动唤醒上限应为 1–1000")
	}
	if cfg.ArchiveAfterDays < 0 {
		return nil, errors.New("自动归档天数不能为负数")
	}
	return instances, nil
}

// This allowlist is also used for decoding instance edits. Launch options
// never cross the protocol boundary in either direction.
type publicInstance struct {
	ID             string         `json:"id"`
	Harness        core.Harness   `json:"harness"`
	Name           string         `json:"name"`
	Color          string         `json:"color"`
	ConfigDir      string         `json:"configDir"`
	Defaults       *core.Settings `json:"defaults,omitempty"`
	DisabledModels []string       `json:"disabledModels,omitempty"`
	FirstLineTitle *bool          `json:"firstLineTitle,omitempty"`
	TitleModel     *string        `json:"titleModel,omitempty"`
}
type instanceInfo struct {
	publicInstance
	Builtin bool `json:"builtin"`
	Threads int  `json:"threads"`
}
type settings struct {
	Home              string         `json:"home"`
	Path              string         `json:"path"`
	Version           string         `json:"version"`
	Default           string         `json:"default"`
	Budget            int            `json:"wakeBudget"`
	ArchiveAfterDays  int            `json:"archiveAfterDays"`
	IdleUnloadSeconds int            `json:"idleUnloadSeconds"`
	Instances         []instanceInfo `json:"instances"`
}

func bindSettings(s *proto.Server, home string, registry map[core.Harness]core.Adapter) {
	path := filepath.Join(home, "config.json")
	builtin := func(id string) bool { return registry[core.Harness(id)] != nil }
	view := func(cfg bus.Config, counts map[string]int) settings {
		out := settings{Home: home, Path: path, Version: proto.Version, Default: cfg.Default,
			Budget: cfg.Budget, ArchiveAfterDays: cfg.ArchiveAfterDays, IdleUnloadSeconds: int(cfg.IdleUnload / time.Second)}
		for _, id := range slices.Sorted(maps.Keys(cfg.Instances)) {
			i := cfg.Instances[id]
			out.Instances = append(out.Instances, instanceInfo{
				publicInstance: publicInstance{
					ID: id, Harness: i.Harness, Name: i.Name, Color: i.Color, ConfigDir: i.ConfigDir,
					Defaults: &i.Defaults, DisabledModels: i.DisabledModels,
					FirstLineTitle: &i.FirstLineTitle, TitleModel: &i.TitleModel,
				},
				Builtin: builtin(id), Threads: counts[id],
			})
		}
		return out
	}
	s.ConfigGet = func() any { return view(s.Bus.Configuration()) }
	s.ConfigSet = func(raw json.RawMessage) (any, error) {
		var result settings
		err := s.Bus.Reconfigure(func(current *bus.Config, counts map[string]int) error {
			data, err := os.ReadFile(path)
			if errors.Is(err, os.ErrNotExist) {
				data = []byte("{}")
			} else if err != nil {
				return err
			}
			data, err = patchConfig(data, raw, counts, builtin)
			if err != nil {
				return err
			}
			cfg, err := decodeConfig(data)
			if err != nil {
				return err
			}
			instances, err := cfg.instances(registry)
			if err != nil {
				return err
			}
			for id, n := range counts {
				if _, ok := instances[id]; !ok {
					return fmt.Errorf("还有 %d 个线程在用这个实例，不能删除", n)
				}
			}
			// Hand-edited launch options are picked up at the next restart.
			for id, i := range instances {
				if old, ok := current.Instances[id]; ok {
					i.Binary, i.Args, i.Env = old.Binary, old.Args, old.Env
					instances[id] = i
				}
			}
			if err := replaceConfig(path, data); err != nil {
				return err
			}
			current.Instances, current.Default = instances, cfg.Default
			current.Budget, current.ArchiveAfterDays = cfg.Budget, cfg.ArchiveAfterDays
			current.IdleUnload = time.Duration(cfg.IdleUnloadSeconds) * time.Second
			result = view(*current, counts)
			s.SetInstances(instances, cfg.Default)
			return nil
		})
		return result, err
	}
}

type object = map[string]json.RawMessage

func patchConfig(data, raw []byte, counts map[string]int, builtin func(string) bool) ([]byte, error) {
	var doc, patch object
	if err := json.Unmarshal(data, &doc); err != nil || doc == nil {
		return nil, errors.New("config.json 格式错误")
	}
	if err := json.Unmarshal(raw, &patch); err != nil || len(patch) == 0 {
		return nil, errors.New("invalid config patch")
	}
	for key, value := range patch {
		if bytes.Equal(value, []byte("null")) {
			return nil, fmt.Errorf("invalid %s", key)
		}
		switch key {
		case "default", "wakeBudget", "archiveAfterDays", "idleUnloadSeconds":
			doc[key] = value
		case "instance", "remove":
		default:
			return nil, fmt.Errorf("unknown config field %q", key)
		}
	}
	if patch["instance"] != nil || patch["remove"] != nil {
		var rows []object
		if doc["instances"] != nil {
			if err := json.Unmarshal(doc["instances"], &rows); err != nil {
				return nil, err
			}
		}
		ids := make(map[string]int)
		for n, row := range rows {
			var id string
			if json.Unmarshal(row["id"], &id) != nil || id == "" {
				return nil, errors.New("invalid instance id")
			}
			if _, exists := ids[id]; exists {
				return nil, errors.New("duplicate instance id")
			}
			ids[id] = n
		}
		if v := patch["instance"]; v != nil {
			var i publicInstance
			d := json.NewDecoder(bytes.NewReader(v))
			d.DisallowUnknownFields()
			if err := d.Decode(&i); err != nil {
				return nil, err
			}
			i.Name = strings.TrimSpace(i.Name)
			if i.Name == "" {
				return nil, errors.New("名称不能为空")
			}
			if !hexColor.MatchString(i.Color) {
				return nil, errors.New("invalid instance color")
			}
			if i.ID == "" {
				base := strings.Join(strings.FieldsFunc(strings.ToLower(i.Name), func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) }), "-")
				base = cmp.Or(base, string(i.Harness))
				i.ID = base
				for n := 2; ; n++ {
					if _, used := ids[i.ID]; !used && !builtin(i.ID) && counts[i.ID] == 0 {
						break
					}
					i.ID = fmt.Sprintf("%s-%d", base, n)
				}
			} else if _, ok := ids[i.ID]; !ok && !builtin(i.ID) {
				return nil, errors.New("unknown instance")
			}
			n, ok := ids[i.ID]
			if !ok {
				n = len(rows)
				rows = append(rows, object{})
			}
			row := rows[n]
			row["id"], row["harness"] = ledger.JSON(i.ID), ledger.JSON(i.Harness)
			row["name"], row["color"] = ledger.JSON(i.Name), ledger.JSON(i.Color)
			// Model-only edits must not reset a saved account path.
			var fields object
			if err := json.Unmarshal(v, &fields); err != nil {
				return nil, err
			}
			if fields["configDir"] != nil {
				row["configDir"] = ledger.JSON(i.ConfigDir)
			}
			if i.Defaults != nil {
				row["defaults"] = ledger.JSON(*i.Defaults)
			}
			if i.DisabledModels != nil {
				row["disabledModels"] = ledger.JSON(i.DisabledModels)
			}
			if i.TitleModel != nil {
				if *i.TitleModel == "" {
					delete(row, "titleModel")
				} else {
					row["titleModel"] = ledger.JSON(*i.TitleModel)
				}
			}
			if i.FirstLineTitle != nil {
				row["firstLineTitle"] = ledger.JSON(*i.FirstLineTitle)
			}
		}
		if v := patch["remove"]; v != nil {
			var id string
			if json.Unmarshal(v, &id) != nil || id == "" {
				return nil, errors.New("invalid instance id")
			}
			if builtin(id) {
				return nil, errors.New("不能删除内置实例")
			}
			n, ok := ids[id]
			if !ok {
				return nil, errors.New("unknown instance")
			}
			if counts[id] > 0 {
				return nil, fmt.Errorf("还有 %d 个线程在用这个实例，不能删除", counts[id])
			}
			rows = slices.Delete(rows, n, n+1)
		}
		doc["instances"] = ledger.JSON(rows)
	}
	return json.MarshalIndent(doc, "", "  ")
}

func replaceConfig(path string, data []byte) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".config-*") // 0600
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(append(data, '\n'))
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}
