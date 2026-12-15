package telemetry

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

const logFileLimit = 32 << 20

type LogFile struct {
	mu      sync.Mutex
	file    *os.File
	path    string
	size    int64
	pending error
	failed  bool
}

func NewLogFile() *LogFile {
	return &LogFile{}
}

func (sink *LogFile) Apply(path string) error {
	path = strings.TrimSpace(path)
	if path == "" {
		return sink.Close()
	}
	resolved, err := filepath.Abs(path)
	if err != nil {
		return fmt.Errorf("resolve log file path: %w", err)
	}
	sink.mu.Lock()
	defer sink.mu.Unlock()
	if resolved == sink.path && sink.file != nil {
		return nil
	}
	file, size, err := openLogFile(resolved)
	if err != nil {
		return err
	}
	previous := sink.file
	sink.file, sink.path, sink.size = file, resolved, size
	sink.failed = false
	if previous != nil {
		if err := previous.Close(); err != nil {
			sink.recordErrorLocked(fmt.Errorf("close previous log file: %w", err))
		}
	}
	return nil
}

func (sink *LogFile) Path() string {
	sink.mu.Lock()
	defer sink.mu.Unlock()
	return sink.path
}

func (sink *LogFile) Close() error {
	sink.mu.Lock()
	defer sink.mu.Unlock()
	previous := sink.file
	sink.file, sink.path, sink.size = nil, "", 0
	sink.failed = false
	if previous != nil {
		return previous.Close()
	}
	return nil
}

func (sink *LogFile) TakeError() error {
	sink.mu.Lock()
	defer sink.mu.Unlock()
	err := sink.pending
	sink.pending = nil
	return err
}

func (sink *LogFile) Write(data []byte) (int, error) {
	sink.mu.Lock()
	defer sink.mu.Unlock()
	if len(data) == 0 || sink.path == "" {
		return len(data), nil
	}
	if sink.file == nil {
		file, size, err := openLogFile(sink.path)
		if err != nil {
			sink.recordErrorLocked(err)
			return 0, err
		}
		sink.file, sink.size = file, size
	}
	if sink.size > 0 && (sink.size >= logFileLimit || int64(len(data)) > logFileLimit-sink.size) {
		if err := sink.rotateLocked(); err != nil {
			sink.recordErrorLocked(err)
			return 0, err
		}
	}
	written, err := sink.file.Write(data)
	sink.size += int64(written)
	if err == nil && written != len(data) {
		err = io.ErrShortWrite
	}
	if err != nil {
		sink.recordErrorLocked(fmt.Errorf("write log file: %w", err))
	} else {
		sink.failed = false
	}
	return written, err
}

func (sink *LogFile) rotateLocked() error {
	current, err := os.Lstat(sink.path)
	if err != nil {
		return fmt.Errorf("inspect active log file: %w", err)
	}
	opened, err := sink.file.Stat()
	if err != nil {
		return fmt.Errorf("inspect open log file: %w", err)
	}
	if !current.Mode().IsRegular() || !os.SameFile(current, opened) {
		return errors.New("active log file was replaced or is not a regular file")
	}
	backup := sink.path + ".1"
	if info, err := os.Lstat(backup); err == nil {
		if !info.Mode().IsRegular() {
			return errors.New("log backup is not a regular file")
		}
	} else if !os.IsNotExist(err) {
		return fmt.Errorf("inspect log backup: %w", err)
	}
	closeErr := sink.file.Close()
	sink.file = nil
	var rotateErr error
	if closeErr != nil {
		rotateErr = fmt.Errorf("close log file for rotation: %w", closeErr)
	} else if err := os.Remove(backup); err != nil && !os.IsNotExist(err) {
		rotateErr = fmt.Errorf("remove previous log backup: %w", err)
	} else if err := os.Rename(sink.path, backup); err != nil {
		rotateErr = fmt.Errorf("rotate log file: %w", err)
	}
	file, size, reopenErr := openLogFile(sink.path)
	if reopenErr == nil {
		sink.file, sink.size = file, size
	}
	return errors.Join(rotateErr, reopenErr)
}

func (sink *LogFile) recordErrorLocked(err error) {
	if !sink.failed && sink.pending == nil {
		sink.pending = err
	}
	sink.failed = true
}

func openLogFile(path string) (*os.File, int64, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, 0, fmt.Errorf("create log directory: %w", err)
	}
	if info, err := os.Lstat(path); err == nil {
		if !info.Mode().IsRegular() {
			return nil, 0, errors.New("log file is not a regular file")
		}
	} else if !os.IsNotExist(err) {
		return nil, 0, fmt.Errorf("inspect log file: %w", err)
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil, 0, fmt.Errorf("open log file: %w", err)
	}
	opened, err := file.Stat()
	if err == nil && !opened.Mode().IsRegular() {
		err = errors.New("opened log file is not a regular file")
	}
	if err == nil {
		current, inspectErr := os.Lstat(path)
		if inspectErr != nil {
			err = inspectErr
		} else if !current.Mode().IsRegular() || !os.SameFile(current, opened) {
			err = errors.New("log file changed while opening")
		}
	}
	if err == nil {
		err = file.Chmod(0o600)
	}
	if err != nil {
		_ = file.Close()
		return nil, 0, fmt.Errorf("prepare log file: %w", err)
	}
	return file, opened.Size(), nil
}
