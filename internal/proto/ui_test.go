package proto

import (
	"context"
	"encoding/json"
	"fmt"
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
		"work": {Harness: fake.Harness, Name: "Work", Color: "#abcdef",
			Env: map[string]string{"TOKEN": "private"}, Args: []string{"private"}, Binary: "private", ConfigDir: "private"},
		"fake": {Harness: fake.Harness},
	}, "work")
	var status struct {
		Default   string
		Instances json.RawMessage
	}
	must(t, connect(t, s).Call("status", nil, &status))
	if status.Default != "work" || string(status.Instances) != `[{"id":"claude","harness":"claude"},{"id":"codex","harness":"codex"},{"id":"fake","harness":"fake"},{"id":"work","harness":"fake","name":"Work","color":"#abcdef"}]` {
		t.Fatal("unexpected instance metadata")
	}
}

func deviceCommand(t *testing.T, s *Server, device, op, cmd string, args any) json.RawMessage {
	t.Helper()
	conn := pipe(t, s)
	defer conn.Close()
	must(t, WriteFrame(conn, control(map[string]any{"t": "hello", "protocol": [2]int{protocolVersion, protocolVersion}, "device": device})))
	_, err := ReadFrame(conn)
	must(t, err)
	must(t, WriteFrame(conn, control(Packet{T: "cmd", Op: op, ID: cmd, Args: ledger.JSON(args)})))
	f, err := ReadFrame(conn)
	must(t, err)
	var p Packet
	must(t, json.Unmarshal(f.Data, &p))
	if p.Error != nil {
		t.Fatal(p.Error)
	}
	return p.Result
}

func TestConcurrentDraftDevices(t *testing.T) {
	s := setup(t)
	c := connect(t, s)
	var thread core.ThreadID
	var status Status
	must(t, c.CallID("connection-status", "status", nil, &status))
	if status.Threads != 0 {
		t.Fatal(status)
	}
	must(t, c.Call("thread.create", bus.Spawn{Task: "shared"}, &thread))
	must(t, c.CallID("connection-status", "status", nil, &status))
	if status.Threads != 1 {
		t.Fatal("stale connection status", status)
	}
	put := func(device, cmd, version, text string) string {
		t.Helper()
		parts := []core.Part{}
		if text != "" {
			parts = append(parts, core.Part{Kind: core.PartText, Text: text})
		}
		var saved string
		result := deviceCommand(t, s, device, "draft.put", cmd, CommandArgs{Thread: thread, Version: version, Parts: ledger.JSON(parts)})
		must(t, json.Unmarshal(result, &saved))
		return saved
	}
	get := func(device string) string {
		t.Helper()
		var draft ledger.Draft
		must(t, json.Unmarshal(deviceCommand(t, s, device, "draft.get", "read", CommandArgs{Thread: thread}), &draft))
		return draft.Version
	}
	base := put("A", "start", "", "one")
	if base == "" || get("B") != base {
		t.Fatal("draft not shared with B")
	}
	b := put("B", "save-on-B", base, "B's edit")
	put("A", "clear-on-A", base, "")
	if get("B") != b || get("A") != b {
		t.Fatal("stale send erased another device's draft")
	}
	a := put("A", "save-on-A", base, "A's edit")
	if put("B", "save-on-B", base, "B's edit") != b || get("A") != a || get("B") != b || get("C") != a || a == b {
		t.Fatal("concurrent drafts did not survive reconnect and replay")
	}
	put("B", "clear-on-B", b, "")
	if get("A") != a || get("B") != a {
		t.Fatal("wrong version cleared")
	}
}

func TestDraftAndDevicePreferences(t *testing.T) {
	s := setup(t)
	c := connect(t, s)
	var id core.ThreadID
	must(t, c.Call("thread.create", bus.Spawn{Task: "draft"}, &id))
	var got struct {
		Version string
		Parts   []core.Part
	}
	must(t, c.CallID("get", "draft.get", CommandArgs{Thread: id}, &got))
	if got.Parts == nil || len(got.Parts) != 0 || got.Version != "" {
		t.Fatal("missing draft", got)
	}
	want := []core.Part{{Kind: core.PartText, Text: "unfinished"}, {Kind: core.PartThread, ID: "not-yet-valid"}}
	var version string
	must(t, c.Call("draft.put", map[string]any{"thread": id, "parts": want}, &version))
	must(t, connect(t, s).CallID("get", "draft.get", CommandArgs{Thread: id}, &got))
	if version == "" || got.Version != version || !slices.Equal(got.Parts, want) {
		t.Fatal(got)
	}
	device := func(device, op, value string) string {
		t.Helper()
		return string(deviceCommand(t, s, device, "prefs."+op, op, map[string]any{"key": "layout", "value": []string{value}}))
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
	calls := make(chan core.ListQuery, 3)
	s, start := sessionsWithList(t, func(ctx context.Context, q core.ListQuery) (core.Listing, error) {
		calls <- q
		return new(fake.Adapter).List(ctx, q)
	})
	session := start()
	id := session.Spec.Thread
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

func TestCapabilityPreviewsAndNamedDetailsStayWithinFrame(t *testing.T) {
	catalog := core.Listing{Partial: true}
	description := strings.Repeat("打开工具<>&\n", 100)
	for i := range 1800 {
		catalog.Items = append(catalog.Items, core.Capability{Kind: core.CapTool, Name: fmt.Sprint(i), Description: description})
	}
	s, _ := sessionsWithList(t, func(context.Context, core.ListQuery) (core.Listing, error) { return catalog, nil })
	c := connect(t, s)
	args := CommandArgs{Instance: "fake", Cwd: t.TempDir()}
	count, pages := 0, 0
	for {
		var page capabilityPage
		must(t, c.Call("caps.list", args, &page))
		pages++
		if !page.Partial || len(page.Items) == 0 {
			t.Fatal("missing preview page")
		}
		for _, item := range page.Items {
			if item.Name != fmt.Sprint(count) || !strings.HasSuffix(item.Description, "…") || strings.ContainsRune(item.Description, '�') {
				t.Fatalf("invalid item at %d: %+v", count, item)
			}
			count++
		}
		if page.Next == 0 {
			break
		}
		args.Offset = page.Next
	}
	if pages < 2 || count != len(catalog.Items) {
		t.Fatal(pages, count)
	}
	args.Offset, args.Name = 0, "1200"
	var details capabilityPage
	must(t, c.Call("caps.list", args, &details))
	if len(details.Items) != 1 || details.Items[0].Description != description {
		t.Fatal("expected intact cached description")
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
	n := 0
	for _, e := range got {
		if e.Path == "conflict.txt" {
			n++
		}
	}
	if n != 1 {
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

func TestMessageSearchSupersedesTheLast(t *testing.T) {
	s := setup(t)
	c := connect(t, s)
	// Queries wait for the only connection to the ledger.
	held, err := s.DB.Conn(t.Context())
	must(t, err)
	for _, id := range []string{"old", "latest"} {
		must(t, c.send(control(Packet{T: "cmd", ID: id, Op: "search", Args: ledger.JSON(CommandArgs{Query: id})})))
	}
	if p := next(t, c); p.ID != "old" || p.Error == nil || !strings.Contains(p.Error.Message, "canceled") {
		t.Fatal(p)
	}
	must(t, held.Close())
	if p := next(t, c); p.ID != "latest" || !p.OK {
		t.Fatal(p)
	}
}
