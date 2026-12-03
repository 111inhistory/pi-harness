//go:build !windows

package asyncshell

import (
	"os"

	"pijob/internal/asyncshell/aserr"
	"pijob/internal/asyncshell/proc"
)

// pipeSupported reports that this platform has a proven process-tree stop path.
func pipeSupported() bool { return true }

// startPipeTask launches the detached runner with stdout and stderr already bound
// to raw.log. The runner's session is its own process group, which is the unit
// later verified and terminated; no separate handoff is needed because the group
// exists exactly as long as the runner does.
func startPipeTask(_ string, _ string, paths TaskPaths, selfArgv []string) (pipeStart, error) {
	if len(selfArgv) == 0 {
		return pipeStart{}, aserr.New("start_failed", "The pipe runner has no executable.")
	}
	output, err := os.OpenFile(paths.Raw, os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return pipeStart{}, err
	}
	defer output.Close()
	pid, err := proc.StartDetachedOutput(selfArgv[0], selfArgv[1:], nil, output)
	if err != nil || pid == nil {
		if err == nil {
			err = aserr.New("start_failed", "The pipe runner did not start.")
		}
		return pipeStart{}, err
	}
	return pipeStart{Pid: *pid}, nil
}

// supervisePipeRunner needs nothing on POSIX: the runner's own process group is
// created with it, so the runner already owns the fence its command runs in.
func supervisePipeRunner(string, string, TaskPaths) (func(), error) { return func() {}, nil }

// awaitMonitorHandoff needs nothing on POSIX: the process group is not killed
// when a handle closes, so no supervisor has to hold one.
func awaitMonitorHandoff(TaskPaths) error { return nil }

// pipeSupervise gives the monitor the process-group liveness it drains against.
func pipeSupervise(paths TaskPaths) (alive func() bool, release func()) {
	return func() bool { return taskTreeAlive(paths) }, func() {}
}

// stopPipeTree terminates the runner's own process group after proving the
// leader is the runner recorded for this task dir.
func stopPipeTree(_ string, dir string, record *ownershipRecord) error {
	return stopRunnerGroup(dir, record.RunnerPid)
}
