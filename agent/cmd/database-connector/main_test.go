package main

import (
	"bytes"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestForwardBinaryFramesAndClose(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer scoped" || r.URL.Path != "/5432" {
			t.Error("missing scoped credentials or port")
			http.Error(w, "forbidden", 403)
			return
		}
		var upgrade websocket.Upgrader
		ws, err := upgrade.Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer ws.Close()
		for {
			kind, data, err := ws.ReadMessage()
			if err != nil {
				return
			}
			if kind != websocket.BinaryMessage {
				t.Error("expected binary frame")
				return
			}
			if ws.WriteMessage(kind, data) != nil {
				return
			}
		}
	}))
	defer server.Close()
	app, link := net.Pipe()
	defer app.Close()
	app.SetDeadline(time.Now().Add(4 * time.Second))
	done := make(chan struct{})
	go func() { forward(link, "ws"+strings.TrimPrefix(server.URL, "http")+"/5432", "scoped"); close(done) }()
	input := bytes.Repeat([]byte{0, 255, 1, 2}, 24000)
	if _, err := app.Write(input); err != nil {
		t.Fatal(err)
	}
	output := make([]byte, len(input))
	if _, err := io.ReadFull(app, output); err != nil || !bytes.Equal(input, output) {
		t.Fatalf("invalid relay: %v", err)
	}
	app.Close()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("session leaked")
	}
}
