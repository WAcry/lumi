//go:build e2e

package codex

import (
	"context"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

func TestCLIForkPinned(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	var inherited, mixed atomic.Bool
	spec, _, _ := responsesStub(t, func(n int, body string) object {
		if strings.Contains(body, "FORK_TIP") {
			inherited.Store(strings.Contains(body, "INHERIT_THIS"))
			mixed.Store(strings.Contains(body, "PARENT_ONLY"))
		}
		return object{"type": "message", "id": fmt.Sprintf("answer%d", n), "role": "assistant", "content": []object{{"type": "output_text", "text": "OK"}}}
	})
	a := New()
	parent := openSession(t, ctx, a, spec)
	send := func(s *session, text string) core.Event {
		submit(t, ctx, s, core.OriginUser, text, false)
		end := expect(t, ctx, s, core.EvTurnCompleted)
		if end.Outcome != core.OutcomeDone || end.ForkPoint == "" {
			t.Fatal(end)
		}
		return end
	}
	point := send(parent, "INHERIT_THIS")
	send(parent, "PARENT_ONLY")
	spec.Fork = &core.NativeFork{Session: parent.NativeID(), Point: point.ForkPoint}
	spec.Thread = core.NewThreadID()
	spec.StateDir = t.TempDir()
	branch := openSession(t, ctx, a, spec)
	send(branch, "FORK_TIP")
	if !inherited.Load() || mixed.Load() || branch.NativeID() == parent.NativeID() {
		t.Fatalf("inherited=%v, leaked=%v, shared=%v", inherited.Load(), mixed.Load(), branch.NativeID() == parent.NativeID())
	}
	spec.NativeID = branch.NativeID()
	if err := branch.Close(ctx); err != nil {
		t.Fatal(err)
	}
	reopened := openSession(t, ctx, a, spec)
	send(reopened, "FORK_TIP_RESUMED")
	if !inherited.Load() || mixed.Load() || reopened.NativeID() != spec.NativeID {
		t.Fatal("resumed wrong history")
	}
}
