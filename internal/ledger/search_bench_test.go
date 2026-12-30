package ledger

import (
	"database/sql"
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
	_, err = db.Exec("DROP TABLE search")
	check(err)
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
		_, err = stmt.Exec("thread/"+string(threads[i%len(threads)]), i/len(threads)+1, string(JSON(e)))
		check(err)
	}
	check(stmt.Close())
	check(tx.Commit())
	size := func(db *sql.DB) int64 {
		var n int64
		check(db.QueryRow("SELECT page_count*page_size FROM pragma_page_count,pragma_page_size").Scan(&n))
		return n
	}
	before := size(db)
	check(db.Close())
	start := time.Now()
	d, err := Open(path)
	check(err)
	elapsed := time.Since(start)
	defer d.Close()
	after := size(d.DB)
	b.Logf("%d messages in %s (%.0f/s), database %d -> %d bytes (+%d)", count, elapsed, count/elapsed.Seconds(), before, after, after-before)
	for _, tc := range []struct {
		name, query string
		thread      core.ThreadID
		want        int
	}{
		{"miss", "nonexistentterm", "", 0},
		{"english", "search", "", 30},
		{"chinese", "搜索", "", 30},
		{"thread", "search", threads[0], 30},
	} {
		b.Run(tc.name, func(b *testing.B) {
			for b.Loop() {
				page, err := d.Search(b.Context(), tc.query, tc.thread, 0, 0)
				if err != nil || len(page.Hits) != tc.want {
					b.Fatal(err, len(page.Hits))
				}
			}
		})
	}
}
