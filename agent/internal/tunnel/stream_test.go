package tunnel

import (
	"bytes"
	"context"
	"encoding/base64"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// controlPlane is the other end of the tunnel: it accepts the agent's socket
// and lets a test send and receive protocol messages directly.
func controlPlane(t *testing.T) *websocket.Conn {
	t.Helper()
	accepted := make(chan *websocket.Conn, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
		if err == nil {
			accepted <- conn
		}
	}))
	ctx, cancel := context.WithCancel(context.Background())
	c := New(srv.URL, "token", slog.New(slog.NewTextHandler(io.Discard, nil)))
	done := make(chan struct{})
	go func() { c.Run(ctx); close(done) }()

	var conn *websocket.Conn
	select {
	case conn = <-accepted:
	case <-time.After(5 * time.Second):
		t.Fatal("the agent never connected")
	}
	t.Cleanup(func() {
		cancel()
		_ = conn.Close()
		<-done
		srv.Close()
	})
	_ = conn.SetReadDeadline(time.Now().Add(20 * time.Second))
	if hello := next(t, conn); hello.Type != "hello" || hello.Streams != 1 {
		t.Fatalf("first message = %+v, want the agent to announce streams", hello)
	}
	return conn
}

func next(t *testing.T, conn *websocket.Conn) TunnelResponse {
	t.Helper()
	var m TunnelResponse
	if err := conn.ReadJSON(&m); err != nil {
		t.Fatalf("read from agent: %v", err)
	}
	return m
}

func TestStreamCarriesMoreThanItsWindowBothWays(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		conn, err := ln.Accept()
		if err == nil {
			_, _ = io.Copy(conn, conn)
			_ = conn.Close()
		}
	}()

	cp := controlPlane(t)
	payload := bytes.Repeat([]byte("fleet-os"), 3*streamWindow/8)
	_ = cp.WriteJSON(TunnelRequest{Type: "stream_open", ID: "s1", Port: ln.Addr().(*net.TCPAddr).Port})

	var got []byte
	sent, credit, unacked := 0, streamWindow, 0
	for len(got) < len(payload) {
		for credit > 0 && sent < len(payload) {
			n := min(streamChunk, credit, len(payload)-sent)
			_ = cp.WriteJSON(TunnelRequest{Type: "stream_data", ID: "s1", Data: base64.StdEncoding.EncodeToString(payload[sent : sent+n])})
			sent, credit = sent+n, credit-n
		}
		m := next(t, cp)
		switch m.Type {
		case "stream_ack":
			credit += m.N
		case "stream_data":
			data, _ := base64.StdEncoding.DecodeString(m.Data)
			got = append(got, data...)
			unacked += len(data)
			if unacked > streamWindow {
				t.Fatalf("the agent sent %d unacknowledged bytes, more than the window", unacked)
			}
			// Let it run dry now and then, so waiting for credit is exercised.
			if unacked > streamWindow/2 || len(got) == len(payload) {
				_ = cp.WriteJSON(TunnelRequest{Type: "stream_ack", ID: "s1", N: unacked})
				unacked = 0
			}
		default:
			t.Fatalf("unexpected %q: %s", m.Type, m.Error)
		}
	}
	if !bytes.Equal(got, payload) {
		t.Fatal("bytes came back changed")
	}
}

func TestStreamReportsAPortNothingListensOn(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()

	cp := controlPlane(t)
	_ = cp.WriteJSON(TunnelRequest{Type: "stream_open", ID: "s1", Port: port})
	if m := next(t, cp); m.Type != "stream_close" || m.Error == "" {
		t.Fatalf("got %+v, want a close that says why", m)
	}
	_ = cp.WriteJSON(TunnelRequest{Type: "stream_open", ID: "s2", Port: 0})
	if m := next(t, cp); m.ID != "s2" || m.Error == "" {
		t.Fatalf("got %+v, want port 0 refused", m)
	}
}

func TestClosingAStreamClosesTheConnection(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	closed := make(chan struct{})
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		_, _ = conn.Write([]byte("ready"))
		_, _ = io.Copy(io.Discard, conn)
		close(closed)
	}()

	cp := controlPlane(t)
	_ = cp.WriteJSON(TunnelRequest{Type: "stream_open", ID: "s1", Port: ln.Addr().(*net.TCPAddr).Port})
	if m := next(t, cp); m.Type != "stream_data" {
		t.Fatalf("got %+v, want the service's greeting", m)
	}
	_ = cp.WriteJSON(TunnelRequest{Type: "stream_close", ID: "s1"})
	select {
	case <-closed:
	case <-time.After(5 * time.Second):
		t.Fatal("the service still has the connection open")
	}
}

// Older control planes still send whole requests. A redirect has to reach the
// visitor there too, or a login loses the cookie that came with it.
func TestWholeRequestsDoNotFollowRedirects(t *testing.T) {
	c := New("http://localhost", "token", slog.New(slog.NewTextHandler(io.Discard, nil)))
	if c.httpClient.CheckRedirect == nil || c.httpClient.CheckRedirect(nil, nil) != http.ErrUseLastResponse {
		t.Fatal("the agent follows redirects on the visitor's behalf")
	}
}
