package protocol

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"strings"
)

func RenameResponseModel(body []byte, fromModel, toModel string) []byte {
	if fromModel == "" || toModel == "" || fromModel == toModel {
		return body
	}
	var payload map[string]any
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	if decoder.Decode(&payload) != nil || payload == nil {
		return body
	}
	var extra any
	if decoder.Decode(&extra) != io.EOF {
		return body
	}
	rename := func(container map[string]any) bool {
		model, found := container["model"].(string)
		if !found || model == "" || model == toModel {
			return false
		}
		container["model"] = toModel
		return true
	}
	changed := rename(payload)
	eventType, _ := payload["type"].(string)
	if strings.HasPrefix(eventType, "response.") {
		response, _ := payload["response"].(map[string]any)
		changed = rename(response) || changed
	}
	if eventType == "message_start" {
		message, _ := payload["message"].(map[string]any)
		changed = rename(message) || changed
	}
	if !changed {
		return body
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return body
	}
	return encoded
}

func RenameStreamModel(reader io.Reader, fromModel, toModel string) io.Reader {
	if fromModel == "" || toModel == "" || fromModel == toModel {
		return reader
	}
	return &modelStreamReader{
		reader: bufio.NewReaderSize(reader, 64<<10),
		from:   fromModel,
		to:     toModel,
	}
}

type modelStreamReader struct {
	reader  *bufio.Reader
	from    string
	to      string
	pending []byte
	err     error
}

func (reader *modelStreamReader) Read(data []byte) (int, error) {
	if len(data) == 0 {
		return 0, nil
	}
	for len(reader.pending) == 0 {
		if reader.err != nil {
			return 0, reader.err
		}
		var frame []byte
		lineStart := 0
		for {
			part, err := reader.reader.ReadSlice('\n')
			if len(frame)+len(part) > maxSSEFrameBytes {
				reader.err = errSSEFrameTooLarge
				return 0, reader.err
			}
			frame = append(frame, part...)
			if errors.Is(err, bufio.ErrBufferFull) {
				continue
			}
			if err != nil {
				reader.err = err
				reader.pending = frame
				break
			}
			line := bytes.TrimSuffix(bytes.TrimSuffix(frame[lineStart:], []byte("\n")), []byte("\r"))
			if len(line) == 0 {
				reader.pending = reader.rewrite(frame)
				break
			}
			lineStart = len(frame)
		}
	}
	count := copy(data, reader.pending)
	reader.pending = reader.pending[count:]
	return count, nil
}

func (reader *modelStreamReader) rewrite(frame []byte) []byte {
	lines := bytes.SplitAfter(frame, []byte("\n"))
	var payload bytes.Buffer
	for _, line := range lines {
		if !bytes.HasPrefix(line, []byte("data:")) {
			continue
		}
		if payload.Len() > 0 {
			payload.WriteByte('\n')
		}
		payload.Write(bytes.TrimSpace(bytes.TrimPrefix(line, []byte("data:"))))
	}
	if payload.Len() == 0 {
		return frame
	}
	rewritten := RenameResponseModel(payload.Bytes(), reader.from, reader.to)
	if bytes.Equal(rewritten, payload.Bytes()) {
		return frame
	}
	var output bytes.Buffer
	written := false
	for _, line := range lines {
		if !bytes.HasPrefix(line, []byte("data:")) {
			output.Write(line)
			continue
		}
		if written {
			continue
		}
		output.WriteString("data: ")
		output.Write(rewritten)
		if bytes.HasSuffix(line, []byte("\r\n")) {
			output.WriteString("\r\n")
		} else if bytes.HasSuffix(line, []byte("\n")) {
			output.WriteByte('\n')
		}
		written = true
	}
	return output.Bytes()
}
