package ledger

import (
	"cmp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

func cjk(r rune) bool {
	return r >= 0x1100 && unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul)
}

// A piece is a CJK character, a word, or one word inside an identifier like
// threadStore. It matches alone or with the rest of its identifier.
type piece struct {
	at, end int    // bytes in the source
	char    int    // characters before it
	text    string // in lower case, without accents
	rest    string // from here to the end of the identifier
	last    bool   // of its identifier
	cjk     bool
}

func fold(s string) string {
	s = strings.ToLower(s)
	if strings.IndexFunc(s, func(r rune) bool { return r >= utf8.RuneSelf }) < 0 {
		return s
	}
	return strings.Map(func(r rune) rune {
		if unicode.IsMark(r) {
			return -1
		}
		return r
	}, norm.NFD.String(s))
}

// Longer words are hashes and encoded data, not identifiers.
const maxIdentifier = 64

func pieces(text string) []piece {
	var out []piece
	first := 0 // the current word's first piece
	var before, prev rune
	finish := func(end int) {
		word := out[first:]
		if len(word) > 1 && end-word[0].at > maxIdentifier {
			word = word[:1]
			out = out[:first+1]
		}
		rest := ""
		for i := len(word) - 1; i >= 0; i-- {
			p := &word[i]
			p.end, p.last = end, i == len(word)-1
			if !p.last {
				p.end = word[i+1].at
			}
			p.text = fold(text[p.at:p.end])
			rest = p.text + rest
			p.rest = rest
		}
		first, before, prev = len(out), 0, 0
	}
	char := 0
	for i, r := range text {
		switch {
		case cjk(r):
			finish(i)
			s := string(r)
			out = append(out, piece{i, i + len(s), char, s, s, true, true})
			first = len(out)
		case !unicode.In(r, unicode.L, unicode.N, unicode.M, unicode.Co):
			finish(i)
		default:
			if prev == 0 || unicode.IsUpper(r) && !unicode.IsUpper(prev) {
				out = append(out, piece{at: i, char: char})
			} else if unicode.IsLower(r) && unicode.IsUpper(prev) && unicode.IsUpper(before) {
				// The second word of HTTPServer starts at the S.
				out = append(out, piece{at: i - utf8.RuneLen(prev), char: char - 1})
			}
			before, prev = prev, r
		}
		char++
	}
	finish(len(text))
	return out
}

// A token that nobody types, so that no phrase runs from one identifier into
// the next.
const apart = "\ue000 "

// SQLite turns each run of letters into one token. Space out CJK, and put
// the words and tails of identifiers in a second column.
func searchColumns(text string) (body, parts string) {
	var b, p strings.Builder
	all := pieces(text)
	start := 0
	for i, t := range all {
		if t.cjk {
			b.WriteString(text[start:t.at] + " " + t.text + " ")
			start = t.end
		}
		if t.last || i > 0 && !all[i-1].last {
			continue
		}
		j := i
		for ; !all[j].last; j++ {
			p.WriteString(all[j].text + " ")
		}
		p.WriteString(all[j].text + " ")
		// Keep what follows, so store.ts finds threadStore.ts.
		for k := j + 1; k < len(all) && k <= j+4 &&
			!strings.ContainsFunc(text[all[k-1].end:all[k].at], unicode.IsSpace); k++ {
			if all[k-1].last {
				p.WriteString(all[k].rest + " ")
			}
		}
		p.WriteString(apart)
		for k := i + 1; k < j; k++ {
			p.WriteString(all[k].rest + " " + apart)
		}
	}
	b.WriteString(text[start:])
	return b.String(), p.String()
}

func wordsOf(p []piece) (words []string) {
	for i := range p {
		if i == 0 || p[i-1].last {
			words = append(words, p[i].rest)
		}
	}
	return words
}

// A term is what was typed between two spaces.
type term struct {
	path  string // as typed, for directories
	words []string
	open  bool // its last word may continue
	near  int  // the widest gap between its characters, zero for none
}

// beginning is enough to identify a long paste. The index looks for an
// unfinished word as well.
func beginning(query string) string {
	const limit = 300
	n := 0
	for i := range query {
		if n++; n > limit {
			query = query[:i]
			break
		}
	}
	fields := strings.Fields(query)
	return strings.Join(fields[:min(len(fields), 16)], " ")
}

