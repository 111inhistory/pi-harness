package asyncshell

import (
	"strings"
)

// output.go translates src/async-shell/output.ts (OutputFilter).
//
// Member map (TS -> Go):
//
//	#decoder      -> decoder     (*utf8Decoder, decoder.go)
//	#state        -> state
//	#line         -> line
//	#returned     -> returned
//	#afterReturn  -> afterReturn
//	#pending      -> pending
//	write(chunk)  -> Write(chunk []byte) string
//	flush()       -> Flush() string
//	#take()       -> take()
//	#newline()    -> newline()
//	#text(input)  -> text(input string) string
//	#escape(char) -> escape(char rune) filterState
//	#visible      -> visible(char rune)
//
// Bytes are decoded incrementally by utf8Decoder (decoder.go) with Node
// StringDecoder semantics: an incomplete trailing sequence is held across
// writes and a completed ill-formed sequence uses U+FFFD replacement.

const (
	escRune = '\u001b'
	belRune = '\u0007'
)

// filterState is TS `type State`.
type filterState string

const (
	stateText        filterState = "text"
	stateEscape      filterState = "escape"
	stateEscapeFinal filterState = "escape-final"
	stateCSI         filterState = "csi"
	stateOSC         filterState = "osc"
	stateOSCEscape   filterState = "osc-escape"
)

// OutputFilter is the incremental terminal-transcript filter (TS: OutputFilter).
type OutputFilter struct {
	decoder     *utf8Decoder
	state       filterState
	line        []rune
	returned    []rune
	afterReturn bool
	pending     strings.Builder
}

// NewOutputFilter is TS `new OutputFilter()` (default UTF-8 decoder).
func NewOutputFilter() *OutputFilter {
	return &OutputFilter{decoder: newUTF8Decoder()}
}

// Write feeds raw bytes; returns the transcript text that is ready to append (TS write()).
func (f *OutputFilter) Write(chunk []byte) string {
	return f.text(f.decoder.write(chunk))
}

// Flush emits text that is still waiting for a newline, as the stream has gone quiet (TS flush()).
func (f *OutputFilter) Flush() string {
	if f.afterReturn {
		f.line = f.returned
		f.returned = nil
		f.afterReturn = false
	}
	if len(f.line) > 0 {
		f.pending.WriteString(string(f.line))
		f.line = nil
	}
	return f.take()
}

func (f *OutputFilter) take() string {
	text := f.pending.String()
	f.pending.Reset()
	return text
}

func (f *OutputFilter) newline() {
	line := f.line
	if f.afterReturn {
		line = f.returned
	}
	f.pending.WriteString(string(line))
	f.pending.WriteByte('\n')
	f.line = nil
	f.returned = nil
	f.afterReturn = false
}

func (f *OutputFilter) text(input string) string {
	for _, char := range input {
		switch f.state {
		case stateEscape:
			f.state = f.escape(char)
		case stateEscapeFinal:
			f.state = stateText
		case stateCSI:
			if char >= '\u0040' && char <= '\u007e' {
				f.state = stateText
			}
		case stateOSC:
			switch char {
			case belRune:
				f.state = stateText
			case escRune:
				f.state = stateOSCEscape
			}
		case stateOSCEscape:
			if char == '\\' {
				f.state = stateText
			} else {
				f.state = stateOSC
			}
		default:
			f.visible(char)
		}
	}
	return f.take()
}

func (f *OutputFilter) escape(char rune) filterState {
	if char == '[' {
		return stateCSI
	}
	if char == ']' || char == 'P' || char == '^' || char == '_' {
		return stateOSC
	}
	// Charset and other designated sequences carry one final byte.
	if char == '(' || char == ')' || char == '#' || char == '%' {
		return stateEscapeFinal
	}
	return stateText
}

func (f *OutputFilter) visible(char rune) {
	if char == escRune {
		f.state = stateEscape
		return
	}
	if f.afterReturn {
		if char == '\n' {
			f.newline()
			return
		}
		// The carriage return overwrote the previous line: it is gone.
		f.returned = nil
		f.afterReturn = false
	}
	switch char {
	case '\n':
		f.newline()
		return
	case '\r':
		f.returned = f.line
		f.line = nil
		f.afterReturn = true
		return
	case '\b':
		// TS: [...line].slice(0, -1) removes the last code point.
		if len(f.line) > 0 {
			f.line = f.line[:len(f.line)-1]
		}
		return
	case '\t':
		f.line = append(f.line, char)
		return
	default:
	}
	if char < 0x20 || char == 0x7f {
		return
	}
	f.line = append(f.line, char)
}
