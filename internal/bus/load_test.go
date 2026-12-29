package bus

import (
	"testing"
	"testing/synctest"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

func TestLoadWithoutInput(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User, "")
		done(s, "")
		synctest.Wait()
		r.restart()
		check(r.T, r.Load(id, "first"))
		synctest.Wait()
		check(r.T, r.Load(id, "again"))
		r.restart() // No interrupted-turn notice or synthetic wake on restart.
		<-r.adapter.Opened
		synctest.Wait()
		if len(r.adapter.Opened) != 0 || len(r.state.Pending) != 0 {
			r.Fatal("load created input")
		}
		check(r.T, r.Load(id, "resume"))
		s = r.ready(id)
		check(r.T, r.Load(id, "loaded"))
		r.quiet(s)
		if got := r.state.Threads[id]; got.State != ledger.Idle || !got.Loaded || got.Turn != 1 || len(r.adapter.Opened) != 0 {
			r.Fatal(got)
		}
		check(r.T, r.Stop(User, id, "", "stop"))
		if r.Load(id, "") == nil || r.Load("unknown", "") == nil {
			r.Fatal("invalid load")
		}
	})
}

func TestLoadRespectsTreeLimit(t *testing.T) {
	run(t, func(r *rig) {
		root, old, _ := r.begin(User, "")
		done(old, "")
		synctest.Wait()
		r.restart()
		var first ID
		for range concurrency {
			id := r.create(root, "")
			if first == "" {
				first = id
			}
		}
		synctest.Wait()
		check(r.T, r.Load(root, "queued"))
		synctest.Wait()
		if r.state.Threads[root].State != ledger.Queued || len(r.adapter.Opened) != concurrency {
			r.Fatal("load bypassed scheduler")
		}
		for range concurrency {
			<-r.adapter.Opened
		}
		check(r.T, r.Stop(User, first, "", ""))
		r.quiet(r.ready(root))
		if r.state.Threads[root].State != ledger.Idle {
			r.Fatal("load did not release slot")
		}
	})
}

func TestLoadDoesNotRetryFailedDelivery(t *testing.T) {
	run(t, func(r *rig) {
		id := r.create(User, "")
		s := r.ready(id)
		first := r.input(s)
		s.Emit(core.Event{Kind: core.EvExited, Error: "lost during submit"})
		synctest.Wait()
		check(r.T, r.Load(id, "inspect"))
		s = r.ready(id)
		r.quiet(s)
		if got := r.state.Threads[id]; got.State != ledger.Idle || !got.Loaded {
			r.Fatal(got)
		}
		r.send(User, id, "retry")
		if got := r.input(s); got.Markers[0] != first.Markers[0] {
			r.Fatal(got)
		}
	})
}
