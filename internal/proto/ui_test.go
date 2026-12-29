package proto

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/WAcry/lumi/internal/adapter/fake"
	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

func TestStatusPublicInstances(t *testing.T) {
	s := setup(t)
	s.SetInstances(map[string]core.Instance{
		"claude": {Harness: core.HarnessClaude},
		"codex":  {Harness: core.HarnessCodex},
		"work": {Harness: fake.Harness, FakeTerminal: true, Name: "Work", Color: "#abcdef",
			Env: map[string]string{"TOKEN": "private"}, Args: []string{"private"}, Binary: "private", ConfigDir: "private"},
		"fake": {Harness: fake.Harness},
	}, "work")
	var status struct {
		Default   string
		Instances json.RawMessage
	}
	must(t, connect(t, s).Call("status", nil, &status))
	if status.Default != "work" || string(status.Instances) != `[{"id":"claude","harness":"claude","terminal":true},{"id":"codex","harness":"codex","terminal":true},{"id":"fake","harness":"fake","terminal":false},{"id":"work","harness":"fake","name":"Work","color":"#abcdef","terminal":true}]` {
		t.Fatal("unexpected instance metadata")
	}
}

func TestDraftAndDevicePreferences(t *testing.T) {
	s := setup(t)
	c := connect(t, s)
	var id core.ThreadID
	must(t, c.Call("thread.create", bus.Spawn{Task: "draft"}, &id))
	var got []core.Part
	must(t, c.CallID("get", "draft.get", CommandArgs{Thread: id}, &got))
	if got == nil || len(got) != 0 {
		t.Fatal("missing draft", got)
	}
	want := []core.Part{{Kind: core.PartText, Text: "unfinished"}, {Kind: core.PartThread, ID: "not-yet-valid"}}
	must(t, c.Call("draft.put", map[string]any{"thread": id, "parts": want}, nil))
	must(t, connect(t, s).CallID("get", "draft.get", CommandArgs{Thread: id}, &got))
	if !slices.Equal(got, want) {
		t.Fatal(got)
	}
	device := func(device, op, value string) string {
		t.Helper()
		conn := pipe(t, s)
		defer conn.Close()
		must(t, WriteFrame(conn, control(map[string]any{"t": "hello", "protocol": [2]int{1, 1}, "device": device})))
		_, err := ReadFrame(conn)
		must(t, err)
		must(t, WriteFrame(conn, control(Packet{T: "cmd", Op: "prefs." + op, ID: op, Args: ledger.JSON(map[string]any{"key": "layout", "value": []string{value}})})))
		f, err := ReadFrame(conn)
		must(t, err)
		var p Packet
		must(t, json.Unmarshal(f.Data, &p))
		if p.Error != nil {
			t.Fatal(p.Error)
		}
		return string(p.Result)
	}
	if device("a", "get", "") != "null" || device("a", "put", "one") != "true" || device("b", "put", "two") != "true" || device("a", "get", "") != `["one"]` || device("b", "get", "") != `["two"]` {
		t.Fatal("preferences crossed devices")
	}
	large := strings.Repeat("X", bus.MaxMessage)
	if c.Call("draft.put", map[string]any{"thread": id, "parts": []string{large}}, nil) == nil || c.Call("prefs.put", map[string]any{"key": "layout", "value": large}, nil) == nil {
		t.Fatal("accepted oversize value")
	}
	if c.Call("draft.get", CommandArgs{Thread: "missing"}, nil) == nil {
		t.Fatal("missing thread")
	}
}

func TestListUsesOnlyLoadedSession(t *testing.T) {
	s, start := sessions(t)
	session := start(nil)
	id := session.Spec.Thread
	calls := make(chan core.ListQuery, 3)
	s.List = func(ctx context.Context, q core.ListQuery) (core.Listing, error) {
		calls <- q
		return new(fake.Adapter).List(ctx, q)
	}
	c := connect(t, s)
	args := CommandArgs{Thread: id, Kinds: []core.CapabilityKind{core.CapTool}, Server: "demo"}
	list := func() (core.Listing, core.ListQuery) {
		var got core.Listing
		must(t, c.CallID("caps", "caps.list", args, &got))
		return got, <-calls
	}
	if got, q := list(); q.Session != session || q.Instance.ID != "fake" || len(got.Items) != 1 || got.Partial {
		t.Fatal(q, got)
	}
	must(t, c.Call("thread.stop", args, nil))
	if got, q := list(); q.Session != nil || !got.Partial || len(got.Items) != 0 {
		t.Fatal(q, got)
	}
	args = CommandArgs{Instance: "fake", Cwd: t.TempDir(), Kinds: []core.CapabilityKind{core.CapModel}}
	if got, q := list(); q.Session != nil || q.Cwd != args.Cwd || got.Partial || len(got.Items) != 2 {
		t.Fatal(q, got)
	}
	if x, err := s.DB.Command("caps"); err != nil || x != nil {
		t.Fatal("cached read", err)
	}
}

