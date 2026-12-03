//go:build windows

package asyncshell

import (
	"os"

	"pijob/internal/asyncshell/proc"
)

// Windows has no POSIX process group to prove. The pipe backend's tree authority
// is its job object, and the PTY backend's is the ConPTY/pane termination that
// the release path already verifies through the terminal server state. These
// helpers therefore keep the existing Windows behavior instead of inventing a
// group proof.

// confirmPtyTreeGone has no Windows equivalent: the release path is unchanged.
func confirmPtyTreeGone(string) error { return nil }

// ptyTreeAlive keeps the pane state as the Windows tree signal; the POSIX
// process group this proof relies on does not exist here.
func ptyTreeAlive(paths TaskPaths) bool { return !backend.PaneGone(paths.Dir) }

// runnerGroupHasOthers reports that a Windows runner has no group to keep for a
// later proof; the job object or ConPTY owns the tree.
func runnerGroupHasOthers() bool { return false }

// ownGroupPID reports that this runner cannot lead a platform process group.
func ownGroupPID() int { return 0 }

// terminateRunnerGroup signals only the child; the job object owns the tree.
func terminateRunnerGroup(child *os.Process) {
	if child != nil {
		_ = caught(func() { _ = child.Signal(proc.TerminateSignal()) })
	}
}

// killRunnerGroup cannot authorize a platform group kill.
func killRunnerGroup() bool { return false }
