package asyncshell

import (
	"crypto/rand"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"pijob/internal/asyncshell/aserr"
	shellbackend "pijob/internal/asyncshell/backend"
	"pijob/internal/asyncshell/private"
	"pijob/internal/asyncshell/proc"
)

// tmux.go translates src/async-shell/tmux.ts: the shared async-shell task engine.
//
// Async/await mapping: every `await` in the source is consumed immediately, so the
// literal Go translation is a synchronous (blocking) call in the same order. The
// child_process event seams (OnceExit/OnceError + Wait) stay explicit in seams.go.
//
// throw -> panic(AsyncShellError); try/catch -> caught(func(){...}) (defer/recover).

// backend is tmux.ts's per-platform backend selection.
var backend shellbackend.ShellBackend = shellbackend.Default()

const (
	MonitorTickMs = 60
	QuietFlushMs  = 150
	DrainQuietMs  = 200
	DrainProbeMs  = 200
	DrainLimitMs  = 5000
	// runnerStopGraceMs is how long a stopped runner lets its command group react
	// to the forwarded stop before it kills the group. It stays below the
	// platform group-stop TERM wait so the runner finishes the stop while the
	// ownership proof that authorized it is still valid.
	runnerStopGraceMs = 1_000
	// runnerKillWaitMs bounds the confirmation window after a group SIGKILL.
	runnerKillWaitMs = 2_000
	// runnerHoldPollMs is how often a runner whose command already exited asks
	// whether its group still has members.
	runnerHoldPollMs  = 100
	CancelWaitMs      = 15000
	StartupWaitMs     = 5000
	StartupGateWaitMs = 15000
	DecisionWaitMs    = 3000
	CaptureWaitMs     = 20000
)

// MaxSendBytes is TS MAX_SEND_BYTES: input is bounded at the stream boundary.
const MaxSendBytes = 64 * 1024

// ReadChunkBytes bounds each capture read; a pump still drains the backlog.
const ReadChunkBytes int64 = 64 * 1024

// CaptureMarker is announced by the runner; the filter strips it.
const CaptureMarker = "\x1b]5511;pi-async-capture\x07"

// TaskPaths is TS interface TaskPaths.
type TaskPaths struct {
	Dir        string
	Task       string
	State      string
	Raw        string
	Filtered   string
	Index      string
	CaptureOk  string
	Exit       string
	Cancel     string
	Closed     string
	Delivery   string
	Started    string
	PollCursor string
	MonitorPid string
	RunnerPid  string
	ChildPid   string
	// JobRunner and JobMonitor are the handoff receipts of the platform's tree
	// fence holders (Windows job handles); they stay absent on POSIX.
	JobRunner  string
	JobMonitor string
}

// CallbackTarget is TS interface CallbackTarget. AgentID names the owning
// Actor: callbacks reach the root's single main endpoint, so the frame itself
// must say which execution lease it belongs to.
type CallbackTarget struct {
	Socket  string
	AgentID string
	Token   string
}

// taskFile is TS interface TaskFile. Field order matches the JSON.stringify order.
type taskFile struct {
	ID        string   `json:"id"`
	Argv      []string `json:"argv"`
	Cwd       string   `json:"cwd"`
	CreatedAt int64    `json:"createdAt"`
	WaitMs    int64    `json:"waitMs"`
	TimeoutMs *int64   `json:"timeoutMs"`
	// Pipe selects the plain-child backend. Absent means the PTY backend.
	Pipe bool `json:"pipe,omitempty"`
}

// taskState is TS interface TaskState.
type taskState struct {
	ID          string      `json:"id"`
	Status      ShellStatus `json:"status"`
	ExitCode    *int        `json:"exitCode"`
	CreatedAt   int64       `json:"createdAt"`
	FinalizedAt *int64      `json:"finalizedAt"`
}

// exitFile is TS interface ExitFile.
type exitFile struct {
	Code          *int    `json:"code"`
	Signal        *string `json:"signal"`
	Error         *string `json:"error"`
	InternalError bool    `json:"internalError,omitempty"`
}

// CreateTaskOptions is TS interface CreateTaskOptions.
type CreateTaskOptions struct {
	Argv      []string
	Cwd       string
	TimeoutMs *int64
	WaitMs    int64
	Pipe      bool
	// Foreground ignores WaitMs and blocks until the monitor has written the
	// terminal state. It is a host-only mode used when the caller keeps the
	// foreground execution lease.
	Foreground bool
	// Host marks a host-protocol call: its deliveries are model-visible windows
	// instead of the CLI's sequential increments.
	Host bool
	// CallID is echoed on the register frame for host startup correlation.
	CallID   string
	Callback *CallbackTarget
}

// assertSupported is TS assertSupported.
func assertSupported() {
	backend.AssertAvailable()
}

// StateRoot is TS stateRoot.
func StateRoot() string {
	root := os.Getenv("PI_ASYNC_SHELL_ROOT")
	if root == "" {
		uid := os.Getuid()
		if uid < 0 {
			uid = 0
		}
		root = filepath.Join(os.TempDir(), "pi-async-shell-"+strconv.Itoa(uid))
	}
	resolved, err := filepath.Abs(root)
	if err != nil {
		panic(err)
	}
	return resolved
}

// TaskDirectory is TS taskDirectory.
func taskDirectory(id string, root string) string {
	if !IsTaskID(id) {
		panic(aserr.New("invalid_id", "Not an async-shell task id: "+id))
	}
	return filepath.Join(root, id)
}

// checkedTaskDirectory is TS checkedTaskDirectory: only <root>/<id> is accepted.
func checkedTaskDirectory(dir string, root string) (string, error) {
	resolved, err := filepath.Abs(dir)
	if err != nil {
		return "", err
	}
	same, err := samePath(filepath.Dir(resolved), root)
	if err != nil {
		return "", err
	}
	if !same || !IsTaskID(filepath.Base(resolved)) {
		return "", aserr.New("invalid_directory", "Not an async-shell task directory under "+root+": "+dir)
	}
	return resolved, nil
}

func taskPaths(dir string) TaskPaths {
	file := func(name string) string { return filepath.Join(dir, name) }
	return TaskPaths{
		Dir: dir, Task: file("task.json"), State: file("state.json"), Raw: file("raw.log"),
		Filtered: file("output.log"), Index: file("output.index"), CaptureOk: file("capture-ok"), Exit: file("exit.json"),
		Cancel: file("cancel.requested"), Closed: file("closed"), Delivery: file("delivery.json"),
		Started: file("started"), PollCursor: file("poll.cursor"), MonitorPid: file("monitor.pid"), RunnerPid: file("runner.pid"),
		ChildPid: file("child.pid"), JobRunner: file("job-runner"), JobMonitor: file("job-monitor"),
	}
}

