package bus

import (
	"context"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

// Keep rendered skill instructions, image paths and the source of a side
// chat out of both the title prompt and the sidebar.
func titleText(m Message) string {
	if len(m.Parts) == 0 {
		return strings.TrimSpace(m.Text)
	}
	var text []string
	for _, p := range m.Parts {
		if p.Kind == core.PartText && strings.TrimSpace(p.Text) != "" {
			text = append(text, p.Text)
		}
	}
	return strings.TrimSpace(strings.Join(text, " "))
}

// Called only for the first message of an unnamed thread. Publishing the
// fallback in the original transaction keeps naming out of the send path.
func (b *Bus) nameThread(c *change, t *Thread, m Message) {
	text := titleText(m)
	first, _, multiline := strings.Cut(text, "\n")
	name := shorten(strings.Join(strings.Fields(first), " "), 56)
	if name == "" {
		name = t.Harness.DisplayName()
	}
	t.Name, t.AutoName = name, true
	generate, inst, id := b.cfg.Title, b.cfg.Instances[t.Instance], t.ID
	if generate == nil || inst.FirstLineTitle || m.From != User || t.Parent != "" ||
		text == "" || !multiline && utf8.RuneCountInString(text) <= 36 {
		return
	}
	cwd, prompt := t.Cwd, shorten(text, 2000)
	c.after = append(c.after, func() {
		// Bursts of new conversations can always use the first line.
		select {
		case b.titles <- struct{}{}:
		default:
			return
		}
		b.workers.Go(func() {
			defer func() { <-b.titles }()
			ctx, cancel := context.WithTimeout(b.ctx, 20*time.Second)
			defer cancel()
			title := strings.TrimSpace(generate(ctx, inst, cwd, prompt))
			title = strings.TrimSpace(strings.Trim(title, "“”\"`"))
			if ctx.Err() != nil || title == "" || utf8.RuneCountInString(title) > 56 || strings.IndexFunc(title, unicode.IsControl) >= 0 {
				return
			}
			b.apply(func(c *change) {
				now := c.thread(id)
				if now.AutoName && now.Name == name && !now.Archived && now.State != ledger.Stopped && !b.cfg.Instances[now.Instance].FirstLineTitle {
					now.Name = title
					c.put(now)
				}
			})
		})
	})
}