func searchTerms(query string) []term {
	var terms []term
	for _, field := range strings.Fields(query) {
		t := term{path: directory(field)}
		all := pieces(field)
		t.words = wordsOf(all)
		wide := slices.ContainsFunc(all, func(p piece) bool { return p.cjk })
		// A single letter is a word still being typed. Don't let it empty
		// the list. Digits count, as in 0.2.
		if n := len(t.words); n > 0 && !wide && letter(t.words[n-1]) && (n == 1 || utf8.RuneCountInString(t.words[n-2]) > 1) {
			t.words = t.words[:n-1]
		}
		if len(t.words) == 0 {
			continue
		}
		t.open = utf8.RuneCountInString(t.words[len(t.words)-1]) > 1
		if wide {
			t.near = len(t.words) * 2
		}
		terms = append(terms, t)
	}
	for i := range terms {
		t := &terms[i]
		distinct := slices.Compact(slices.Sorted(slices.Values(t.words)))
		// Two characters alone are too common to look for apart.
		if len(distinct) < len(t.words) || len(t.words) < 2 || len(t.words) == 2 && len(terms) == 1 {
			t.near = 0
		}
	}
	return terms
}

func letter(s string) bool {
	r, size := utf8.DecodeRuneInString(s)
	return size == len(s) && unicode.IsLetter(r)
}

func directory(s string) string { return strings.ToLower(strings.ReplaceAll(s, `\`, "/")) }

func phrase(terms ...term) string {
	var words []string
	for _, t := range terms {
		words = append(words, t.words...)
	}
	s := `"` + strings.Join(words, " ") + `"`
	if terms[len(terms)-1].open {
		s += "*"
	}
	return s
}

// The words in order, or close together for remembered CJK phrases.
func (t term) loose() string {
	if t.near == 0 {
		return phrase(t)
	}
	quoted := make([]string, len(t.words))
	for i, w := range t.words {
		quoted[i] = `"` + w + `"`
	}
	return "(" + phrase(t) + " OR NEAR(" + strings.Join(quoted, " ") + "," + strconv.Itoa(t.near) + "))"
}

// at reports whether the exact term starts at a piece.
func (t term) at(p []piece, i int) bool {
	for n, w := range t.words {
		switch {
		case i == len(p):
			return false
		case n == len(t.words)-1 && t.open:
			return strings.HasPrefix(p[i].rest, w)
		case p[i].rest == w:
			for !p[i].last {
				i++
			}
			i++
		case p[i].text == w:
			i++
		default:
			return false
		}
	}
	return true
}

// find returns the pieces where the term starts, or its characters where
// they stand closest together. It agrees with the index queries above.
func (t term) find(p []piece) []int {
	var hits []int
	for i := range p {
		if t.at(p, i) {
			hits = append(hits, i)
		}
	}
	if len(hits) > 0 || t.near == 0 {
		return hits
	}
	seen := make([]int, len(t.words))
	best := t.near + 2
	for i := range p {
		n := slices.Index(t.words, p[i].rest)
		if n < 0 {
			continue
		}
		seen[n] = i + 1
		from := slices.Min(seen)
		if from > 0 && i-from+2 <= best {
			best = i - from + 1
			hits = append(hits[:0], from-1)
		}
	}
	return hits
}

func (t term) in(p []piece) bool { return len(t.find(p)) > 0 }

const snippetSize, snippetLead = 200, 60

// snippet cuts a window around the spot where the most terms come together.
func snippet(text string, terms []term) string {
	all := pieces(text)
	type hit struct{ piece, term int }
	var hits []hit
	for n, t := range terms {
		for _, i := range t.find(all) {
			hits = append(hits, hit{i, n})
		}
	}
	slices.SortFunc(hits, func(a, b hit) int { return cmp.Compare(a.piece, b.piece) })
	first, most, width := 0, 0, 0
	last := make([]int, len(terms)) // where each term was last seen
	for _, h := range hits {
		last[h.term] = h.piece + 1
		end := all[h.piece].char
		count, from := 0, h.piece
		for _, i := range last {
			if i > 0 && end-all[i-1].char < snippetSize-snippetLead {
				count++
				from = min(from, i-1)
			}
		}
		if span := end - all[from].char; count > most || count == most && span < width {
			first, most, width = all[from].at, count, span
		}
	}
	start := first
	for n := 0; n < snippetLead && start > 0; n++ {
		_, size := utf8.DecodeLastRuneInString(text[:start])
		start -= size
	}
	out := []rune(text[start:min(len(text), start+(snippetSize+1)*utf8.UTFMax)])
	if start > 0 {
		out[0] = '…'
	}
	if len(out) > snippetSize {
		out = out[:snippetSize]
		out[snippetSize-1] = '…'
	}
	return string(out)
}
