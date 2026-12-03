package asyncshell

import "testing"

// fakeDrainClock drives drainCapture deterministically instead of sleeping.
type fakeDrainClock struct{ now int64 }

func (c *fakeDrainClock) advance(ms int) { c.now += int64(ms) }
func (c *fakeDrainClock) millis() int64  { return c.now }

func neverPending() bool { return false }

// A quiet capture with a live tree must not end the drain: liveness keeps
// arriving only from fresh probes, and an answer is never cached across ticks.
func TestDrainCaptureKeepsDrainingWhileTheTreeRuns(t *testing.T) {
	clock := &fakeDrainClock{}
	const liveProbes = 3
	var probeTimes []int64
	treeAlive := func() bool {
		probeTimes = append(probeTimes, clock.millis())
		return len(probeTimes) <= liveProbes
	}
	drainCapture(func() bool { return false }, treeAlive, neverPending, clock.millis, clock.advance)
	if len(probeTimes) != liveProbes+1 {
		t.Fatalf("drain probed %d times, want %d: a quiet capture with a live tree must keep draining",
			len(probeTimes), liveProbes+1)
	}
	for index := 1; index < len(probeTimes); index++ {
		if gap := probeTimes[index] - probeTimes[index-1]; gap < int64(DrainProbeMs) {
			t.Fatalf("probes %d and %d are %dms apart; the probe must stay throttled to %dms",
				index-1, index, gap, DrainProbeMs)
		}
	}
}

// A capture that keeps growing still ends at the drain limit: the quiet window
// is a floor, not an unbounded wait.
func TestDrainCaptureEndsAtTheLimitWhileGrowing(t *testing.T) {
	clock := &fakeDrainClock{}
	probes := 0
	stopped := drainCapture(func() bool { return true }, func() bool { probes++; return true }, neverPending, clock.millis, clock.advance)
	if stopped {
		t.Fatal("drain reported a stop while the stop authority was idle")
	}
	if probes != 0 {
		t.Fatalf("drain probed %d times while the capture kept growing", probes)
	}
	if clock.millis() <= int64(DrainLimitMs) {
		t.Fatalf("drain ended at %dms, want past the %dms limit", clock.millis(), DrainLimitMs)
	}
}

// A proven-dead tree ends the drain at the first quiet window.
func TestDrainCaptureEndsOnTheFirstDeadProbe(t *testing.T) {
	clock := &fakeDrainClock{}
	probes := 0
	drainCapture(func() bool { return false }, func() bool { probes++; return false }, neverPending, clock.millis, clock.advance)
	if probes != 1 {
		t.Fatalf("drain probed %d times for a dead tree, want 1", probes)
	}
	if clock.millis() != int64(DrainQuietMs) {
		t.Fatalf("drain ended at %dms, want the %dms quiet window", clock.millis(), DrainQuietMs)
	}
}

// The stop authority is applied while the tree is still active even though the
// capture keeps growing: an expired deadline must not be outlived by output.
func TestDrainCaptureAppliesTheStopWhileTheTreeWrites(t *testing.T) {
	clock := &fakeDrainClock{}
	const deadlineMs = 200
	stopPending := func() bool { return clock.millis() >= deadlineMs }
	stopped := drainCapture(func() bool { return true }, func() bool { return true }, stopPending, clock.millis, clock.advance)
	if !stopped {
		t.Fatal("drain ended without applying the stop authority to a live, writing tree")
	}
	if clock.millis() > deadlineMs+DrainProbeMs {
		t.Fatalf("drain applied the stop at %dms, want within one probe window of %dms", clock.millis(), deadlineMs)
	}
}

// A tree that already exited keeps its reported status: growing capture bytes
// are the dead tree's final flush, so the pending deadline is not applied.
func TestDrainCapturePreservesStatusWhileFlushingAProvenExit(t *testing.T) {
	clock := &fakeDrainClock{}
	const lastGrowthMs = 600
	stopPending := func() bool { return true }
	pump := func() bool { return clock.millis() < lastGrowthMs }
	stopped := drainCapture(pump, func() bool { return false }, stopPending, clock.millis, clock.advance)
	if stopped {
		t.Fatal("drain applied a stop to a tree that was already proven gone")
	}
	if clock.millis() < lastGrowthMs+DrainQuietMs {
		t.Fatalf("drain ended at %dms, want to flush until %dms", clock.millis(), lastGrowthMs+DrainQuietMs)
	}
}

// A stop first observed inside one probe window of the drain limit still wins:
// the monotonic clock comparison is not a substitute for a fresh liveness answer.
func TestDrainCaptureAppliesAStopObservedNearTheLimit(t *testing.T) {
	clock := &fakeDrainClock{}
	const stopAtMs = 4_950
	// One early growth puts the quiet probes on a 200ms grid offset from the
	// limit, so the last probe is throttled past the limit.
	pump := func() bool { return clock.millis() == 125 }
	stopPending := func() bool { return clock.millis() >= stopAtMs }
	stopped := drainCapture(pump, func() bool { return true }, stopPending, clock.millis, clock.advance)
	if !stopped {
		t.Fatalf("drain ended at %dms without applying the stop first observed at %dms", clock.millis(), stopAtMs)
	}
	if clock.millis() > stopAtMs+DrainProbeMs {
		t.Fatalf("stop applied at %dms, want the first observation at %dms", clock.millis(), stopAtMs)
	}
}
