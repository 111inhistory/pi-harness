package asyncshell

import (
	"bytes"
	"testing"
)

func TestOutputFilterPreservesLongLinesWithBoundedAllocations(t *testing.T) {
	const lineBytes = 64 * 1024
	input := append(bytes.Repeat([]byte{'x'}, lineBytes), '\n')

	filter := NewOutputFilter()
	if got := filter.Write(input); !bytes.Equal([]byte(got), input) {
		t.Fatalf("filtered long line changed: got %d bytes, want %d", len(got), len(input))
	}

	allocs := testing.AllocsPerRun(5, func() {
		filter := NewOutputFilter()
		if got := filter.Write(input); len(got) != len(input) {
			t.Fatalf("filtered long line has %d bytes, want %d", len(got), len(input))
		}
	})
	if allocs > 512 {
		t.Fatalf("long-line filtering allocated %.0f objects; expected bounded growth", allocs)
	}
}

func TestOutputFilterRetainsRuneAndCarriageReturnSemantics(t *testing.T) {
	filter := NewOutputFilter()
	got := filter.Write([]byte("你好\b!\r重\n"))
	if got != "重\n" {
		t.Fatalf("unexpected filtered text: %q", got)
	}
}
