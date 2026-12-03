//go:build !windows

package asyncshell

import (
	"os/exec"
	"syscall"
	"testing"

	"pijob/internal/asyncshell/aserr"
)

// A missing runner pid is only "no command tree" before the capture marker: the
// command may not have started yet. Once the capture was released, a removed
// task file leaves the tree's state unproven instead of proven gone.
func TestPtyTreeStopRequiresTheRecordedRunnerPid(t *testing.T) {
	_, dir, _ := taskFixture(t)
	if err := confirmPtyTreeGone(dir); err != nil {
		t.Fatalf("a task whose command never started reported an error: %v", err)
	}
	writePrivateFile(taskPaths(dir).CaptureOk, nil)
	err := confirmPtyTreeGone(dir)
	if err == nil {
		t.Fatal("a released capture without a recorded runner pid was treated as a stopped tree")
	}
	if code := aserr.Code(err); code != "process_unknown" {
		t.Fatalf("error code = %s, want process_unknown", code)
	}
}

// A live process that merely carries the recorded pid is not this task's runner:
// the group is signalled only after its leader proves the task's runner argv.
func TestStopRunnerGroupRefusesUnprovenLeader(t *testing.T) {
	_, dir, _ := taskFixture(t)
	cmd := exec.Command("sleep", "30")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		_, _ = cmd.Process.Wait()
	})
	writePrivateFile(taskPaths(dir).RunnerPid, []byte(formatInt(cmd.Process.Pid)+"\n"))
	err := confirmPtyTreeGone(dir)
	if err == nil {
		t.Fatal("an unproven process group was released as stopped")
	}
	if code := aserr.Code(err); code != "process_unknown" {
		t.Fatalf("error code = %s, want process_unknown", code)
	}
	if !alive(cmd.Process.Pid) {
		t.Fatal("the unproven process group was signalled")
	}
}