func environ() map[string]string {
	env := make(map[string]string)
	for _, entry := range os.Environ() {
		if index := strings.IndexByte(entry, '='); index >= 0 {
			env[entry[:index]] = entry[index+1:]
		}
	}
	return env
}

func fileExists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

func writePrivateFile(path string, data []byte) {
	if err := os.WriteFile(path, data, 0o600); err != nil {
		panic(err)
	}
}

func appendPrivateFile(path string, data []byte) {
	file, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		panic(err)
	}
	defer file.Close()
	if _, err := file.Write(data); err != nil {
		panic(err)
	}
}

func messageOf(err interface{}) string {
	if e, ok := err.(error); ok {
		return e.Error()
	}
	return fmt.Sprint(err)
}

func readJSON(file string) interface{} {
	data, err := os.ReadFile(file)
	if err != nil {
		return nil
	}
	var parsed interface{}
	if json.Unmarshal(data, &parsed) != nil {
		return nil
	}
	return parsed
}

// record is TS `record`: a non-array object.
func record(value interface{}) (map[string]interface{}, bool) {
	m, ok := value.(map[string]interface{})
	return m, ok
}

func writeJSONAtomic(file string, value interface{}) {
	temporary := file + "." + strconv.Itoa(os.Getpid()) + ".tmp"
	data, err := json.Marshal(value)
	if err != nil {
		panic(err)
	}
	if err := os.WriteFile(temporary, append(data, '\n'), 0o600); err != nil {
		panic(err)
	}
	if err := os.Rename(temporary, file); err != nil {
		panic(err)
	}
}

func readTaskFile(paths TaskPaths) taskFile {
	value := readJSON(paths.Task)
	m, ok := record(value)
	if !ok {
		panic(aserr.New("task_missing", "No async-shell task at "+paths.Dir+"."))
	}
	id, idOK := m["id"].(string)
	argvRaw, argvOK := m["argv"].([]interface{})
	cwd, cwdOK := m["cwd"].(string)
	createdAtRaw, createdOK := m["createdAt"].(float64)
	waitMsRaw, waitOK := m["waitMs"].(float64)
	argv := make([]string, 0, len(argvRaw))
	argvStrings := true
	for _, item := range argvRaw {
		text, ok := item.(string)
		if !ok {
			argvStrings = false
			break
		}
		argv = append(argv, text)
	}
	if !idOK || !argvOK || len(argvRaw) == 0 || !argvStrings || !cwdOK || !createdOK || !waitOK {
		panic(aserr.New("task_corrupt", "The task file at "+paths.Task+" is not readable."))
	}
	timeoutRaw, hasTimeout := m["timeoutMs"]
	if !hasTimeout {
		panic(aserr.New("task_corrupt", "The task file at "+paths.Task+" is not readable."))
	}
	var timeoutMs *int64
	if timeoutRaw != nil {
		number, ok := timeoutRaw.(float64)
		if !ok {
			panic(aserr.New("task_corrupt", "The task file at "+paths.Task+" is not readable."))
		}
		value := int64(number)
		timeoutMs = &value
	}
	pipe, _ := m["pipe"].(bool)
	return taskFile{ID: id, Argv: argv, Cwd: cwd, CreatedAt: int64(createdAtRaw), WaitMs: int64(waitMsRaw), TimeoutMs: timeoutMs, Pipe: pipe}
}

func safeReadTask(paths TaskPaths) taskFile {
	var task taskFile
	_ = caught(func() { task = readTaskFile(paths) })
	if task.ID == "" {
		task.ID = filepath.Base(paths.Dir)
	}
	if task.CreatedAt == 0 {
		task.CreatedAt = nowMs()
	}
	return task
}

func readStateFile(paths TaskPaths, task taskFile) taskState {
	value := readJSON(paths.State)
	m, ok := record(value)
	if !ok {
		return taskState{ID: task.ID, Status: StatusRunning, ExitCode: nil, CreatedAt: task.CreatedAt, FinalizedAt: nil}
	}
	statusRaw := ""
	if s, ok := m["status"].(string); ok {
		statusRaw = s
	}
	known := statusRaw == "running" || statusRaw == "completed" || statusRaw == "failed" || statusRaw == "internal_error" || statusRaw == "cancelled" || statusRaw == "timed_out"
	status := StatusRunning
	if known {
		status = ShellStatus(statusRaw)
	}
	var exitCode *int
	if number, ok := m["exitCode"].(float64); ok {
		v := int(number)
		exitCode = &v
	}
	createdAt := task.CreatedAt
	if number, ok := m["createdAt"].(float64); ok {
		createdAt = int64(number)
	}
	var finalizedAt *int64
	if number, ok := m["finalizedAt"].(float64); ok {
		v := int64(number)
		finalizedAt = &v
	}
	return taskState{ID: task.ID, Status: status, ExitCode: exitCode, CreatedAt: createdAt, FinalizedAt: finalizedAt}
}

func writeState(paths TaskPaths, state taskState) {
	writeJSONAtomic(paths.State, state)
}

// utf8Boundary is TS utf8Boundary: the last complete UTF-8 boundary at or before length.
func utf8Boundary(buffer []byte, length int) int {
	if length <= 0 {
		return 0
	}
	for back := 1; back <= 4 && length-back >= 0; back++ {
		b := buffer[length-back]
		if b < 0x80 {
			return length
		}
		if b >= 0xc0 {
			needed := 2
			if b >= 0xf0 {
				needed = 4
			} else if b >= 0xe0 {
				needed = 3
			}
			if back >= needed {
				return length
			}
			return length - back
		}
	}
	return length
}

func readCursor(paths TaskPaths) int64 {
	data, err := os.ReadFile(paths.PollCursor)
	if err != nil {
		return 0
	}
	value, ok := parseIntPrefix(strings.TrimSpace(string(data)))
	if ok && value >= 0 {
		return value
	}
	return 0
}

// shellResult wraps one bounded selection as a wire result.
func shellResult(paths TaskPaths, state taskState, chosen selection) ShellResult {
	return ShellResult{
		ID: state.ID, Status: state.Status, ExitCode: state.ExitCode,
		Output: chosen.text, Cursor: chosen.next, LogPath: paths.Filtered,
		Truncated: chosen.truncated, Window: chosen.window, Message: resultMessage(state.Status),
	}
}

