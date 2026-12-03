//go:build !windows

package asyncshell

import (
	"errors"
	"os"
	"syscall"

	"pijob/internal/asyncshell/aserr"
	"pijob/internal/asyncshell/proc"
)

// The task's own process tree is the runner's process group. Both backends make
// the runner the leader of a dedicated group: the pipe backend starts it with
// setsid, and the PTY backend runs it as the tmux pane leader, which tmux logs in
// through a new session. The runner's `__run <task dir>` argv is therefore the
// only ownership proof left once the backend itself stops answering, and the
// group id cannot be reused while its leader is alive.
const (
	runnerTermWaitMs         = 2_000
	runnerOwnershipTimeoutMs = 5_000
)

// taskTreeAlive reports whether the task's runner-led group still has members.
// Both backends own exactly that group, so it is the tree a live task has to
// prove empty; a missing runner pid is alive only until the exit record proves
// the command ended.
func taskTreeAlive(paths TaskPaths) bool {
	pid := readPid(paths.RunnerPid)
	if pid == nil {
		return !fileExists(paths.Exit)
	}
	return !runnerGroupGone(*pid)
}

// ptyTreeAlive reports whether a terminal task's own tree is still active. The
// pane state alone is not that tree: a command that ignores the hangup outlives
// the pane process while its group keeps running.
func ptyTreeAlive(paths TaskPaths) bool {
	return taskTreeAlive(paths) || !backend.PaneGone(paths.Dir)
}

// runnerGroupGone is true only for an explicit ESRCH for the recorded process
// group. EPERM and other failures are not proof of exit.
func runnerGroupGone(pgid int) bool {
	if pgid <= 0 {
		return true
	}
	err := syscall.Kill(-pgid, 0)
	if err == nil {
		return false
	}
	return errors.Is(err, syscall.ESRCH)
}

// waitRunnerGroupGone polls the process group without resetting its deadline.
func waitRunnerGroupGone(pgid int, timeoutMs int) bool {
	deadline := nowMs() + int64(timeoutMs)
	for nowMs() < deadline {
		if runnerGroupGone(pgid) {
			return true
		}
		sleep(25)
	}
	return runnerGroupGone(pgid)
}

// ownsRunner proves pid's command line carries both the runner marker and the
// task directory. An absent pid is not ownership; an inspection failure is
// never an ownership grant either.
func ownsRunner(pid int, dir string) bool {
	owned := false
	if recovered := caught(func() {
		owned = proc.OwnsCommandWithin(pid, "__run", dir, runnerOwnershipTimeoutMs)
	}); recovered != nil {
		return false
	}
	return owned
}

// runnerLeadsGroup proves pid is alive, leads its own process group, and carries
// this task's runner argv. The group id is therefore the verified process's own
// group, never a number read from a task file on its own.
func runnerLeadsGroup(pid int, dir string) bool {
	if pid <= 0 || !alive(pid) {
		return false
	}
	pgid, err := syscall.Getpgid(pid)
	if err != nil || pgid != pid {
		return false
	}
	return ownsRunner(pid, dir)
}

// stopRunnerGroup terminates the group led by the recorded runner after proving
// the leader is this task's runner. Both the TERM and the KILL stage are
// individually bounded and the KILL is re-authorized. A group whose leader can
// no longer be proven is left alone and reported unknown: no kill is derived
// from a group id the runner does not currently hold.
func stopRunnerGroup(dir string, pgid int) error {
	if runnerGroupGone(pgid) {
		return nil
	}
	if !alive(pgid) {
		return aserr.New("process_unknown", "The task process group still has members after its runner exited; no unproven kill is attempted.")
	}
	if !runnerLeadsGroup(pgid, dir) {
		return aserr.New("process_unknown", "The task runner group ownership is not proven; no kill is attempted.")
	}
	_ = syscall.Kill(-pgid, syscall.SIGTERM)
	if waitRunnerGroupGone(pgid, runnerTermWaitMs) {
		return nil
	}
	if !runnerLeadsGroup(pgid, dir) {
		return aserr.New("process_unknown", "The task process tree did not exit and its ownership can no longer be proven.")
	}
	_ = syscall.Kill(-pgid, syscall.SIGKILL)
	if waitRunnerGroupGone(pgid, runnerKillWaitMs) {
		return nil
	}
	return aserr.New("process_unknown", "The task process tree did not exit after SIGKILL; the fence is retained.")
}

// ptyRunnerGroup resolves the recorded pane group. A missing runner pid is only
// "no command tree" before capture-ok: the runner records its pid before it waits
// for that marker, so afterwards a missing pid means the task files no longer
// prove the tree's state and the release must stay unknown.
func ptyRunnerGroup(paths TaskPaths) (int, error) {
	if pid := readPid(paths.RunnerPid); pid != nil {
		return *pid, nil
	}
	if fileExists(paths.CaptureOk) {
		return 0, aserr.New("process_unknown", "The task capture started but its runner pid is missing; no unproven group release is attempted.")
	}
	return 0, nil
}

// confirmPtyTreeGone proves the pane group is gone before a PTY release records
// the cleaned fact. kill-server only SIGHUPs the pane, so a command that ignores
// HUP/TERM outlives the terminal server; the server's exit alone is never proof
// that the task's own tree exited.
func confirmPtyTreeGone(dir string) error {
	pid, err := ptyRunnerGroup(taskPaths(dir))
	if err != nil {
		return err
	}
	if pid <= 0 {
		return nil
	}
	return stopRunnerGroup(dir, pid)
}

// runnerGroupHasOthers reports whether this runner's group still has members
// besides the runner. An inspection failure keeps the answer positive: the
// leader stays while the group's membership is unproven.
func runnerGroupHasOthers() bool {
	group := ownGroupPID()
	if group <= 0 {
		return false
	}
	others, err := proc.GroupHasOthers(group, group, runnerOwnershipTimeoutMs)
	if err != nil {
		return true
	}
	return others
}

// ownGroupPID returns this process's group id only when it leads that group. A
// group signal must never be derived from membership alone: the leader is what
// keeps the id reserved for this task.
func ownGroupPID() int {
	pid := os.Getpid()
	if syscall.Getpgrp() != pid {
		return 0
	}
	return pid
}

// terminateRunnerGroup asks this runner's own process group to stop, which is
// the tree the terminal backend and the monitor later have to prove empty. When
// the runner does not lead a group, only the child is signalled: a group id
// taken from membership could address another owner's processes.
func terminateRunnerGroup(child *os.Process) {
	if group := ownGroupPID(); group > 0 {
		_ = syscall.Kill(-group, syscall.SIGTERM)
		return
	}
	if child != nil {
		_ = caught(func() { _ = child.Signal(proc.TerminateSignal()) })
	}
}

// killRunnerGroup removes every remaining member of this runner's own group,
// including the runner itself, and reports whether the group signal was sent.
// Only a leader may authorize it; without one the caller exits on its own.
func killRunnerGroup() bool {
	group := ownGroupPID()
	if group <= 0 {
		return false
	}
	_ = syscall.Kill(-group, syscall.SIGKILL)
	return true
}
