//go:build e2e

package claude

import (
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/WAcry/lumi/internal/core"
)

func TestCLIForkPinned(t *testing.T) {
	h := setup(t)
	var inherited, mixed atomic.Bool
	h.observe = func(body string) {
		if strings.Contains(body, "FORK_TIP") {
			inherited.Store(strings.Contains(body, "INHERIT_THIS"))
			mixed.Store(strings.Contains(body, "PARENT_ONLY"))
		}
	}
	h.open()
	send := func(text string) core.Event {
		h.submit(core.Input{Origin: core.OriginUser, Text: text, Settings: h.spec.Settings, Markers: []core.MessageID{core.NewMessageID()}})
		end := h.wait(core.EvTurnCompleted)
		if !filepath.IsAbs(h.Session.(*session).nativePath) || !strings.Contains(h.Session.(*session).nativePath, h.NativeID()) {
			t.Fatal("missing native transcript path")
		}
		if end.Outcome != core.OutcomeDone || end.ForkPoint == "" {
			t.Fatal(end)
		}
		return end
	}
	point := send("INHERIT_THIS")
	source := h.NativeID()
	send("PARENT_ONLY")
	h.close()
	h.spec.Fork = &core.NativeFork{Session: source, Point: point.ForkPoint}
	h.spec.Thread = core.NewThreadID()
	h.spec.StateDir = t.TempDir()
	h.spec.NativeID = ""
	h.open()
	send("FORK_TIP")
	branch := h.NativeID()
	if !inherited.Load() || mixed.Load() || branch == source {
		t.Fatalf("inherited=%v, leaked=%v, shared=%v", inherited.Load(), mixed.Load(), branch == source)
	}
	h.close()
	h.open()
	send("FORK_TIP_RESUMED")
	if !inherited.Load() || mixed.Load() || h.NativeID() != branch {
		t.Fatal("resumed wrong history")
	}
}
