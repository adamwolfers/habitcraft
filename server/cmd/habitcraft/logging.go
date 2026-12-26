package main

import (
	"io"
	"log/slog"
)

// newLogger writes one JSON object per record in the shape Cloud Logging reads
// as structured (habitcraft-vxln.22): "severity" in its names and "message",
// with every attribute a top-level field, so a security event is queryable as
// jsonPayload.event and a WARN filters as severity>=WARNING. slog's own keys,
// "level" and "msg", would leave every line at DEFAULT severity.
//
// Only the binary sets this. The library logs through habitcraft.Config.Logger,
// so a program that embeds it keeps its own handler.
func newLogger(w io.Writer) *slog.Logger {
	return slog.New(slog.NewJSONHandler(w, &slog.HandlerOptions{
		ReplaceAttr: func(groups []string, a slog.Attr) slog.Attr {
			if len(groups) > 0 {
				return a
			}
			switch a.Key {
			case slog.LevelKey:
				return slog.String("severity", severity(a.Value.Any().(slog.Level)))
			case slog.MessageKey:
				a.Key = "message"
			}
			return a
		},
	}))
}

// severity names level as Cloud Logging does. A level between two named ones
// takes the one below, as slog prints it ("WARN+2").
func severity(level slog.Level) string {
	switch {
	case level >= slog.LevelError:
		return "ERROR"
	case level >= slog.LevelWarn:
		return "WARNING"
	case level >= slog.LevelInfo:
		return "INFO"
	default:
		return "DEBUG"
	}
}
