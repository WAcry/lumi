// Fake SSH executable. Only the shell and the advertised release are
// simulated. The second private daemon handles every protocol request.
package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/WAcry/lumi/internal/daemon"
	"github.com/WAcry/lumi/internal/proto"
)

func main() {
	host, command := os.Args[len(os.Args)-2], os.Args[len(os.Args)-1]
	home := filepath.Join(os.Getenv("LUMI_HOME"), "remote")
	marker := filepath.Join(home, host+".installed")
	_, err := os.Stat(marker)
	installed := err == nil
	fail := func(message string) { fmt.Fprintln(os.Stderr, message); os.Exit(1) }
	switch {
	case command == "uname -sm":
		if host == "failed" {
			fail("install denied")
		}
		fmt.Println("Linux x86_64")
	case strings.Contains(command, "cat > lumid.tmp"):
		data, _ := io.ReadAll(os.Stdin)
		if string(data) != "test release" {
			fail("unexpected upload")
		}
		time.Sleep(300 * time.Millisecond)
		if os.WriteFile(marker, data, 0600) != nil {
			fail("marker")
		}
	case strings.HasSuffix(command, " attach"):
		if host == "offline" {
			fail("ssh: connection refused")
		}
		if !installed && (host == "newbox" || host == "failed") {
			fail("sh: /home/test/.lumi/bin/0.1.0/lumid: not found")
		}
		c, err := daemon.Connect(context.Background(), home, false)
		if err != nil {
			fail("ssh: offline")
		}
		defer c.Close()
		go func() { io.Copy(c, os.Stdin); c.Close() }()
		for {
			f, err := proto.ReadFrame(c)
			if err != nil {
				return
			}
			if host == "oldbox" && !installed {
				f.Data = bytes.ReplaceAll(f.Data, []byte(proto.Version), []byte("0.0.1"))
			}
			if proto.WriteFrame(os.Stdout, f) != nil {
				return
			}
		}
	}
}
