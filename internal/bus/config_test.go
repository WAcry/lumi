package bus

import (
	"strings"
	"testing"
	"time"
)

func TestLiveBudget(t *testing.T) {
	run(t, func(r *rig) {
		id, parent, _ := r.begin(User)
		a, child, task := r.begin(id)
		budget := func(n int) {
			check(r.T, r.Reconfigure(func(c *Config, _ map[string]int) error { c.Budget = n; return nil }))
		}
		budget(1)
		done(parent, "")
		r.reply(a, id, task, "result")
		done(child, "result")
		time.Sleep(debounce)
		r.quiet(parent)
		if !r.state.Threads[id].Paused {
			r.Fatal("budget did not pause")
		}
		budget(2)
		if !strings.Contains(r.input(parent).Text, "result") || r.state.Threads[id].Paused {
			r.Fatal("budget did not resume")
		}
	})
}

func TestLiveIdleDeadline(t *testing.T) {
	run(t, func(r *rig) {
		set := func(d time.Duration) {
			check(r.T, r.Reconfigure(func(c *Config, _ map[string]int) error { c.IdleUnload = d; return nil }))
		}
		set(time.Minute)
		id, s, _ := r.begin(User)
		done(s, "")
		r.after(10*time.Second, id, true)
		set(0)
		r.after(time.Minute, id, true)
		set(2 * time.Minute)
		r.after(10*time.Second, id, true)
		set(12 * time.Second)
		r.after(time.Second, id, true)
		r.after(time.Second, id, false)
	})
}
