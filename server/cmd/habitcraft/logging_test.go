package main

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"testing"
)

// logLine writes one record through newLogger and returns it decoded.
func logLine(t *testing.T, level slog.Level, msg string, args ...any) map[string]any {
	t.Helper()
	var buf bytes.Buffer
	newLogger(&buf).Log(context.Background(), level, msg, args...)
	var line map[string]any
	if err := json.Unmarshal(buf.Bytes(), &line); err != nil {
		t.Fatalf("not one JSON object: %q: %v", buf.String(), err)
	}
	return line
}

func TestSeverityUsesCloudLoggingNames(t *testing.T) {
	// Cloud Logging's names, not slog's: WARN alone would land as DEFAULT.
	for level, want := range map[slog.Level]string{
		slog.LevelDebug:     "DEBUG",
		slog.LevelInfo:      "INFO",
		slog.LevelWarn:      "WARNING",
		slog.LevelError:     "ERROR",
		slog.LevelWarn + 2:  "WARNING", // between the named levels: the one below
		slog.LevelError + 4: "ERROR",
	} {
		if got := severity(level); got != want {
			t.Errorf("%v: %q; want %q", level, got, want)
		}
	}
}

func TestLogsCarryASeverity(t *testing.T) {
	line := logLine(t, slog.LevelWarn, "security event")
	if line["severity"] != "WARNING" {
		t.Errorf("severity %v; want WARNING", line["severity"])
	}
	if _, ok := line["level"]; ok {
		t.Error("still has slog's level key")
	}
}

func TestLogsPutTheMessageWhereCloudLoggingShowsIt(t *testing.T) {
	line := logLine(t, slog.LevelInfo, "habitcraft listening")
	if line["message"] != "habitcraft listening" {
		t.Errorf("message %v", line["message"])
	}
	if _, ok := line["msg"]; ok {
		t.Error("still has slog's msg key")
	}
}

func TestLogAttributesStayQueryableFields(t *testing.T) {
	// The security events are queried as jsonPayload.event and jsonPayload.ip.
	line := logLine(t, slog.LevelWarn, "security event", "event", "AUTH_FAILURE", "ip", "203.0.113.7")
	if line["event"] != "AUTH_FAILURE" || line["ip"] != "203.0.113.7" {
		t.Errorf("attributes not top-level fields: %v", line)
	}
}
