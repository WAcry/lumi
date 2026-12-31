package ledger

import (
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

// go test ./internal/ledger -run '^$' -bench BenchmarkSearch -benchtime=30x -v
func BenchmarkSearch(b *testing.B) {
	const count = 200_000
	path := filepath.Join(b.TempDir(), "lumi.db")
	check := func(err error) {
		b.Helper()
		if err != nil {
			b.Fatal(err)
		}
	}
	seed, err := Open(path)
	check(err)
	db := seed.DB
	defer db.Close()
	start := time.Now()
	tx, err := db.Begin()
	check(err)
	defer tx.Rollback()
	stmt, err := tx.Prepare("INSERT INTO events VALUES(?,?,?)")
	check(err)
	var threads [100]core.ThreadID
	for i := range threads {
		threads[i] = core.NewThreadID()
	}
	base := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	for i := range count {
		e := core.Event{
			Kind: core.EvMessage, At: base.Add(time.Duration(i) * time.Second),
			Text: fmt.Sprintf("Message %d: the search index is ready for testing. 检查消息记录，搜索结果按时间排序。", i),
		}
		if i%3 == 0 {
			e.Kind, e.Origin = core.EvInput, core.OriginUser
		}
		record := Record{Topic: "thread/" + string(threads[i%len(threads)]), Seq: int64(i/len(threads) + 1), Data: JSON(e)}
		_, err = stmt.Exec(record.Topic, record.Seq, string(record.Data))
		check(err)
		check(indexEvent(tx, record))
	}
	check(stmt.Close())
	check(tx.Commit())
	elapsed := time.Since(start)
	b.Logf("wrote and indexed %d messages in %s (%.0f/s)", count, elapsed, count/elapsed.Seconds())
	for _, tc := range []struct {
		name, query string
		scope       []Segment
		want        int
	}{
		{"miss", "nonexistentterm", nil, 0},
		{"english", "search", nil, 30},
		{"chinese", "搜索", nil, 30},
		{"thread", "search", searchScope(threads[0]), 30},
		{"branch", "search", []Segment{{Thread: threads[0], Through: 5}, {Thread: threads[1], Through: 50}, {Thread: threads[2], Through: 1700}}, 30},
	} {
		b.Run(tc.name, func(b *testing.B) {
			for b.Loop() {
				page, err := seed.Search(b.Context(), tc.query, tc.scope, 0, 0)
				if err != nil || len(page.Hits) != tc.want {
					b.Fatal(err, len(page.Hits))
				}
			}
		})
	}
}
