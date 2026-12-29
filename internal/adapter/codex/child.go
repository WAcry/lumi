package codex

// A child is one supervised native process. done closes after the process
// has been reaped and descendants have been stopped.
type child struct {
	pid  int
	done chan struct{}
	kill func() error
}
