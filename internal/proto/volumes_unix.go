//go:build !windows

package proto

func volumeRoots() []string { return []string{"/"} }