// resultOf is one sequential increment at cursor: the read/poll shape, which never
// skips bytes and never reorders head and tail.
func resultOf(paths TaskPaths, state taskState, cursor int64) ShellResult {
	log := openOutputLog(paths)
	defer log.Close()
	return shellResult(paths, state, log.chunkAt(cursor))
}

// consumeOutput advances the shared consumption cursor.
func consumeOutput(paths TaskPaths, state taskState) ShellResult {
	result := resultOf(paths, state, readCursor(paths))
	writePrivateFile(paths.PollCursor, []byte(strconv.FormatInt(result.Cursor, 10)+"\n"))
	return result
}

// unreadResult is the model-visible background delivery: the unread range, or its
// head and tail when the range exceeds the result budget.
func unreadResult(paths TaskPaths, state taskState) ShellResult {
	log := openOutputLog(paths)
	defer log.Close()
	result := shellResult(paths, state, log.unread(readCursor(paths)))
	writePrivateFile(paths.PollCursor, []byte(strconv.FormatInt(result.Cursor, 10)+"\n"))
	return result
}

// syncResult is the managed foreground delivery: the bounded tail of the whole
// transcript, matching the native shell. It consumes to EOF because the caller
// asked for a finished command rather than a follow-up increment.
func syncResult(paths TaskPaths, state taskState) ShellResult {
	log := openOutputLog(paths)
	defer log.Close()
	result := shellResult(paths, state, log.syncTail())
	writePrivateFile(paths.PollCursor, []byte(strconv.FormatInt(result.Cursor, 10)+"\n"))
	return result
}

// statusResult reports state without returning or consuming transcript bytes.
func statusResult(paths TaskPaths, state taskState) ShellResult {
	log := openOutputLog(paths)
	defer log.Close()
	cursor := clampCursor(readCursor(paths), log.size)
	return shellResult(paths, state, log.emptyAt(cursor, log.hasMore(cursor)))
}

func resultMessage(status ShellStatus) string {
	if status == StatusInternalError {
		return InternalErrorMessage
	}
	return ""
}

func sleep(ms int) {
	time.Sleep(time.Duration(ms) * time.Millisecond)
}

func alive(pid int) bool {
	err := proc.Kill(pid, "")
	if err == nil {
		return true
	}
	return aserr.Code(err) == "EPERM"
}

func readPid(file string) *int {
	data, err := os.ReadFile(file)
	if err != nil {
		return nil
	}
	value, ok := parseIntPrefix(strings.TrimSpace(string(data)))
	if ok && value > 0 {
		pid := int(value)
		return &pid
	}
	return nil
}

func exists(file string) bool {
	return fileExists(file)
}

func readDelivery(paths TaskPaths, timeoutMs int) string {
	deadline := nowMs() + int64(timeoutMs)
	for {
		value := readJSON(paths.Delivery)
		if m, ok := record(value); ok {
			if mode, ok := m["mode"].(string); ok {
				if mode == "sync" {
					return "sync"
				}
				if mode == "async" {
					return "async"
				}
			}
		}
		if nowMs() >= deadline {
			return "async"
		}
		sleep(25)
	}
}

func sendFrame(target CallbackTarget, frame interface{}) error {
	if err := writeSocket(target.Socket, frame); err != nil {
		code := "callback_failed"
		if aserr.Code(err) == "registration_rejected" {
			code = "registration_rejected"
		}
		return aserr.New(code, "The async-shell host did not accept a frame: "+messageOf(err))
	}
	return nil
}

// CallbackFromEnv is TS callbackFromEnv: null keeps the CLI standalone.
func CallbackFromEnv() *CallbackTarget {
	if unavailable := os.Getenv("PI_ASYNC_SHELL_HOST_ERROR"); unavailable != "" {
		panic(aserr.New("host_unavailable", "The async-shell callback host is unavailable: "+unavailable))
	}
	socket := os.Getenv("PI_AGENT_SOCKET")
	token := os.Getenv("PI_ASYNC_SHELL_TOKEN")
	agentID := os.Getenv("PI_AGENT_ID")
	// Callback intent comes from the endpoint/token pair. With neither set the
	// CLI is standalone; a partial pair or a managed pair without the owning
	// Actor is a configuration error, not a reason to run untracked.
	if socket == "" && token == "" {
		return nil
	}
	if socket == "" || token == "" || agentID == "" {
		panic(aserr.New("host_unavailable", "The async-shell callback environment is incomplete: PI_AGENT_SOCKET, PI_ASYNC_SHELL_TOKEN and PI_AGENT_ID are required together."))
	}
	return &CallbackTarget{Socket: socket, AgentID: agentID, Token: token}
}

