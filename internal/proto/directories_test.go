package proto

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestDirectories(t *testing.T) {
	home := t.TempDir()
	for _, name := range []string{"projects/词典", ".config", "Pictures", "含 空格"} {
		if err := os.MkdirAll(filepath.Join(home, name), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(home, "photo.png"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	read := func(input string, offset int, hidden bool) directories {
		d, err := readDirectories(t.Context(), home, input, offset, hidden)
		if err != nil {
			t.Fatal(err)
		}
		return d
	}
	for _, path := range []string{"", "~", home, "~/projects/.."} {
		d := read(path, 0, false)
		if d.Path != home || d.Prefix != "" || d.Parent != filepath.Dir(home) || !slices.Equal(d.Names, []string{"Pictures", "projects", "含 空格"}) || d.More {
			t.Fatal(d)
		}
	}
	if d := read("Pr", 0, false); d.Prefix != "Pr" || !slices.Equal(d.Names, []string{"projects"}) {
		t.Fatal(d)
	}
	if d := read("~/projects", 0, false); d.Path != filepath.Join(home, "projects") || !slices.Equal(d.Names, []string{"词典"}) {
		t.Fatal(d)
	}
	if !slices.Contains(read(home, 0, true).Names, ".config") || !slices.Contains(read("~/.con", 0, false).Names, ".config") {
		t.Fatal("missing dot directory")
	}
	if _, err := readDirectories(t.Context(), home, "~/absent/child", 0, false); err == nil {
		t.Fatal("nonexistent parent")
	}
	for i := range 81 {
		if err := os.Mkdir(filepath.Join(home, fmt.Sprintf("group%02d", i)), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if d := read("group", 0, false); len(d.Names) != 80 || !d.More {
		t.Fatal(d)
	}
	if d := read("group", 80, false); !slices.Equal(d.Names, []string{"group80"}) || d.More {
		t.Fatal(d)
	}
}
