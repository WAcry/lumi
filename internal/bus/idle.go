package bus

import (
	"slices"
	"time"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

const backgroundSilence = 4 * time.Hour

// Run after delivery planning, under the same lock and in the same commit.
// The scheduler's single timer wakes for the earliest delivery or unload.
func (b *Bus) planIdle(c *change, next time.Time) time.Time {
	for id, l := range b.live {
		t := c.Threads[id]
		p := c.progress(l)
		if !t.Loaded || t.State != ledger.Idle || t.LoadRequested || t.Blocked ||
			len(t.Requests) != 0 || l.terminals != 0 || !p.ready || p.active ||
			p.checking || p.submitting || len(p.recover) != 0 || b.hasDelivery(c, t) {
			if !p.idleSince.IsZero() {
				c.edit(l).idleSince = time.Time{}
			}
			continue
		}
		silentAt := p.lastEvent.Add(backgroundSilence)
		var due time.Time
		work, _ := l.session.(core.BackgroundWork)
		if (p.nativeBusy || work != nil && work.Busy()) && c.now.Before(silentAt) {
			if !p.idleSince.IsZero() {
				c.edit(l).idleSince = time.Time{}
			}
			due = silentAt
		} else {
			since := p.idleSince
			if since.IsZero() {
				since = c.now
				c.edit(l).idleSince = since
			}
			due = since.Add(b.cfg.IdleUnload)
			if !due.After(c.now) {
				b.scheduleUnload(c, &t)
				c.Threads[id] = t
				c.record(id, core.Event{Kind: core.EvUnloaded})
				continue
			}
		}
		if next.IsZero() || due.Before(next) {
			next = due
		}
	}
	return next
}

func (b *Bus) hasDelivery(c *change, t Thread) bool {
	if slices.ContainsFunc(c.Pending, func(m Message) bool {
		return m.To == t.ID && m.State == ledger.Delivering
	}) {
		return true
	}
	// A batch waiting for debounce is runnable. Held input, a wake group
	// still waiting for replies and exhausted budgets can wait on disk.
	batch, _ := c.batch(t)
	return !t.RetryHeld && len(batch) > 0 &&
		(c.Pending[batch[0]].From == User || c.Threads[t.Root].Wakes < b.cfg.Budget)
}