// CreateTask is TS createTask.
func createTask(options CreateTaskOptions) ShellResult {
	if options.Pipe {
		if !pipeSupported() {
			panic(aserr.New("pipe_unsupported", "The non-PTY shell backend is not implemented on this platform."))
		}
	} else {
		assertSupported()
	}
	if len(options.Argv) == 0 {
		panic(aserr.New("invalid_command_args", "create requires a command."))
	}
	root := StateRoot()
	if err := private.EnsureDirectory(root); err != nil {
		panic(err)
	}
	var id string
	var dir string
	var directoryIdentity ownershipID
	for {
		entropy := make([]byte, 4)
		if _, err := rand.Read(entropy); err != nil {
			panic(err)
		}
		id = "job_" + hexEncode(entropy)
		created, identity, err := createOwnedDirectory(root, id)
		if err == nil {
			dir = created
			directoryIdentity = identity
			break
		}
		if !os.IsExist(err) {
			panic(err)
		}
	}
	if err := private.EnsureDirectory(dir); err != nil {
		panic(err)
	}
	paths := taskPaths(dir)
	createdAt := nowMs()
	task := taskFile{ID: id, Argv: options.Argv, Cwd: options.Cwd, CreatedAt: createdAt, WaitMs: options.WaitMs, TimeoutMs: options.TimeoutMs, Pipe: options.Pipe}
	writeJSONAtomic(paths.Task, task)
	writePrivateFile(paths.Raw, nil)
	writePrivateFile(paths.Filtered, nil)
	// Identity lives outside the replaceable task directory and is captured from
	// the fd used to allocate that directory, before any backend action.
	if err := recordDirectoryOwnership(root, dir, directoryIdentity); err != nil {
		panic(err)
	}

	if options.Callback != nil {
		r := sendFrame(*options.Callback, AsyncShellRegisterFrame{Kind: AsyncShellKind, AgentID: options.Callback.AgentID, Token: options.Callback.Token, Operation: "register", ID: id, Directory: dir, PID: os.Getpid(), CallID: options.CallID, PTY: !options.Pipe})
		if r != nil {
			state := taskState{ID: id, Status: StatusFailed, ExitCode: nil, CreatedAt: createdAt, FinalizedAt: int64Ptr(nowMs())}
			appendPrivateFile(paths.Filtered, []byte("async-shell: "+messageOf(r)+"\n"))
			writeState(paths, state)
			writePrivateFile(paths.Closed, nil)
			if aserr.Code(r) != "registration_rejected" {
				_ = sendFrame(*options.Callback, AsyncShellCompleteFrame{Kind: AsyncShellKind, AgentID: options.Callback.AgentID, Token: options.Callback.Token, Operation: "complete", ID: id, Notify: false, Result: consumeOutput(paths, state)})
			}
			panic(aserr.New("register_failed", "The async-shell host did not accept the registration of task "+id+": "+messageOf(r)+". The task directory "+dir+" was kept and released; re-running create starts a new task."))
		}
	}

	failed := func(message string) ShellResult {
		status := StatusFailed
		if releaseErr := releaseTaskBackend(dir); releaseErr != nil {
			status = StatusInternalError
			appendPrivateFile(paths.Filtered, []byte("async-shell: cleanup unknown: "+messageOf(releaseErr)+"\n"))
		}
		state := taskState{ID: id, Status: status, ExitCode: nil, CreatedAt: createdAt, FinalizedAt: int64Ptr(nowMs())}
		appendPrivateFile(paths.Filtered, []byte("async-shell: "+message+"\n"))
		writeState(paths, state)
		if status == StatusFailed {
			// A clean no-server failure has no resource fence left.
			writePrivateFile(paths.Closed, nil)
		}
		return consumeOutput(paths, state)
	}

	r := caught(func() {
		selfArgv, selfErr := SelfArgv(dir, "__run")
		if selfErr != nil {
			panic(selfErr)
		}
		if err := markBindUnknown(root, id); err != nil {
			panic(err)
		}
		if options.Pipe {
			// The platform start records its own tree fence before the runner can
			// exist and returns only once that fence is held by the runner.
			started, startErr := startPipeTask(root, dir, paths, selfArgv)
			if startErr != nil {
				// The spawn failed before a contained process existed; record the
				// explicit no-bind outcome so release does not wait for a runner.
				_ = markBindNone(root, id)
				panic(startErr)
			}
			writePrivateFile(paths.RunnerPid, []byte(strconv.Itoa(started.Pid)+"\n"))
			proc.ReapDetached(started.Pid)
			if err := recordBoundPipeOwnership(root, dir, started); err != nil {
				panic(err)
			}
		} else {
			backend.Start(dir, selfArgv, paths.Raw, func() error { return recordBoundOwnership(root, dir) })
		}
		// Go equivalent of node execPath + execArgv + script: the binary re-runs
		// itself with the internal mode and the task directory.
		monitorArgs := []string{"__monitor", dir}
		executable, err := os.Executable()
		if err != nil {
			panic(err)
		}
		monitorPid, startErr := proc.StartDetached(executable, monitorArgs, nil)
		if startErr != nil {
			panic(startErr)
		}
		if monitorPid != nil {
			writePrivateFile(paths.MonitorPid, []byte(strconv.Itoa(*monitorPid)+"\n"))
		}
		if options.Pipe {
			// A pipe command starts only after both supervisors hold the tree
			// fence: a fast command would otherwise outlive the handles that make
			// its exit provable.
			if err := awaitMonitorHandoff(paths); err != nil {
				panic(err)
			}
			writePrivateFile(paths.CaptureOk, nil)
		}
		// The startup linearization point: backend and monitor are both live.
		// Cancel refuses to release before this gate, so a registration-triggered
		// abort can never finalize an unbound task and then let it start.
		writePrivateFile(paths.Started, nil)
	})
	if r != nil {
		if aserr.Code(r) == "session_failed" {
			_ = markBindNone(root, id)
		}
		result := failed(messageOf(r))
		if options.Callback != nil {
			if sendErr := sendFrame(*options.Callback, AsyncShellCompleteFrame{Kind: AsyncShellKind, AgentID: options.Callback.AgentID, Token: options.Callback.Token, Operation: "complete", ID: id, Notify: false, Result: result}); sendErr != nil {
				panic(sendErr)
			}
		}
		panic(aserr.New("start_failed", messageOf(r)))
	}

	decide := func(mode string, state taskState) ShellResult {
		// Exactly one reader consumes the shared cursor per decision: a host
		// delivery must not first advance the cursor with a CLI increment.
		var result ShellResult
		if options.Host {
			if mode == "sync" {
				result = syncResult(paths, state)
			} else {
				result = unreadResult(paths, state)
			}
		} else {
			result = consumeOutput(paths, state)
		}
		delivery, err := json.Marshal(map[string]string{"mode": mode})
		if err != nil {
			panic(err)
		}
		writePrivateFile(paths.Delivery, append(delivery, '\n'))
		return result
	}
	waitDeadline := task.CreatedAt + task.WaitMs
	if task.WaitMs == 0 {
		waitDeadline = task.CreatedAt + StartupWaitMs
	}
	for {
		state := readStateFile(paths, task)
		if state.FinalizedAt != nil {
			return decide("sync", state)
		}
		if options.Foreground {
			// The monitor is the only finalizer. A dead monitor with no terminal
			// state is unknown, not success; return an error and keep the fence.
			if monitorExited(paths) {
				if final := readStateFile(paths, task); final.FinalizedAt != nil {
					return decide("sync", final)
				}
				panic(aserr.New("finalize_unknown", "The task monitor exited before writing a terminal state; the task fence is retained. Inspect task "+task.ID+" before taking further action."))
			}
			if !exists(paths.Closed) {
				sleep(MonitorTickMs / 2)
				continue
			}
		}
		if task.WaitMs == 0 && exists(paths.ChildPid) {
			return decide("async", state)
		}
		if nowMs() >= waitDeadline {
			return decide("async", state)
		}
		sleep(MonitorTickMs / 2)
	}
}

// monitorExited reports whether the recorded monitor process is no longer
// running. It only answers for the foreground waiter; the fence stays untouched.
func monitorExited(paths TaskPaths) bool {
	pid := readPid(paths.MonitorPid)
	if pid == nil {
		return false
	}
	return proc.MonitorExited(*pid)
}

