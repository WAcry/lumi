package ledger

import (
	"fmt"
	"math/rand/v2"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

// go test ./internal/ledger -run '^$' -bench BenchmarkSearch -benchtime=100x -v
//
// 200,000 messages in 2,000 conversations of very different lengths. Words
// follow the usual distribution: a few are everywhere, most are rare.
func BenchmarkSearch(b *testing.B) {
	const count, conversations = 200_000, 2000
	check := func(err error) {
		b.Helper()
		if err != nil {
			b.Fatal(err)
		}
	}
	r := rand.New(rand.NewPCG(1, 2))
	latin := make([]string, 20_000)
	for i := range latin {
		for range 1 + i%4 + r.IntN(2) {
			latin[i] += string("bcdfghklmnprstvw"[r.IntN(16)]) + string("aeiou"[r.IntN(5)])
		}
	}
	name := func(i int) string { return latin[i] + strings.ToUpper(latin[i+1][:1]) + latin[i+1][1:] }
	words, chars := rand.NewZipf(r, 1.1, 4, uint64(len(latin)-2)), rand.NewZipf(r, 1.05, 8, 2999)
	busy := rand.NewZipf(r, 1.05, 40, conversations-1)
	han := func(n int) string { return string(rune(0x4e00 + n)) }

	db, err := Open(filepath.Join(b.TempDir(), "lumi.db"))
	check(err)
	defer db.Close()
	threads := make([]Candidate, conversations)
	base := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	for i := range threads {
		threads[i] = Candidate{ID: core.NewThreadID(), Name: latin[i] + " " + han(i) + han(i+1), Cwd: "/work/" + latin[i%50], Activity: base.Add(time.Duration(i) * time.Hour)}
	}
	start := time.Now()
	tx, err := db.Begin()
	check(err)
	defer tx.Rollback()
	stmt, err := tx.Prepare("INSERT INTO events VALUES(?,?,?)")
	check(err)
	seqs := make([]int64, conversations)
	var text strings.Builder
	for i := range count {
		text.Reset()
		for range 4 + r.IntN(16) {
			text.WriteString(latin[words.Uint64()] + " ")
		}
		for range 4 + r.IntN(24) {
			text.WriteString(han(int(chars.Uint64())))
		}
		if i%4 == 0 {
			text.WriteString(" src/" + name(int(words.Uint64())) + ".ts")
		}
		e := core.Event{Kind: core.EvMessage, At: base.Add(time.Duration(i) * time.Second), Text: text.String()}
		if i%3 == 0 {
			e.Kind, e.Origin = core.EvInput, core.OriginUser
		}
		n := busy.Uint64()
		seqs[n]++
		record := Record{Topic: "thread/" + string(threads[n].ID), Seq: seqs[n], Data: JSON(e)}
		_, err = stmt.Exec(record.Topic, record.Seq, string(record.Data))
		check(err)
		check(indexEvent(tx, record))
	}
	check(stmt.Close())
	check(tx.Commit())
	elapsed := time.Since(start)
	var size int64
	check(db.QueryRow("SELECT sum(length(block)) FROM search_data").Scan(&size))
	b.Logf("indexed %d messages in %s (%.0f/s), %d MB index", count, elapsed.Round(time.Second), count/elapsed.Seconds(), size>>20)

	var all []time.Duration
	run := func(name, query string, scope []Segment) {
		b.Run(name, func(b *testing.B) {
			var took []time.Duration
			var found int
			for b.Loop() {
				start := time.Now()
				if scope != nil {
					page, err := db.SearchThread(b.Context(), query, scope, 0, 0)
					check(err)
					found = page.Count
				} else {
					page, err := db.Search(b.Context(), query, threads, 0)
					check(err)
					found = len(page.Conversations)
				}
				took = append(took, time.Since(start))
			}
			all = append(all, took...)
			slices.Sort(took)
			b.ReportMetric(float64(took[len(took)*95/100].Microseconds())/1000, "p95-ms")
			b.ReportMetric(float64(found), "found")
		})
	}
	run("miss", "nonexistentterm", nil)
	run("word/rare", latin[5000], nil)
	run("word/usual", latin[200], nil)
	run("word/everywhere", latin[0], nil)
	run("prefix/2", latin[300][:2], nil)
	run("prefix/3", latin[300][:3], nil)
	run("identifier/tail", latin[201], nil)
	run("identifier/file", name(200)+".ts", nil)
	run("han/1", han(0), nil)
	run("han/2", han(20)+han(30), nil)
	run("han/near", han(40)+han(90)+han(70)+han(200), nil)
	run("han/apart", han(40)+han(41)+han(90)+han(91)+han(70)+han(71)+han(200)+han(201), nil)
	run("terms/rare", latin[3000]+" "+latin[2000], nil)
	run("terms/usual", latin[50]+" "+latin[80]+" "+han(60), nil)
	run("terms/everywhere", latin[0]+" "+latin[1]+" "+han(1), nil)
	run("terms/directory", latin[7]+" "+latin[900], nil)
	scope := []Segment{{Thread: threads[0].ID, Offset: 900, Through: seqs[0]}, {Thread: threads[1].ID, Through: 900}}
	run("thread", latin[3], scope)
	slices.Sort(all)
	b.Log(fmt.Sprintf("all queries: p50 %s, p95 %s, max %s", all[len(all)/2].Round(100*time.Microsecond),
		all[len(all)*95/100].Round(100*time.Microsecond), all[len(all)-1].Round(100*time.Microsecond)))
}
