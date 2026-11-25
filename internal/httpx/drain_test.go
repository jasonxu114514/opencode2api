package httpx

import (
	"io"
	"strings"
	"testing"
	"time"
)

type countingReader struct {
	r io.Reader
	n int
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += n
	return n, err
}

func TestDrainTailReadsToEOF(t *testing.T) {
	const payload = "data: [DONE]\n\n"
	src := &countingReader{r: strings.NewReader(payload)}
	DrainTail(src, 64<<10, time.Second)
	if src.n != len(payload) {
		t.Fatalf("read %d bytes, want all %d", src.n, len(payload))
	}
}

// A server that keeps the stream open must not hold the caller: the copy gives
// up after the wait and the caller's Close unblocks it.
func TestDrainTailGivesUpWhenTheBodyNeverEnds(t *testing.T) {
	pr, pw := io.Pipe()
	defer pw.Close()
	start := time.Now()
	DrainTail(pr, 64<<10, 20*time.Millisecond)
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("DrainTail waited %v, want a bounded wait", elapsed)
	}
	_ = pw.Close()
}