// PollTask is TS pollTask.
func pollTask(dir string, cursor *int64) ShellResult {
	paths := taskPaths(dir)
	task := readTaskFile(paths)
	state := readStateFile(paths, task)
	if cursor != nil {
		explicit := resultOf(paths, state, *cursor)
		writePrivateFile(paths.PollCursor, []byte(strconv.FormatInt(explicit.Cursor, 10)+"\n"))
		return explicit
	}
	return consumeOutput(paths, state)
}

// ReadTask is TS readTask: a replay from cursor (default the beginning); never consumes.
func readTask(dir string, cursor *int64) ShellResult {
	paths := taskPaths(dir)
	task := readTaskFile(paths)
	from := int64(0)
	if cursor != nil {
		from = *cursor
	}
	return resultOf(paths, readStateFile(paths, task), from)
}

// statusTask reports the current cursor and state without returning or
// consuming any transcript bytes.
func statusTask(dir string) ShellResult {
	paths := taskPaths(dir)
	task := readTaskFile(paths)
	return statusResult(paths, readStateFile(paths, task))
}

func requireRunning(paths TaskPaths) taskFile {
	task := readTaskFile(paths)
	if readStateFile(paths, task).Status != StatusRunning {
		panic(aserr.New("task_finished", "Task "+task.ID+" is no longer running."))
	}
	return task
}

func requireInteractive(task taskFile) {
	if task.Pipe {
		panic(aserr.New("input_unsupported", "Task "+task.ID+" runs without a PTY and does not accept send or key input."))
	}
}

// SendInput is TS sendInput.
func sendInput(dir string, input string, enter bool) {
	paths := taskPaths(dir)
	requireInteractive(requireRunning(paths))
	if len([]byte(input)) > MaxSendBytes {
		panic(aserr.New("input_too_large", "Input must not exceed "+formatInt(MaxSendBytes)+" bytes."))
	}
	backend.SendInput(dir, input)
	if enter {
		backend.SendKey(dir, "Enter")
	}
}

var keyPattern = regexp.MustCompile(`^[A-Za-z0-9-]{1,32}$`)

// SendKey is TS sendKey.
func sendKey(dir string, key string) {
	paths := taskPaths(dir)
	requireInteractive(requireRunning(paths))
	if !keyPattern.MatchString(key) {
		panic(aserr.New("invalid_key", "Not a tmux key name: "+key))
	}
	backend.SendKey(dir, key)
}

// CancelTask is TS cancelTask; root defaults to stateRoot().
func cancelTask(dir string, rootArg ...string) {
	root := ""
	if len(rootArg) > 0 {
		root = rootArg[0]
	} else {
		root = StateRoot()
	}
	checked, checkErr := checkedTaskDirectory(dir, root)
	if checkErr != nil {
		panic(checkErr)
	}
	paths := taskPaths(checked)
	cleanupErr := func(err error) {
		panic(aserr.New("cancel_incomplete", "Task "+filepath.Base(checked)+" cleanup is incomplete: "+messageOf(err)))
	}
	// The sidecar and task directory are the ownership root for every later
	// read and signal. Refuse before touching task.json/monitor.pid or signalling
	// a monitor if that identity is not proven.
	verifyCancelOwnership := func() {
		if _, err := verifyTaskOwnership(root, paths.Dir); err != nil {
			cleanupErr(err)
		}
	}
	verifyCancelOwnership()
	if exists(paths.Closed) {
		if err := releaseTaskBackend(paths.Dir); err != nil {
			cleanupErr(err)
		}
		return
	}
	task := readTaskFile(paths)
	writePrivateFile(paths.Cancel, nil)

	// Registration precedes backend startup. Wait for the startup gate before
	// releasing anything: a cancel that arrived with the register frame must not
	// finalize the bind-none record and then let create start the task behind it.
	if !exists(paths.Started) && !exists(paths.Closed) {
		if monitorPid := readPid(paths.MonitorPid); monitorPid == nil || !alive(*monitorPid) {
			if !waitForStartup(paths, StartupGateWaitMs) {
				cleanupErr(aserr.New("startup_unknown", "the task did not finish starting; no release is attempted"))
			}
		}
	}

	// The monitor is the only finalizer while it is provably alive. Do not act
	// destructively in parallel with it: wait for its closed marker first.
	monitorPid := readPid(paths.MonitorPid)
	if monitorPid != nil && alive(*monitorPid) {
		// Wait without destructive action while the monitor may still finalize.
		if waitForClose(paths, CancelWaitMs, *monitorPid) {
			if err := releaseTaskBackend(paths.Dir); err != nil {
				cleanupErr(err)
			}
			return
		}
		if exists(paths.Closed) {
			if err := releaseTaskBackend(paths.Dir); err != nil {
				cleanupErr(err)
			}
			return
		}
		// Re-prove ownership immediately before SIGKILL; the pid or task
		// directory may have been reused/replaced during the wait. Unknown/false
		// never signals. A monitor that exited without closing leaves no live
		// finalizer, so release can run.
		if alive(*monitorPid) {
			verifyCancelOwnership()
			owned := false
			_ = caught(func() {
				owned = backend.OwnsProcessWithin(*monitorPid, "__monitor", paths.Dir, CancelControlTimeoutMs)
			})
			if !owned {
				if alive(*monitorPid) {
					cleanupErr(aserr.New("monitor_unknown", "the monitor ownership is not proven after the wait"))
				}
			} else {
				// The ownership call above can take up to 5s; re-read the task
				// directory/sidecar identity immediately before the signal too.
				verifyCancelOwnership()
				_ = caught(func() { _ = proc.Kill(*monitorPid, "SIGKILL") })
				deadline := nowMs() + 2000
				for alive(*monitorPid) && nowMs() < deadline {
					sleep(10)
				}
				if alive(*monitorPid) {
					cleanupErr(aserr.New("monitor_alive", "the monitor did not exit after SIGKILL"))
				}
			}
		}
	}

	// No live monitor owns finalization now: one release path, no retry.
	if err := releaseTaskBackend(paths.Dir); err != nil {
		cleanupErr(err)
	}
	state := readStateFile(paths, task)
	if state.Status == StatusRunning {
		writeState(paths, taskState{ID: task.ID, Status: StatusCancelled, ExitCode: nil, CreatedAt: task.CreatedAt, FinalizedAt: int64Ptr(nowMs())})
	}
	writePrivateFile(paths.Closed, nil)
}

// waitForStartup waits until create has either recorded the post-start gate or
// a terminal state, so cancel never releases a task that is still starting.
func waitForStartup(paths TaskPaths, timeoutMs int) bool {
	deadline := nowMs() + int64(timeoutMs)
	for nowMs() < deadline {
		if exists(paths.Started) || exists(paths.Closed) {
			return true
		}
		if monitorPid := readPid(paths.MonitorPid); monitorPid != nil && alive(*monitorPid) {
			return true
		}
		sleep(MonitorTickMs)
	}
	return exists(paths.Started) || exists(paths.Closed)
}

