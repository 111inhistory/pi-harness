//go:build !windows

package asyncshell

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// stopIgnoringCommand writes a command tree whose processes ignore the stop
// signal, in the two shapes a stop has to survive, and returns the argv that
// runs it plus the pid file the command itself records.
//
// "trap" keeps the ignoring in the command shell while its child sleeps.
// "grandchild" lets the command shell die at once, so only the child it started
// keeps ignoring the stop - the shape where a runner that exits with its direct
// child leaves live same-group members behind.
func stopIgnoringCommand(t *testing.T, workspace string, shape string) ([]string, string) {
	t.Helper()
	pidFile := filepath.Join(workspace, "tree.pid")
	writeTestScript(t, filepath.Join(workspace, "command.sh"),
		"trap \"\" TERM HUP INT\nsleep 60 &\necho $! > \"$1\"\nwait\n")
	writeTestScript(t, filepath.Join(workspace, "inner.sh"),
		"trap \"\" TERM HUP INT\necho $$ > \"$1\"\nwhile :; do sleep 0.2; done\n")
	writeTestScript(t, filepath.Join(workspace, "outer.sh"),
		"sh \"$1/inner.sh\" \"$2\" &\nwait\n")
	switch shape {
	case "trap":
		return []string{"sh", filepath.Join(workspace, "command.sh"), pidFile}, pidFile
	case "grandchild":
		return []string{"sh", filepath.Join(workspace, "outer.sh"), workspace, pidFile}, pidFile
	}
	t.Fatalf("unknown stop shape %q", shape)
	return nil, ""
}

func writeTestScript(t *testing.T, path string, body string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

// requireTaskTreeGone asserts that every recorded member of the task's own
// process tree exited and that its process group is empty.
func requireTaskTreeGone(t *testing.T, paths TaskPaths, extra ...int) {
	t.Helper()
	runnerPid := readPidFile(t, paths.RunnerPid)
	members := []struct {
		name string
		pid  int
	}{
		{"runner", runnerPid},
		{"command", readPidFile(t, paths.ChildPid)},
	}
	for index, pid := range extra {
		members = append(members, struct {
			name string
			pid  int
		}{"descendant " + formatInt(index+1), pid})
	}
	for _, member := range members {
		waitTaskProcessGone(t, member.name, member.pid)
	}
	deadline := time.Now().Add(2 * time.Second)
	for {
		err := syscall.Kill(-runnerPid, 0)
		if errors.Is(err, syscall.ESRCH) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("the task process group %d still has members: %v", runnerPid, err)
		}
		time.Sleep(25 * time.Millisecond)
	}
}

func waitTaskProcessGone(t *testing.T, name string, pid int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		err := syscall.Kill(pid, 0)
		if errors.Is(err, syscall.ESRCH) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("the %s pid %d is still alive after the cancel: %v", name, pid, err)
		}
		time.Sleep(25 * time.Millisecond)
	}
}

// deadlineTreeCommand writes a shell that exits at once while the child it
// started keeps writing: the task's group outlives its command, so only a stop
// that still owns the group can apply the task's deadline.
func deadlineTreeCommand(t *testing.T, workspace string) []string {
	t.Helper()
	writer := filepath.Join(workspace, "writer.sh")
	writeTestScript(t, writer, "i=0\nwhile [ $i -lt 30 ]; do printf \"line-%s\\n\" \"$i\"; sleep 0.05; i=$((i+1)); done\n")
	outer := filepath.Join(workspace, "outer.sh")
	writeTestScript(t, outer, "sh \"$1\" &\nexit 0\n")
	return []string{"sh", outer, writer}
}
