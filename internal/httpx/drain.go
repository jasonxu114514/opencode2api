package httpx

import (
	"io"
	"time"
)

// DrainTail reads a finished response body to EOF so a transport that pools a
// connection only on a clean EOF can reuse it. The copy stops after limit bytes
// or wait, whichever comes first, so a server that keeps the stream open cannot
// hold the caller; the caller's Close then unblocks the read.
func DrainTail(body io.Reader, limit int64, wait time.Duration) {
	done := make(chan struct{})
	go func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(body, limit))
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(wait):
	}
}