func waitForClose(paths TaskPaths, timeoutMs int, monitorPid int) bool {
	deadline := nowMs() + int64(timeoutMs)
	for nowMs() < deadline {
		if exists(paths.Closed) {
			return true
		}
		if monitorPid > 0 && !alive(monitorPid) {
			// Monitor writes closed before exiting; re-check after exit so a
			// clean finalization racing the liveness probe is still observed,
			// while a monitor that exited without closing stops waiting early.
			return exists(paths.Closed)
		}
		sleep(MonitorTickMs)
	}
	return exists(paths.Closed)
}

func writeExit(paths TaskPaths, exit exitFile) {
	_ = caught(func() { writeJSONAtomic(paths.Exit, exit) })
}

// RunnerMain is TS runnerMain: the pane process that waits for capture, then runs.
// A panic here would otherwise kill the command with no status; the boundary
// reports it through exit.json so the monitor can finalize a failure.
func RunnerMain(dir string) (exit int) {
	paths := taskPaths(dir)
	defer func() {
		if recovered := recover(); recovered != nil {
			message := "internal error: " + messageOf(recovered)
			_ = caught(func() {
				writeExit(paths, exitFile{Code: nil, Signal: nil, Error: strPtr(message), InternalError: true})
			})
			os.Stderr.WriteString("pi-job: " + message + "\n")
			exit = 1
		}
	}()
	task := readTaskFile(paths)
	writePrivateFile(paths.RunnerPid, []byte(strconv.Itoa(os.Getpid())+"\n"))
	if task.Pipe {
		// A pipe command may only start inside the platform's tree fence: the
		// runner joins that fence, proves the assignment and holds it while the
		// command runs. A refusal starts nothing.
		release, containErr := supervisePipeRunner(StateRoot(), dir, paths)
		if containErr != nil {
			writeExit(paths, exitFile{Code: nil, Signal: nil, Error: strPtr(messageOf(containErr))})
			return 1
		}
		defer release()
	}

	captureDeadline := nowMs() + CaptureWaitMs
	for !exists(paths.CaptureOk) {
		if nowMs() > captureDeadline {
			writeExit(paths, exitFile{Code: nil, Signal: nil, Error: strPtr("capture did not start")})
			return 1
		}
		// A PTY runner announces itself through the pane capture; a pipe runner's
		// stdout is already the capture file, so it must not inject the marker.
		if !task.Pipe {
			os.Stdout.WriteString(CaptureMarker)
		}
		sleep(40)
	}

	var child *exec.Cmd
	r := caught(func() {
		command, commandErr := proc.ChildCommandFor(task.Argv, environ(), task.Cwd)
		if commandErr != nil {
			panic(commandErr)
		}
		child = exec.Command(command.File, command.Args...)
		if task.Pipe {
			// Non-PTY stdin is EOF: a nil Stdin is the null device, never the
			// runner's terminal. stdout and stderr share one file description so
			// their bytes keep write order in raw.log.
			child.Stdin = nil
		} else {
			child.Stdin = os.Stdin
		}
		child.Stdout = os.Stdout
		child.Stderr = os.Stderr
		child.Dir = task.Cwd
		if CallbackFromEnv() != nil {
			child.Env = append(child.Environ(), TaskIDEnv+"="+task.ID)
		}
		if command.Verbatim {
			proc.ApplyVerbatim(child, command.File, command.Args)
		}
		if err := child.Start(); err != nil {
			panic(err)
		}
	})
	if r != nil {
		writeExit(paths, exitFile{Code: nil, Signal: nil, Error: strPtr(messageOf(r))})
		return 1
	}
	if child.Process != nil {
		writePrivateFile(paths.ChildPid, []byte(strconv.Itoa(child.Process.Pid)+"\n"))
	}

	// A stop signal must not leave same-group members behind. Once this runner -
	// the group leader - exits, neither the terminal backend nor the monitor can
	// re-prove ownership of the group, so the stop is finished here instead: the
	// leader forwards the stop, keeps the leader present for the bounded grace,
	// and removes the whole group. The group therefore never outlives the proof
	// that authorized its termination.
	stopSignals := make(chan string, 1)
	proc.InstallStopHandlers(func(signal string) {
		select {
		case stopSignals <- signal:
		default:
		}
	})
	waited := make(chan error, 1)
	go func() { waited <- child.Wait() }()

	finishStop := func(signal string) {
		writeExit(paths, exitFile{Code: nil, Signal: &signal, Error: nil})
		terminateRunnerGroup(child.Process)
		// The direct child exiting is not proof that the group is empty: a shell
		// that does not trap the stop dies at once while the children it started
		// keep running. The leader owns the group, so the group is removed after
		// the same bounded grace; exiting earlier would leave members that no
		// later kill could prove.
		grace := time.Now().Add(time.Duration(runnerStopGraceMs) * time.Millisecond)
		select {
		case <-waited:
			if rest := time.Until(grace); rest > 0 {
				time.Sleep(rest)
			}
		case <-time.After(time.Duration(runnerStopGraceMs) * time.Millisecond):
		}
		if killRunnerGroup() {
			// The group SIGKILL ends this runner as well; the bounded sleep only
			// covers a signal that was not delivered.
			sleep(runnerKillWaitMs)
		}
	}

	var waitErr error
	select {
	case waitErr = <-waited:
		// A stop that raced the command's own exit still owns the group removal.
		select {
		case signal := <-stopSignals:
			finishStop(signal)
			return 0
		default:
		}
	case signal := <-stopSignals:
		finishStop(signal)
		return 0
	}
	state := child.ProcessState
	if state == nil {
		writeExit(paths, exitFile{Code: nil, Signal: nil, Error: strPtr(messageOf(waitErr))})
		return 1
	}
	code, signal := proc.DescribeExit(state)
	writeExit(paths, exitFile{Code: code, Signal: signal, Error: nil})
	// The command exited, but its group may still have members: a descendant that
	// outlives the shell is still this task's tree, and once this leader exits no
	// later kill can prove the group. Keep the leader while the group has others
	// so a cancel or the deadline can still stop it; the monitor bounds the hold
	// through its drain and release.
	for runnerGroupHasOthers() && !exists(paths.Closed) {
		select {
		case stopSignal := <-stopSignals:
			finishStop(stopSignal)
			return 0
		case <-time.After(time.Duration(runnerHoldPollMs) * time.Millisecond):
		}
	}
	return 0
}

