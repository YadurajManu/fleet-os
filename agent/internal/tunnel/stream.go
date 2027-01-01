package tunnel

import (
	"encoding/base64"
	"fmt"
	"net"
	"strconv"
	"sync"
	"time"
)

const (
	// Bytes either side may send before the other acknowledges them. Must match
	// the control plane.
	streamWindow = 256 * 1024
	streamChunk  = 32 * 1024
	// Well above what a busy node needs, and low enough that a fault in the
	// control plane cannot exhaust this machine's file descriptors.
	maxStreams = 1024
)

// stream is one TCP connection to a service on this node, carried over the
// tunnel. The agent moves bytes and never interprets them, so redirects,
// cookies, event streams and WebSockets all behave as they would directly.
type stream struct {
	mu     sync.Mutex
	wake   *sync.Cond
	conn   net.Conn
	queue  [][]byte // from the control plane, waiting to be written
	queued int
	credit int // bytes we may still send
	closed bool
}

func (s *stream) close() {
	s.mu.Lock()
	s.closed = true
	if s.conn != nil {
		_ = s.conn.Close()
	}
	s.wake.Broadcast()
	s.mu.Unlock()
}

// openStream registers the stream before dialling, so bytes that arrive while
// the connection is being made are queued rather than lost.
func (c *Client) openStream(id string, port int) {
	s := &stream{credit: streamWindow}
	s.wake = sync.NewCond(&s.mu)

	c.streamMu.Lock()
	refused := ""
	switch {
	case id == "" || port < 1 || port > 65535:
		refused = "invalid stream request"
	case c.streams[id] != nil:
		refused = "stream already open"
	case len(c.streams) >= maxStreams:
		refused = "too many open connections on this node"
	default:
		c.streams[id] = s
	}
	c.streamMu.Unlock()
	if refused != "" {
		c.sendResponse(&TunnelResponse{Type: "stream_close", ID: id, Error: refused})
		return
	}
	go c.runStream(id, port, s)
}

func (c *Client) runStream(id string, port int, s *stream) {
	conn, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)), 10*time.Second)
	if err != nil {
		c.dropStream(id, s)
		c.sendResponse(&TunnelResponse{Type: "stream_close", ID: id, Error: fmt.Sprintf("connect to port %d: %v", port, err)})
		return
	}
	s.mu.Lock()
	s.conn = conn
	gone := s.closed
	s.mu.Unlock()
	if gone {
		_ = conn.Close()
		return
	}

	go c.writeStream(id, s, conn)

	buf := make([]byte, streamChunk)
	for {
		s.mu.Lock()
		for s.credit <= 0 && !s.closed {
			s.wake.Wait()
		}
		limit := min(s.credit, len(buf))
		closed := s.closed
		s.mu.Unlock()
		if closed {
			break
		}
		n, err := conn.Read(buf[:limit])
		if n > 0 {
			s.mu.Lock()
			s.credit -= n
			s.mu.Unlock()
			c.sendResponse(&TunnelResponse{Type: "stream_data", ID: id, Data: base64.StdEncoding.EncodeToString(buf[:n])})
		}
		if err != nil {
			break
		}
	}
	c.dropStream(id, s)
	c.sendResponse(&TunnelResponse{Type: "stream_close", ID: id})
}

// writeStream is separate from the tunnel's read loop so that one service that
// stops reading cannot stall every other request on the node.
func (c *Client) writeStream(id string, s *stream, conn net.Conn) {
	for {
		s.mu.Lock()
		for len(s.queue) == 0 && !s.closed {
			s.wake.Wait()
		}
		if s.closed {
			s.mu.Unlock()
			return
		}
		data := s.queue[0]
		s.queue = s.queue[1:]
		s.mu.Unlock()

		if _, err := conn.Write(data); err != nil {
			s.close()
			return
		}
		s.mu.Lock()
		s.queued -= len(data)
		s.mu.Unlock()
		c.sendResponse(&TunnelResponse{Type: "stream_ack", ID: id, N: len(data)})
	}
}

func (c *Client) handleStream(req TunnelRequest) {
	c.streamMu.Lock()
	s := c.streams[req.ID]
	c.streamMu.Unlock()
	if s == nil {
		return // Already finished; the other side had not heard yet.
	}
	switch req.Type {
	case "stream_data":
		data, err := base64.StdEncoding.DecodeString(req.Data)
		if err != nil {
			s.close()
			return
		}
		s.mu.Lock()
		overrun := s.queued+len(data) > streamWindow
		if !overrun && len(data) > 0 {
			s.queue = append(s.queue, data)
			s.queued += len(data)
			s.wake.Broadcast()
		}
		s.mu.Unlock()
		if overrun {
			s.close()
		}
	case "stream_ack":
		s.mu.Lock()
		if req.N > 0 {
			s.credit = min(streamWindow, s.credit+req.N)
		}
		s.wake.Broadcast()
		s.mu.Unlock()
	case "stream_close":
		c.dropStream(req.ID, s)
	}
}

func (c *Client) dropStream(id string, s *stream) {
	c.streamMu.Lock()
	if c.streams[id] == s {
		delete(c.streams, id)
	}
	c.streamMu.Unlock()
	s.close()
}

func (c *Client) closeStreams() {
	c.streamMu.Lock()
	open := c.streams
	c.streams = map[string]*stream{}
	c.streamMu.Unlock()
	for _, s := range open {
		s.close()
	}
}
