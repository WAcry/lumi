// Command dist builds the six standalone lumid binaries into dist/.
package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
)

func main() {
	for _, system := range []string{"linux", "darwin", "windows"} {
		for _, arch := range []string{"amd64", "arm64"} {
			name := "lumid-" + system + "-" + arch
			if system == "windows" {
				name += ".exe"
			}
			fmt.Println(name)
			cmd := exec.Command("go", "build", "-trimpath", "-o", filepath.Join("dist", name), "./cmd/lumid")
			cmd.Env = append(os.Environ(), "CGO_ENABLED=0", "GOOS="+system, "GOARCH="+arch)
			cmd.Stdout = os.Stdout
			cmd.Stderr = os.Stderr
			if err := cmd.Run(); err != nil {
				fmt.Fprintln(os.Stderr, err)
				os.Exit(1)
			}
		}
	}
}