// drainCapture pumps the task capture until the task's own tree is proven gone
// and no new bytes arrived for DrainQuietMs, or until DrainLimitMs bounds the
// wait. Liveness keeps coming from fresh probes: a quiet capture never proves the
// tree finished, and a cached answer must not cut off output a live tree writes
// later. stopPending is asked every tick, and a probe answers it even while the
// capture is still growing, so an expired deadline cannot be outlived by output;
// it reports whether the stop authority now owns a tree that is still active.
func drainCapture(pump func() bool, treeAlive func() bool, stopPending func() bool, now func() int64, wait func(int)) (stopped bool) {
	startedAt := now()
	lastGrowth := startedAt
	nextProbe := int64(0)
	stopSeen := false
	for {
		if pump() {
			lastGrowth = now()
		}
		at := now()
		quiet := at-lastGrowth >= DrainQuietMs
		stop := stopPending()
		if stop && !stopSeen {
			// The first observation of a pending stop bypasses the probe throttle:
			// a deadline that expires inside one probe window must not be lost to a
			// drain that ends at its limit first.
			stopSeen = true
			nextProbe = 0
		}
		if (quiet || stop) && at >= nextProbe {
			nextProbe = at + DrainProbeMs
			alive := treeAlive()
			if stop && alive {
				return true
			}
			if quiet && !alive {
				// A tree that already exited is only flushing its final bytes; the
				// terminal status it reported stays the task's status.
				return false
			}
		}
		if at-startedAt > DrainLimitMs {
			return false
		}
		wait(25)
	}
}

// MonitorMain owns the detached per-task monitor. Panic reporting and cleanup
// are best effort; internal_error reports failure without claiming cleanup.
// An unknown delivery outcome is never replayed.
func MonitorMain(dir string) {
	paths := taskPaths(dir)
	frameAttempted := false
	var task taskFile
	var written *transcript
	defer func() {
		// The transcript closes after a panic path has appended its reminder.
		defer func() {
			if written != nil {
				written.Close()
			}
		}()
		if recovered := recover(); recovered != nil {
			safe := safeReadTask(paths)
			message := "internal error: " + messageOf(recovered)
			if written != nil {
				_ = caught(func() { _ = written.Append("async-shell: " + message + "\n") })
			}
			state := taskState{ID: safe.ID, Status: StatusInternalError, ExitCode: nil, CreatedAt: safe.CreatedAt, FinalizedAt: int64Ptr(nowMs())}
			_ = caught(func() { writeState(paths, state) })
			if releaseErr := releaseTaskBackend(dir); releaseErr != nil {
				if written != nil {
					_ = caught(func() { _ = written.Append("async-shell: cleanup unknown: " + messageOf(releaseErr) + "\n") })
				}
			}
			if !frameAttempted {
				var callback *CallbackTarget
				_ = caught(func() { callback = CallbackFromEnv() })
				if callback != nil {
					frameAttempted = true
					var result ShellResult
					if caught(func() { result = statusResult(paths, state) }) == nil {
						_ = sendFrame(*callback, AsyncShellCompleteFrame{Kind: AsyncShellKind, AgentID: callback.AgentID, Token: callback.Token, Operation: "complete", ID: state.ID, Notify: true, Result: result})
					}
				}
			}
		}
	}()
	written = openTranscriptOrPanic(paths)
	if exists(paths.Closed) {
		return
	}
	task = readTaskFile(paths)
	writeState(paths, taskState{ID: task.ID, Status: StatusRunning, ExitCode: nil, CreatedAt: task.CreatedAt, FinalizedAt: nil})

	filter := NewOutputFilter()
	var rawOffset int64
	probe := ""
	captureOk := false
	lastGrowth := nowMs()
	lastFlush := nowMs()
	cancelled := false
	timedOut := false
	closing := false

	pump := func() bool {
		handle, err := os.Open(paths.Raw)
		if err != nil {
			return false
		}
		defer handle.Close()
		grew := false
		info, err := handle.Stat()
		if err != nil {
			return false
		}
		size := info.Size()
		for {
			if rawOffset >= size {
				break
			}
			want := minInt64(ReadChunkBytes, size-rawOffset)
			buffer := make([]byte, int(want))
			read, _ := handle.ReadAt(buffer, rawOffset)
			if read <= 0 {
				break
			}
			rawOffset += int64(read)
			grew = true
			chunk := buffer[:read]
			probe = lastN(probe+string(chunk), 256)
			if !captureOk && strings.Contains(probe, CaptureMarker) {
				captureOk = true
				writePrivateFile(paths.CaptureOk, nil)
			}
			text := filter.Write(chunk)
			if text != "" {
				mustAppend(written, text)
			}
		}
		return grew
	}

	flushPending := func(force bool) {
		if !force && (nowMs()-lastGrowth < QuietFlushMs || nowMs()-lastFlush < QuietFlushMs) {
			return
		}
		text := filter.Flush()
		if text != "" {
			mustAppend(written, text)
		}
		lastFlush = nowMs()
	}

	// The monitor holds the platform's tree fence for its whole life: that keeps
	// the exit proof positive after the runner is gone, and on Windows it keeps
	// the job from killing a still-running command when the runner exits.
	pipeAlive := func() bool { return false }
	releasePipeFence := func() {}
	if task.Pipe {
		pipeAlive, releasePipeFence = pipeSupervise(paths)
	}
	defer releasePipeFence()
	paneAlive := func() bool {
		if task.Pipe {
			return pipeAlive()
		}
		return ptyTreeAlive(paths)
	}

	released := false
	var releaseErr error

	finish := func() {
		// The release is the single terminal authority for both backends: it
		// verifies the backend identity, proves the task's own tree gone, removes
		// only the recorded socket and records the cleaned fact once. A cancel or
		// timeout therefore stops the tree through that same path - before the
		// drain, and again if one first becomes ripe during it - instead of running
		// a second teardown next to it, and the stop is bounded by the tree's real
		// exit rather than by DrainLimitMs.
		stopTree := func() {
			if released {
				return
			}
			released = true
			releaseErr = releaseTaskBackend(dir)
		}
		if cancelled || timedOut {
			stopTree()
		}
		// The stop authority stays in force for the whole drain: while the tracked
		// tree is still active, a cancel or the total timeout ends it instead of
		// letting output outlive the deadline. A tree that already exited only
		// flushes its final bytes, so its reported status is preserved.
		stopApplied := cancelled || timedOut
		stopPending := func() bool {
			if stopApplied {
				return false
			}
			if exists(paths.Cancel) {
				return true
			}
			return task.TimeoutMs != nil && nowMs() >= task.CreatedAt+*task.TimeoutMs
		}
		applyStop := func() {
			if !cancelled && exists(paths.Cancel) {
				cancelled = true
			}
			if !timedOut && task.TimeoutMs != nil && nowMs() >= task.CreatedAt+*task.TimeoutMs {
				timedOut = true
			}
			stopApplied = true
		}
		if drainCapture(pump, paneAlive, stopPending, nowMs, sleep) {
			applyStop()
			stopTree()
			drainCapture(pump, paneAlive, func() bool { return false }, nowMs, sleep)
		}
		pump()
		flushPending(true)

		status := StatusFailed
		var exitCode *int
		if cancelled {
			status = StatusCancelled
		} else if timedOut {
			status = StatusTimedOut
		} else if exit := asExitFile(readJSON(paths.Exit)); exit != nil {
			if exit.Code != nil {
				exitCode = exit.Code
			}
			if exit.Error == nil && exitCode != nil && *exitCode == 0 && exit.Signal == nil {
				status = StatusCompleted
			} else {
				status = StatusFailed
			}
			if exit.InternalError {
				status = StatusInternalError
			}
			if exit.Error != nil {
				mustAppend(written, "async-shell: "+*exit.Error+"\n")
			}
			if exit.Signal != nil {
				mustAppend(written, "async-shell: terminated by "+*exit.Signal+"\n")
			}
		} else {
			mustAppend(written, "async-shell: the task exited without reporting a status\n")
		}

		stopTree()
		if releaseErr != nil {
			status = StatusInternalError
			exitCode = nil
			mustAppend(written, "async-shell: cleanup unknown: "+messageOf(releaseErr)+"\n")
		}
		finalizedAt := nowMs()
		state := taskState{ID: task.ID, Status: status, ExitCode: exitCode, CreatedAt: task.CreatedAt, FinalizedAt: int64Ptr(finalizedAt)}
		writeState(paths, state)

		callback := CallbackFromEnv()
		if callback != nil {
			decision := readDelivery(paths, DecisionWaitMs)
			// A synchronised delivery already owns the transcript, so only an
			// asynchronous one reads and consumes the unread window here.
			var result ShellResult
			if decision == "async" {
				result = unreadResult(paths, state)
			} else {
				result = statusResult(paths, state)
			}
			frameAttempted = true
			_ = sendFrame(*callback, AsyncShellCompleteFrame{Kind: AsyncShellKind, AgentID: callback.AgentID, Token: callback.Token, Operation: "complete", ID: task.ID, Notify: decision == "async", Result: result})
		}
		if status != StatusInternalError {
			writePrivateFile(paths.Closed, nil)
		}
	}

	for {
		if pump() {
			lastGrowth = nowMs()
		} else {
			flushPending(false)
		}

		if exists(paths.Cancel) {
			cancelled = true
		}
		if !cancelled && task.TimeoutMs != nil && nowMs() >= task.CreatedAt+*task.TimeoutMs {
			timedOut = true
		}
		if (cancelled || timedOut) && !closing {
			closing = true
		}

		if !closing {
			exitValue := readJSON(paths.Exit)
			reported := false
			if m, ok := record(exitValue); ok {
				_, reported = m["code"]
			}
			runnerPid := readPid(paths.RunnerPid)
			runnerGone := runnerPid != nil && !alive(*runnerPid) && !reported
			if reported || runnerGone {
				closing = true
			}
		}
		if closing {
			finish()
			return
		}
		sleep(MonitorTickMs)
	}
}

