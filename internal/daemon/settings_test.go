package daemon

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/WAcry/lumi/internal/adapter/fake"
	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
	"github.com/WAcry/lumi/internal/proto"
)

func TestInstanceNames(t *testing.T) {
	t.Setenv("LUMI_FAKE", "1")
	cfg := Config{Default: "claude", Budget: 30, Instances: []core.Instance{
		{ID: "claude", Harness: core.HarnessClaude, Color: "#112233"},
		{ID: "work", Harness: core.HarnessCodex},
	}}
	instances, err := cfg.instances(adapters())
	if err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string]string{"claude": "Claude Code", "codex": "Codex", "fake": "fake", "work": "work"} {
		if got := instances[id].Name; got != want {
			t.Errorf("%s name = %q, want %q", id, got, want)
		}
	}
}

func TestSettings(t *testing.T) {
	home := t.TempDir()
	t.Setenv("LUMI_FAKE", "1")
	db, err := ledger.Open(filepath.Join(home, "lumi.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s := proto.NewServer(db)
	reg := adapters()
	opened := make(chan *fake.Session, 2)
	reg[fake.Harness].(*fake.Adapter).Opened = opened
	instances, err := (Config{Default: "fake", Budget: 30}).instances(reg)
	if err != nil {
		t.Fatal(err)
	}
	s.Bus, err = bus.Open(db, bus.Config{Instances: instances, Default: "fake", List: capabilityLister(home, reg), Open: func(ctx context.Context, th bus.Thread) (core.Session, func(), error) {
		i, _ := s.Bus.Instance(th.Instance)
		session, err := reg[i.Harness].Open(ctx, core.SessionSpec{Instance: i, Thread: th.ID, Settings: th.Settings})
		return session, nil, err
	}})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Bus.Close()
	bindSettings(s, home, reg)
	connect := func() *proto.Client {
		a, b := net.Pipe()
		b.SetDeadline(time.Now().Add(10 * time.Second))
		go s.Handle(t.Context(), a)
		c, err := proto.Connect(b)
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	c := connect()
	defer c.Close()
	watch := connect()
	defer watch.Close()
	if _, err := watch.Index(); err != nil {
		t.Fatal(err)
	}
	var got settings
	get := func() {
		t.Helper()
		var data json.RawMessage
		if err := c.CallID("same", "config.get", nil, &data); err != nil {
			t.Fatal(err)
		}
		for _, key := range []string{`"private"`, `"env":`, `"args":`, `"binary":`} {
			if strings.Contains(string(data), key) {
				t.Fatal("private launch settings leaked")
			}
		}
		if err := json.Unmarshal(data, &got); err != nil {
			t.Fatal(err)
		}
	}
	set := func(patch string) {
		t.Helper()
		if err := c.Call("config.set", json.RawMessage(patch), &got); err != nil {
			t.Fatal(err)
		}
	}
	get()
	if len(got.Instances) != 3 || got.Home != home || got.Path != filepath.Join(home, "config.json") || got.Version != proto.Version {
		t.Fatal(got)
	}
	path := got.Path
	// External changes after startup must survive the next patch.
	if err := os.WriteFile(path, []byte(`{"default":"fake","archiveAfterDays":5,"custom":42,"instances":[{"id":"work","name":"Old","harness":"fake","env":{"EX":"private"},"args":["private"],"binary":"private","other":123}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	original, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	before, err := original.Stat()
	original.Close()
	if err != nil {
		t.Fatal(err)
	}
	set(`{"wakeBudget":1,"idleUnloadSeconds":45,"instance":{"id":"work","harness":"fake","name":"Work","color":"#abcdef","configDir":"test"}}`)
	after, _ := os.Stat(path)
	if os.SameFile(before, after) || runtime.GOOS != "windows" && after.Mode().Perm() != 0600 {
		t.Fatal("not a private atomic replacement")
	}
	get()
	if got.Budget != 1 || got.ArchiveAfterDays != 5 || got.IdleUnloadSeconds != 45 || got.Instances[3].ConfigDir != "test" || got.Instances[3].Builtin {
		t.Fatal(got)
	}
	frame, err := watch.Next()
	if err != nil {
		t.Fatal(err)
	}
	var p proto.Packet
	if json.Unmarshal(frame.Data, &p) != nil || p.T != "status" || p.Topic != "index" || !strings.Contains(string(p.Data), "#abcdef") || strings.Contains(string(p.Data), "private") {
		t.Fatal(string(frame.Data))
	}
	set(`{"instance":{"id":"claude","harness":"claude","name":"橙","color":"#d97a4a"}}`)
	if !got.Instances[0].Builtin || got.Instances[0].Name != "橙" {
		t.Fatal(got)
	}
	set(`{"instance":{"id":"work","harness":"fake","name":"Custom","color":"#112233","defaults":{"model":"echo-plus","effort":"high","permission":"edits"},"disabledModels":["echo"],"firstLineTitle":true,"titleModel":"custom-title"}}`)
	set(`{"instance":{"id":"work","harness":"fake","name":"Custom 2","color":"#112233"}}`)
	if i := got.Instances[3]; i.Defaults == nil || i.Defaults.Model != "echo-plus" || i.Defaults.Permission != core.PermissionEdits || i.Defaults.Effort != "high" ||
		len(i.DisabledModels) != 1 || i.DisabledModels[0] != "echo" || i.FirstLineTitle == nil || !*i.FirstLineTitle ||
		i.TitleModel == nil || *i.TitleModel != "custom-title" {
		t.Fatalf("instance options were lost: %+v", i)
	}
	set(`{"instance":{"id":"work","harness":"fake","name":"Custom 2","color":"#112233","titleModel":"","firstLineTitle":false}}`)
	get()
	if i := got.Instances[3]; i.TitleModel == nil || *i.TitleModel != "" || i.Defaults.Model != "echo-plus" || i.FirstLineTitle == nil || *i.FirstLineTitle {
		t.Fatalf("clearing the title model must restore following the instance: %+v", i)
	}
	add := `{"instance":{"harness":"fake","name":"Work","color":"#112233"}}`
	set(add)
	set(add)
	if got.Instances[4].ID != "work-2" || got.Instances[5].ID != "work-3" {
		t.Fatal(got)
	}
	set(`{"remove":"work-2","default":"work","archiveAfterDays":0,"idleUnloadSeconds":0,"wakeBudget":1000}`)
	if got.ArchiveAfterDays != 0 || got.IdleUnloadSeconds != 0 || got.Budget != 1000 || len(got.Instances) != 5 {
		t.Fatal(got)
	}
	var thread core.ThreadID
	if err := c.Call("thread.create", bus.Spawn{Task: "test"}, &thread); err != nil {
		t.Fatal(err)
	}
	get()
	if got.Instances[3].Threads != 1 {
		t.Fatal(got)
	}
	// The desktop's instance edits must also govern the model options
	// visible to an agent on that machine.
	catalog, err := s.Bus.Models(t.Context(), thread, bus.ModelQuery{Harness: "work"})
	if err != nil || catalog.DefaultHarness != "work" || len(catalog.Harnesses) != 1 {
		t.Fatal(catalog, err)
	}
	work := catalog.Harnesses[0]
	if work.Name != "Custom 2" || work.Defaults == nil || work.Defaults.Model != "echo-plus" || work.Defaults.Effort != "high" ||
		len(work.Models) != 1 || work.Models[0].Model != "echo-plus" {
		t.Fatalf("delegation catalog ignored instance settings: %+v", work)
	}
	if err := c.Call("config.set", map[string]string{"remove": "work"}, nil); err == nil || !strings.Contains(err.Error(), "还有 1 个会话在用这个实例，不能删除") {
		t.Fatal(err)
	}
	f, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"custom": 42`, `"EX": "private"`, `"binary": "private"`, `"args": [`, `"other": 123`, `"id": "claude"`} {
		if !strings.Contains(string(f), want) {
			t.Fatal(want, string(f))
		}
	}
	for _, bad := range []string{
		`{"instance":{"id":"work","harness":"fake","name":"custom","color":"#112233","titleModel":"Echo"}}`,
		`{"instance":{"id":"work","harness":"fake","name":"custom","color":"#112233","titleModel":"bad\nmodel"}}`,
		`{"instance":{"id":"work","harness":"fake","name":"custom","color":"#112233","defaults":{"model":"echo"}}}`,
		`{"instance":{"harness":"fake","name":"bad","color":"#112233","defaults":{"permission":"unrecognized"}}}`,
		`{"default":"missing"}`, `{"wakeBudget":0}`, `{"wakeBudget":1001}`, `{"archiveAfterDays":-1}`, `{"idleUnloadSeconds":-1}`, `{"remove":"claude"}`,
		`{"instance":{"harness":"bad","name":"bad","color":"#112233"}}`, `{"instance":{"harness":"fake","name":"bad","color":"#abc"}}`,
		`{"instance":{"harness":"fake","name":"bad","color":"#112233","args":[]}}`, `{"env":{}}`,
	} {
		if err := c.Call("config.set", json.RawMessage(bad), nil); err == nil {
			t.Fatal(bad)
		}
	}
	if end, _ := os.ReadFile(path); string(end) != string(f) {
		t.Fatal("invalid patch changed disk")
	}
	next := func() *fake.Session {
		t.Helper()
		select {
		case session := <-opened:
			return session
		case <-time.After(5 * time.Second):
			t.Fatal("session did not open")
			return nil
		}
	}
	first := next()
	set(`{"instance":{"id":"work","harness":"fake","name":"Work","color":"#112233","configDir":"second"}}`)
	if err := c.Call("thread.create", bus.Spawn{Task: "second"}, nil); err != nil {
		t.Fatal(err)
	}
	second := next()
	if first.Spec.Instance.ConfigDir != "test" || second.Spec.Instance.ConfigDir != "second" || first.Spec.Settings.Model != "echo-plus" || first.Spec.Settings.Effort != "high" || first.Spec.Settings.Permission != core.PermissionEdits {
		t.Fatal("an instance edit must only affect subsequently opened sessions")
	}
	t.Setenv("LUMI_FAKE", "0")
	if _, err := (Config{Default: "claude", Budget: 30, Instances: []core.Instance{{ID: "test", Harness: "fake"}}}).instances(adapters()); err == nil {
		t.Fatal("fake disabled")
	}
}
