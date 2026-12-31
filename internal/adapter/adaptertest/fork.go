//go:build e2e

package adaptertest

import (
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
)

// Record only the test inputs actually present in the request to the model.
// The client can also issue title-generation requests in the background.
type ForkProbe struct {
	last atomic.Value
}

var forkMarker = regexp.MustCompile(`LUMI_TRACE_[A-Z]+`)

func (p *ForkProbe) Observe(body string) {
	if inputs := forkMarker.FindAllString(body, -1); len(inputs) > 0 && !strings.Contains(body, "Write the title") {
		p.last.Store(inputs)
	}
}

// Verify that thread_read and the installed CLI agree through two forks,
// later writes on both sources, a daemon restart and a first-message edit.
func (p *ForkProbe) Check(t *testing.T, a core.Adapter, spec core.SessionSpec) {
	t.Helper()
	h := Start(t, a, spec, "LUMI_TRACE_START")
	root := h.Idle(1).NativeID()
	point, err := h.db.ForkAt(h.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	h.Say("LUMI_TRACE_PRIVATE")
	h.Idle(2)

	fork := func(seq int64, mode string) core.ThreadID {
		t.Helper()
		id, err := h.Fork(h.ID, seq, mode, "")
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	send := func(turn int, want ...string) string {
		t.Helper()
		h.Say(want[len(want)-1])
		id := h.Idle(turn).NativeID()
		th, _, err := h.Lookup(h.ID)
		if err != nil || id == "" || !filepath.IsAbs(th.NativePath) || !strings.Contains(th.NativePath, id) {
			t.Fatalf("missing native transcript for %q: %s (%v)", id, th.NativePath, err)
		}
		got, _ := p.last.Load().([]string)
		if !slices.Equal(got, want) {
			t.Fatalf("model received %v, want %v", got, want)
		}
		text, err := h.Read(bus.Read{Thread: h.ID, Limit: len(want)})
		_, history, _ := strings.Cut(text, "\n") // the title can repeat the first prompt
		if err != nil || strings.Contains(history, "Earlier history available.") || !slices.Equal(forkMarker.FindAllString(history, -1), want) {
			t.Fatalf("thread_read disagrees with model: %q (%v)", text, err)
		}
		return id
	}

	h.ID = fork(point.Through, "branch")
	branch := send(1, "LUMI_TRACE_START", "LUMI_TRACE_BRANCH")
	side := fork(0, "side")
	h.Say("LUMI_TRACE_LATER")
	h.Idle(2)
	h.ID = side
	chat := send(1, "LUMI_TRACE_START", "LUMI_TRACE_BRANCH", "LUMI_TRACE_CHAT")
	if branch == root || chat == root || chat == branch {
		t.Fatal("fork shared a native session with a source")
	}
	h.Restart(a)
	if send(2, "LUMI_TRACE_START", "LUMI_TRACE_BRANCH", "LUMI_TRACE_CHAT", "LUMI_TRACE_RESUMED") != chat {
		t.Fatal("side chat reopened in a different session")
	}
	for i, e := range h.History() {
		if e.Kind == core.EvInput {
			h.ID = fork(int64(i+1), "edit")
			if send(1, "LUMI_TRACE_START", "LUMI_TRACE_BRANCH", "LUMI_TRACE_REVISED") == chat {
				t.Fatal("revision overwrote the original chat")
			}
			return
		}
	}
	t.Fatal("missing side chat input")
}