func TestUIWriteFailureStopsBus(t *testing.T) {
	s := setup(t)
	c := connect(t, s)
	_, err := s.DB.Exec("CREATE TRIGGER fail BEFORE INSERT ON prefs BEGIN SELECT RAISE(ABORT,'disk failure'); END")
	must(t, err)
	err = c.Call("prefs.put", map[string]any{"key": "layout", "value": 1}, nil)
	if err == nil || s.Bus.Err() == nil {
		t.Fatal("write failure did not stop the bus", err)
	}
}

func TestSearchFiles(t *testing.T) {
	s := setup(t)
	c := connect(t, s)
	dir := t.TempDir()
	must(t, os.Mkdir(filepath.Join(dir, "source"), 0700))
	write := func(name, data string) { must(t, os.WriteFile(filepath.Join(dir, name), []byte(data), 0600)) }
	write("source/目录.go", "")
	write("ignored.go", "")
	write(".gitignore", "ignored.go\n")
	deep := filepath.Join(dir, "a", "b", "c", "d", "e", "f", "g", "h")
	must(t, os.MkdirAll(deep, 0700))
	must(t, os.WriteFile(filepath.Join(deep, "deep.txt"), nil, 0600))
	search := func(query string, limit int) []fileEntry {
		var items []fileEntry
		must(t, c.CallID("search", "fs.search", CommandArgs{Cwd: dir, Query: query, Limit: limit}, &items))
		return items
	}
	if got := search("SC目g", 1); !slices.Equal(got, []fileEntry{{"source/目录.go", "file"}}) {
		t.Fatal(got)
	}
	if got := search("src", 1); !slices.Equal(got, []fileEntry{{"source", "directory"}}) {
		t.Fatal(got)
	}
	if got := search("deep", 5); len(got) != 0 {
		t.Fatal("walk exceeded depth limit", got)
	}
	write("new.txt", "")
	if got := search("new", 5); len(got) != 0 {
		t.Fatal("no cache", got)
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git unavailable")
	}
	for _, args := range [][]string{{"init", "-q"}, {"add", "source"}} {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatal(err, string(out))
		}
	}
	// An unmerged path has one index entry per stage.
	git := func(stdin string, args ...string) string {
		cmd := exec.Command("git", args...)
		cmd.Dir, cmd.Stdin = dir, strings.NewReader(stdin)
		out, err := cmd.Output()
		must(t, err)
		return strings.TrimSpace(string(out))
	}
	blob := git("x", "hash-object", "-w", "--stdin")
	git("100644 "+blob+" 1\tconflict.txt\n100644 "+blob+" 2\tconflict.txt\n100644 "+blob+" 3\tconflict.txt\n",
		"update-index", "--index-info")
	s.files.mu.Lock()
	clear(s.files.dirs)
	s.files.mu.Unlock()
	got := search("", 20)
	if n := len(slices.DeleteFunc(slices.Clone(got), func(e fileEntry) bool { return e.Path != "conflict.txt" })); n != 1 {
		t.Fatal("unmerged path listed", n, "times")
	}
	for _, e := range []fileEntry{{"source", "directory"}, {"new.txt", "file"}, {"source/目录.go", "file"}} {
		if !slices.Contains(got, e) {
			t.Fatal("missing", e, got)
		}
	}
	if slices.Contains(got, fileEntry{"ignored.go", "file"}) {
		t.Fatal("included ignored file")
	}
	if x, err := s.DB.Command("search"); err != nil || x != nil {
		t.Fatal("cached search", err)
	}
}

func TestSearchSupersedesOnlySameConnection(t *testing.T) {
	s := setup(t)
	dir := t.TempDir()
	c := connect(t, s)
	other := connect(t, s)
	func() {
		// Hold both cache readers until the first connection has accepted
		// its second search. A status call is the reader-loop barrier.
		s.files.mu.Lock()
		defer s.files.mu.Unlock()
		send := func(client *Client, id string) {
			must(t, client.send(control(Packet{T: "cmd", ID: id, Op: "fs.search", Args: ledger.JSON(CommandArgs{Cwd: dir})})))
		}
		send(c, "old")
		send(other, "independent")
		send(c, "latest")
		must(t, c.Call("status", nil, nil))
	}()
	for range 2 {
		p := next(t, c)
		if p.ID == "old" && (p.Error == nil || !strings.Contains(p.Error.Message, "canceled")) || p.ID == "latest" && !p.OK {
			t.Fatal(p)
		}
	}
	if p := next(t, other); p.ID != "independent" || !p.OK {
		t.Fatal(p)
	}
}
