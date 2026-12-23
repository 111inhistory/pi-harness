package asyncshell

import (
	"io"
	"os"
	"strings"
	"unicode"
	"unicode/utf8"

	"pijob/internal/asyncshell/aserr"
)

const (
	TaskIDEnv             = "PI_ASYNC_SHELL_TASK_ID"
	MaxNotifyMessageBytes = 4 * 1024
	MaxNotifyKeyBytes     = 64
)

// Resolve the lease before reading stdin. A standalone invocation should fail
// immediately even if its input is an open terminal or a long-lived pipe.
func notify(args []string) error {
	callback := CallbackFromEnv()
	id := os.Getenv(TaskIDEnv)
	if callback == nil || !IsTaskID(id) {
		return aserr.New("host_unavailable", "notify requires a managed Shell Job.")
	}
	frame := AsyncShellNotifyFrame{
		Kind: AsyncShellKind, Operation: "notify", ID: id,
		AgentID: callback.AgentID, Token: callback.Token,
	}
	for len(args) > 0 && strings.HasPrefix(args[0], "-") && args[0] != "-" {
		option := args[0]
		args = args[1:]
		if option == "--" {
			break
		}
		switch option {
		case "--time":
			frame.Time = true
		case "--if-idle":
			frame.IfIdle = true
		case "--key":
			if len(args) == 0 || args[0] == "" || len(args[0]) > MaxNotifyKeyBytes || !utf8.ValidString(args[0]) ||
				strings.IndexFunc(args[0], unicode.IsControl) >= 0 || strings.ContainsAny(args[0], "\u2028\u2029") {
				return aserr.New("invalid_key", "Invalid notification key.")
			}
			frame.Key, args = args[0], args[1:]
		default:
			return aserr.New("invalid_command_args", "Unknown notify option.")
		}
	}
	if (frame.IfIdle && frame.Key != "") || len(args) > 1 || (len(args) == 0 && !frame.IfIdle) {
		return aserr.New("invalid_command_args", "Invalid notify arguments.")
	}
	if len(args) == 1 {
		frame.Message = args[0]
		if frame.Message == "-" {
			// The extra byte distinguishes an exact fit from truncated input.
			data, err := io.ReadAll(io.LimitReader(os.Stdin, MaxNotifyMessageBytes+1))
			if err != nil {
				return err
			}
			frame.Message = string(data)
		}
		if frame.Message == "" || len(frame.Message) > MaxNotifyMessageBytes || !utf8.ValidString(frame.Message) {
			return aserr.New("invalid_command_args", "Invalid notification body.")
		}
	}
	return sendFrame(*callback, frame)
}
