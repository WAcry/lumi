package proto

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

type directories struct {
	Path      string   `json:"path"`
	Parent    string   `json:"parent,omitempty"`
	Prefix    string   `json:"prefix,omitempty"`
	Roots     []string `json:"roots,omitempty"`
	Names     []string `json:"names"`
	Separator string   `json:"separator"`
	More      bool     `json:"more,omitempty"`
}

// Resolve paths on the daemon's filesystem. A partial last component
// filters siblings, a complete path browses that directory's children.
func readDirectories(ctx context.Context, home, input string, offset int, hidden bool) (directories, error) {
	const pageSize = 80
	d := directories{Separator: string(os.PathSeparator), Names: []string{}, Roots: volumeRoots()}
	path := filepath.FromSlash(input)
	if path == "~" || path == "" {
		path = home
	} else if rest, ok := strings.CutPrefix(path, "~"+d.Separator); ok {
		path = filepath.Join(home, rest)
	} else if os.PathSeparator == '\\' && len(path) == 2 && path[1] == ':' {
		path += d.Separator
	} else if !filepath.IsAbs(path) {
		path = filepath.Join(home, path)
	}
	if !filepath.IsAbs(path) {
		return d, errors.New("请输入完整路径")
	}
	d.Path = filepath.Clean(path)
	entries, err := os.ReadDir(d.Path)
	if err != nil && !os.IsPermission(err) && !strings.HasSuffix(input, d.Separator) && !strings.HasSuffix(input, "/") {
		if parent := filepath.Dir(d.Path); parent != d.Path {
			d.Prefix = filepath.Base(d.Path)
			d.Path = parent
			entries, err = os.ReadDir(d.Path)
		}
	}
	if err != nil {
		switch {
		case os.IsPermission(err):
			return d, errors.New("没有权限浏览这个目录")
		case os.IsNotExist(err):
			return d, errors.New("找不到这个目录")
		default:
			return d, fmt.Errorf("无法打开目录 %s", d.Path)
		}
	}
	if parent := filepath.Dir(d.Path); parent != d.Path {
		d.Parent = parent
	}
	prefix := strings.ToLower(d.Prefix)
	showDot := hidden || strings.HasPrefix(prefix, ".")
	for _, entry := range entries {
		if err := ctx.Err(); err != nil {
			return d, err
		}
		name := entry.Name()
		if !showDot && strings.HasPrefix(name, ".") || prefix != "" && !strings.HasPrefix(strings.ToLower(name), prefix) {
			continue
		}
		if !entry.IsDir() {
			if entry.Type()&os.ModeSymlink == 0 {
				continue
			}
			info, err := os.Stat(filepath.Join(d.Path, name))
			if err != nil || !info.IsDir() {
				continue
			}
		}
		if offset > 0 {
			offset--
			continue
		}
		if len(d.Names) == pageSize {
			d.More = true
			break
		}
		d.Names = append(d.Names, name)
	}
	return d, nil
}
