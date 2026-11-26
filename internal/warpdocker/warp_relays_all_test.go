package warpdocker

import (
	"context"
	"testing"
	"time"
)

func TestRekeyAllRotatesEveryRelay(t *testing.T) {
	fr := &fakeRunner{}
	m := newTestManager(testConfig(3), fr, nil, nil, time.Now)

	if got := m.RekeyAll(context.Background()); got != 3 {
		t.Fatalf("RekeyAll = %d, want 3", got)
	}

	deadline := time.Now().Add(2 * time.Second)
	for {
		m.mu.Lock()
		done := 0
		for i := 1; i <= 3; i++ {
			if !m.relays[i].lastRotation.IsZero() {
				done++
			}
		}
		m.mu.Unlock()
		if done == 3 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("relays rotated = %d, want 3", done)
		}
		time.Sleep(time.Millisecond)
	}

	for i := 1; i <= 3; i++ {
		name := m.cfg.ContainerName(i)
		if calls := fr.matching("exec", name, "rm", "-f"); len(calls) != 1 {
			t.Fatalf("exec rm for %s = %d, want 1", name, len(calls))
		}
		if calls := fr.matching("restart", name); len(calls) != 1 {
			t.Fatalf("restart for %s = %d, want 1", name, len(calls))
		}
	}
}

func TestRekeyAllClosedReturnsZero(t *testing.T) {
	fr := &fakeRunner{}
	m := newTestManager(testConfig(3), fr, nil, nil, time.Now)
	m.Close()

	if got := m.RekeyAll(context.Background()); got != 0 {
		t.Fatalf("RekeyAll after Close = %d, want 0", got)
	}
	if calls := fr.matching("restart"); len(calls) != 0 {
		t.Fatalf("restart calls after Close = %d, want 0", len(calls))
	}
}
