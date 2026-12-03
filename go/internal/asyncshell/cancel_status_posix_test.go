//go:build !windows

package asyncshell

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// A status-only cancel reports the proven terminal state without consuming the
// unread output window: the model still receives the Job's output through the
// normal increment afterwards.
func TestHostCancelStatusDoesNotConsumeOutput(t *testing.T) {
	binary := buildPiJob(t)
	root := taskRoot(t)
	gate := filepath.Join(t.TempDir(), "write-output")
	result := requireHostCreate(t, binary, root, "--wait", "0", "--timeout", "15s", "--pipe", "--", "sh", "-c",
		`while [ ! -f "$1" ]; do sleep 0.02; done; printf "unread output\n"; sleep 30`, "sh", gate)
	// The create reply owns any output already available at handoff.
	if err := os.WriteFile(gate, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	readUntil(t, binary, root, result.ID, "unread output")
	status, stderr, err := hostResult(t, binary, root, "", nil, "cancel", result.ID, "--status")
	if err != nil {
		t.Fatalf("status cancel failed: %v\n%s", err, stderr)
	}
	if status.Status != StatusCancelled {
		t.Fatalf("status = %s, want cancelled", status.Status)
	}
	waitTaskClosed(t, root, result.ID)
	polled, pollErr := runPiJob(t, binary, root, "poll", result.ID)
	if pollErr != nil {
		t.Fatalf("poll failed: %v\n%s", pollErr, polled)
	}
	if !strings.Contains(polled, "unread output") {
		t.Fatalf("the status-only cancel consumed the unread window: %q", polled)
	}
}

// The status read is the persisted terminal state, never the running state the
// task had before the cancel.
func TestHostCancelStatusReportsTheProvenTerminalState(t *testing.T) {
	binary := buildPiJob(t)
	root := taskRoot(t)
	completed := requireHostCreate(t, binary, root, "--pipe", "--wait", "10s", "--", "sh", "-c", "exit 0")
	waitTaskClosed(t, root, completed.ID)
	status, stderr, err := hostResult(t, binary, root, "", nil, "cancel", completed.ID, "--status")
	if err != nil {
		t.Fatalf("status cancel failed: %v\n%s", err, stderr)
	}
	if status.Status != StatusCompleted {
		t.Fatalf("completed task reported %s, want completed", status.Status)
	}

	running := requireHostCreate(t, binary, root, "--wait", "0", "--pipe", "--", "sleep", "30")
	cancelled, cancelStderr, cancelErr := hostResult(t, binary, root, "", nil, "cancel", running.ID, "--status")
	if cancelErr != nil {
		t.Fatalf("status cancel failed: %v\n%s", cancelErr, cancelStderr)
	}
	if cancelled.Status != StatusCancelled {
		t.Fatalf("running task reported %s, want cancelled", cancelled.Status)
	}
}

// A historical internal_error is not rewritten by the release that finally
// proves cleanup: the task really did end unresolved.
func TestHostCancelStatusKeepsAnUnresolvedInternalError(t *testing.T) {
	binary := buildPiJob(t)
	root := taskRoot(t)
	paths, commandPid, descendantPid := unprovableCleanupTask(t, binary, root)
	// The monitor finalizes internal_error on its own and never writes closed.
	waitTaskStatus(t, paths, StatusInternalError, 30*time.Second)
	if osReleaseClosed(paths) {
		t.Fatal("an internal_error task wrote the closed fact")
	}
	// Once the leftover group members are gone the release can prove cleanup.
	for _, pid := range []int{commandPid, descendantPid} {
		_ = syscall.Kill(pid, syscall.SIGKILL)
	}
	status, stderr, err := hostResult(t, binary, root, "", nil, "cancel", filepath.Base(paths.Dir), "--status")
	if err != nil {
		t.Fatalf("the now provable release failed: %v\n%s", err, stderr)
	}
	if status.Status != StatusInternalError {
		t.Fatalf("status = %s, want the historical internal_error", status.Status)
	}
	if !osReleaseClosed(paths) {
		t.Fatal("the release did not record the closed fact")
	}
}

// While the task's group cannot be proven, the status cancel fails and keeps the
// fence instead of reporting a terminal state.
func TestHostCancelStatusRefusesUnprovenCleanup(t *testing.T) {
	binary := buildPiJob(t)
	root := taskRoot(t)
	paths, commandPid, descendantPid := unprovableCleanupTask(t, binary, root)
	_, stderr, err := hostResult(t, binary, root, "", nil, "cancel", filepath.Base(paths.Dir), "--status")
	if err == nil {
		t.Fatal("cancel reported success without proving cleanup")
	}
	if !bytes.Contains([]byte(stderr), []byte("no unproven kill is attempted")) {
		t.Fatalf("cancel refusal = %q", stderr)
	}
	if osReleaseClosed(paths) {
		t.Fatal("the refused release wrote the closed fact")
	}
	for _, pid := range []int{commandPid, descendantPid} {
		_ = syscall.Kill(pid, syscall.SIGKILL)
	}
}

// unprovableCleanupTask starts a pipe task and kills its runner, leaving the
// command group alive without the leader that could authorize its termination.
func unprovableCleanupTask(t *testing.T, binary string, root string) (TaskPaths, int, int) {
	t.Helper()
	sleepPidFile := filepath.Join(t.TempDir(), "sleep.pid")
	result := requireHostCreate(t, binary, root, "--wait", "0", "--pipe", "--", "sh", "-c",
		"sleep 60 &\necho $! > \"$1\"\nwait\n", "sh", sleepPidFile)
	paths := taskPaths(taskDirFromResult(result))
	commandPid := readPidFile(t, paths.ChildPid)
	descendantPid := readPidFile(t, sleepPidFile)
	runnerPid := readPidFile(t, paths.RunnerPid)
	t.Cleanup(func() {
		for _, pid := range []int{commandPid, descendantPid, runnerPid} {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	})
	if err := syscall.Kill(runnerPid, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	return paths, commandPid, descendantPid
}

// readUntil waits until a full read of the task log contains want.
func readUntil(t *testing.T, binary string, root string, id string, want string) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		read, err := runPiJob(t, binary, root, "read", id, "--cursor", "0")
		if err == nil && strings.Contains(read, want) {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("task %s never produced %q", id, want)
}

func waitTaskStatus(t *testing.T, paths TaskPaths, want ShellStatus, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		state := readStateFile(paths, safeReadTask(paths))
		if state.Status == want && state.FinalizedAt != nil {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	state := readStateFile(paths, safeReadTask(paths))
	t.Fatalf("task %s status = %s, want %s", paths.Dir, state.Status, want)
}

func osReleaseClosed(paths TaskPaths) bool {
	_, err := os.Stat(paths.Closed)
	return err == nil
}
