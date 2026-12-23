//go:build !windows

package asyncshell

import (
	"bufio"
	"bytes"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func runNotify(t *testing.T, binary string, env []string, stdin *string, args ...string) (string, string, int) {
	t.Helper()
	command := exec.Command(binary, append([]string{"notify"}, args...)...)
	command.Env = env
	if stdin != nil {
		command.Stdin = strings.NewReader(*stdin)
	}
	var stdout, stderr bytes.Buffer
	command.Stdout, command.Stderr = &stdout, &stderr
	err := command.Run()
	var exitErr *exec.ExitError
	if err != nil && !errors.As(err, &exitErr) {
		t.Fatalf("notify failed to start: %v", err)
	}
	code := 0
	if exitErr != nil {
		code = exitErr.ExitCode()
	}
	return stdout.String(), stderr.String(), code
}

func notifyFrames(recorder *frameRecorder) []map[string]any {
	var frames []map[string]any
	for _, frame := range recorder.snapshot() {
		if frame["operation"] == "notify" {
			frames = append(frames, frame)
		}
	}
	return frames
}

func TestNotifyCLIAndSilence(t *testing.T) {
	binary := buildPiJob(t)
	root := t.TempDir()
	socket := filepath.Join(root, "main.sock")
	recorder := startCallbackServer(t, socket)
	env := append(cliEnvironment(root), "PI_AGENT_ID=AsyncActor", "PI_AGENT_SOCKET="+socket,
		"PI_ASYNC_SHELL_TOKEN=token-notify", "PI_ASYNC_SHELL_TASK_ID=job_12345678")
	stdin := "[warning] Unused import\n\n  indented\n"
	exact := strings.Repeat("x", MaxNotifyMessageBytes-2) + "\n\n"
	wire := []struct {
		stdin         *string
		args          []string
		message, key  string
		ifIdle, timed bool
	}{
		{nil, []string{"--key", "build", "--time", "Compilation succeeded"}, "Compilation succeeded", "build", false, true},
		{nil, []string{"--if-idle"}, "", "", true, false},
		{&stdin, []string{"--key", "report", "-"}, stdin, "report", false, false},
		{&exact, []string{"-"}, exact, "", false, false},
	}
	for index, test := range wire {
		stdout, stderr, code := runNotify(t, binary, env, test.stdin, test.args...)
		if code != 0 || stdout != "" || stderr != "" {
			t.Fatalf("notify = code:%d stdout:%q stderr:%q", code, stdout, stderr)
		}
		frames := notifyFrames(recorder)
		if len(frames) != index+1 {
			t.Fatalf("notify frames = %#v", frames)
		}
		frame := frames[index]
		if frame["kind"] != "async-shell" || frame["agentId"] != "AsyncActor" || frame["token"] != "token-notify" ||
			frame["id"] != "job_12345678" || frame["ifIdle"] != test.ifIdle || frame["time"] != test.timed {
			t.Fatalf("notify frame = %#v", frame)
		}
		if test.message == "" {
			if _, has := frame["message"]; has {
				t.Fatalf("bodyless frame carried message: %#v", frame)
			}
		} else if frame["message"] != test.message {
			t.Fatalf("message = %#v, want %q", frame["message"], test.message)
		}
		if test.key == "" {
			if _, has := frame["key"]; has {
				t.Fatalf("keyless frame carried key: %#v", frame)
			}
		} else if frame["key"] != test.key {
			t.Fatalf("key = %#v, want %q", frame["key"], test.key)
		}
	}
	rejectSocket := filepath.Join(t.TempDir(), "reject.sock")
	listener, err := net.Listen("unix", rejectSocket)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	go func() {
		connection, acceptErr := listener.Accept()
		if acceptErr != nil {
			return
		}
		defer connection.Close()
		if bufio.NewScanner(connection).Scan() {
			_, _ = connection.Write([]byte(`{"code":"execution_rejected","message":"rejected"}` + "\n"))
		}
	}()
	managed := []string{"PI_AGENT_ID=AsyncActor", "PI_ASYNC_SHELL_TOKEN=token-notify", "PI_ASYNC_SHELL_TASK_ID=job_12345678"}
	rejectEnv := append(append(cliEnvironment(root), managed...), "PI_AGENT_SOCKET="+rejectSocket)
	missingEnv := append(append(cliEnvironment(root), managed...), "PI_AGENT_SOCKET="+filepath.Join(t.TempDir(), "missing.sock"))
	empty, oversized, badUTF8 := "", strings.Repeat("x", MaxNotifyMessageBytes+1), string([]byte{0xff})
	denied := []struct {
		name  string
		env   []string
		stdin *string
		args  []string
	}{
		{"malformed", env, nil, nil},
		{"empty message", env, nil, []string{""}},
		{"key and if-idle", env, nil, []string{"--key", "k", "--if-idle", "x"}},
		{"key newline", env, nil, []string{"--key", "a\nb", "x"}},
		{"key too long", env, nil, []string{"--key", strings.Repeat("k", MaxNotifyKeyBytes+1), "x"}},
		{"message too long", env, nil, []string{strings.Repeat("x", MaxNotifyMessageBytes+1)}},
		{"invalid utf8 arg", env, nil, []string{badUTF8}},
		{"empty stdin", env, &empty, []string{"-"}},
		{"oversized stdin", env, &oversized, []string{"-"}},
		{"invalid utf8 stdin", env, &badUTF8, []string{"-"}},
		{"standalone", cliEnvironment(root), nil, []string{"hello"}},
		{"host refusal", rejectEnv, nil, []string{"hello"}},
		{"communication failure", missingEnv, nil, []string{"hello"}},
	}
	for _, test := range denied {
		stdout, stderr, code := runNotify(t, binary, test.env, test.stdin, test.args...)
		if code != 1 || stdout != "" || stderr != "" {
			t.Fatalf("%s: code:%d stdout:%q stderr:%q, want 1 with no output", test.name, code, stdout, stderr)
		}
	}
	if got := len(notifyFrames(recorder)); got != len(wire) {
		t.Fatalf("denied notify sent %d extra frame(s)", got-len(wire))
	}
}

func TestManagedNotifyIDsAndPTY(t *testing.T) {
	binary := buildPiJob(t)
	newRoot := func(t *testing.T) string {
		t.Helper()
		root := t.TempDir()
		if err := os.Chmod(root, 0o700); err != nil {
			t.Fatal(err)
		}
		return root
	}
	t.Run("standalone has no task id", func(t *testing.T) {
		root := newRoot(t)
		result, stderr, err := hostResult(t, binary, root, "", []string{"PI_ASYNC_SHELL_TASK_ID=job_stale01"},
			"create", "--wait", "10s", "--pipe", "--", "sh", "-c", `printf "id:%s" "${PI_ASYNC_SHELL_TASK_ID-unset}"`)
		if err != nil || result.Status != StatusCompleted || result.Output != "id:unset" {
			t.Fatalf("standalone create = %#v, %v\n%s", result, err, stderr)
		}
	})
	t.Run("nested pipe launch", func(t *testing.T) {
		root := newRoot(t)
		socket := filepath.Join(root, "main.sock")
		recorder := startCallbackServer(t, socket)
		script := filepath.Join(t.TempDir(), "nested.sh")
		content := "#!/bin/sh\nset -e\n\"$1\" notify --time \"outer event\"\n\"$1\" create --wait 10s --pipe -- \"$1\" notify \"inner event\" >/dev/null\n"
		if err := os.WriteFile(script, []byte(content), 0o700); err != nil {
			t.Fatal(err)
		}
		env := []string{"PI_AGENT_ID=AsyncActor", "PI_AGENT_SOCKET=" + socket, "PI_ASYNC_SHELL_TOKEN=token-nested"}
		result, stderr, err := hostResult(t, binary, root, "", env, "create", "--wait", "10s", "--pipe", "--", "sh", script, binary)
		if err != nil || result.Status != StatusCompleted || result.Output != "" {
			t.Fatalf("managed create = %#v, %v\n%s", result, err, stderr)
		}
		frames := notifyFrames(recorder)
		if len(frames) != 2 {
			t.Fatalf("notify frames = %#v", frames)
		}
		outer, inner := frames[0], frames[1]
		innerID, _ := inner["id"].(string)
		if outer["id"] != result.ID || outer["message"] != "outer event" || outer["time"] != true ||
			outer["agentId"] != "AsyncActor" || outer["token"] != "token-nested" {
			t.Fatalf("outer notify frame = %#v", outer)
		}
		if !IsTaskID(innerID) || innerID == result.ID || inner["message"] != "inner event" || inner["time"] != false {
			t.Fatalf("inner notify frame = %#v, want distinct inner id", inner)
		}
		waitTaskClosed(t, root, result.ID)
		waitTaskClosed(t, root, innerID)
	})
	t.Run("PTY notify is silent", func(t *testing.T) {
		requireTmux(t)
		root := newRoot(t)
		socket := filepath.Join(root, "main.sock")
		recorder := startCallbackServer(t, socket)
		env := []string{"PI_AGENT_ID=PtyActor", "PI_AGENT_SOCKET=" + socket, "PI_ASYNC_SHELL_TOKEN=token-pty"}
		result, stderr, err := hostResult(t, binary, root, "", env, "create", "--wait", "10s", "--",
			"sh", "-c", `"$1" notify "pty event"`, "sh", binary)
		if err != nil || result.Status != StatusCompleted || result.Output != "" {
			t.Fatalf("PTY create = %#v, %v\n%s", result, err, stderr)
		}
		frames := notifyFrames(recorder)
		if len(frames) != 1 || frames[0]["id"] != result.ID || frames[0]["message"] != "pty event" || frames[0]["agentId"] != "PtyActor" {
			t.Fatalf("PTY notify frames = %#v", frames)
		}
		waitTaskClosed(t, root, result.ID)
	})
}