func asExitFile(value interface{}) *exitFile {
	m, ok := record(value)
	if !ok {
		return nil
	}
	if _, has := m["code"]; !has {
		return nil
	}
	exit := exitFile{}
	exit.InternalError, _ = m["internalError"].(bool)
	if number, ok := m["code"].(float64); ok {
		v := int(number)
		exit.Code = &v
	}
	if signal, ok := m["signal"].(string); ok {
		exit.Signal = &signal
	}
	if message, ok := m["error"].(string); ok {
		exit.Error = &message
	}
	return &exit
}

// ---- local helpers (direct language mappings) ----

func caught(fn func()) (recovered interface{}) {
	defer func() { recovered = recover() }()
	fn()
	return nil
}

func nowMs() int64 { return time.Now().UnixMilli() }

func minInt64(left int64, right int64) int64 {
	if left < right {
		return left
	}
	return right
}

func lastN(value string, count int) string {
	if len(value) <= count {
		return value
	}
	return value[len(value)-count:]
}

func strPtr(value string) *string { return &value }

// Public entry points return errors. They are the only bridge that converts a
// remaining engine panic into an error; the CLI formats it at Main.
func TaskDirectory(id string, root string) (directory string, err error) {
	defer aserr.Recover(&err)
	directory = taskDirectory(id, root)
	return directory, nil
}

func CreateTask(options CreateTaskOptions) (result ShellResult, err error) {
	defer aserr.Recover(&err)
	result = createTask(options)
	return result, nil
}

func PollTask(dir string, cursor *int64) (result ShellResult, err error) {
	defer aserr.Recover(&err)
	result = pollTask(dir, cursor)
	return result, nil
}

func ReadTask(dir string, cursor *int64) (result ShellResult, err error) {
	defer aserr.Recover(&err)
	result = readTask(dir, cursor)
	return result, nil
}

// StatusTask returns a non-consuming status result. Host acknowledgements use
// it so a successful input call never advances the caller's output cursor.
func StatusTask(dir string) (result ShellResult, err error) {
	defer aserr.Recover(&err)
	result = statusTask(dir)
	return result, nil
}

// WindowTask returns and consumes the model-visible unread window. The host uses
// it where the result is a model delivery rather than a CLI increment.
func WindowTask(dir string) (result ShellResult, err error) {
	defer aserr.Recover(&err)
	paths := taskPaths(dir)
	task := readTaskFile(paths)
	result = unreadResult(paths, readStateFile(paths, task))
	return result, nil
}

func SendInput(dir string, input string, enter bool) (err error) {
	defer aserr.Recover(&err)
	sendInput(dir, input, enter)
	return nil
}

func SendKey(dir string, key string) (err error) {
	defer aserr.Recover(&err)
	sendKey(dir, key)
	return nil
}

func CancelTask(dir string, rootArg ...string) (err error) {
	defer aserr.Recover(&err)
	cancelTask(dir, rootArg...)
	return nil
}
