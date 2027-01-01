package tunnel

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/fleet-os/fleet-os/agent/internal/build"
	"github.com/fleet-os/fleet-os/agent/internal/database"
	"github.com/fleet-os/fleet-os/agent/internal/docker"
	"github.com/fleet-os/fleet-os/agent/internal/terminal"
)

type TunnelRequest struct {
	Task    *docker.TaskSpec  `json:"task,omitempty"`
	Type    string            `json:"type"`
	ID      string            `json:"id"`
	Port    int               `json:"port"`
	Method  string            `json:"method"`
	Path    string            `json:"path"`
	Headers map[string]string `json:"headers"`
	Body    string            `json:"body,omitempty"` // base64

	// Terminal session fields
	Cols  uint16 `json:"cols,omitempty"`
	Rows  uint16 `json:"rows,omitempty"`
	Shell string `json:"shell,omitempty"`
	Data  string `json:"data,omitempty"` // base64
	T     int64  `json:"t,omitempty"`

	// Bytes acknowledged by a stream_ack.
	N int `json:"n,omitempty"`
}

type TunnelResponse struct {
	Result  *docker.TaskResult `json:"result,omitempty"`
	Type    string             `json:"type"`
	ID      string             `json:"id"`
	Status  int                `json:"status,omitempty"`
	Headers map[string]string  `json:"headers,omitempty"`
	Body    string             `json:"body,omitempty"` // base64
	Error   string             `json:"error,omitempty"`

	// Terminal session output
	Data string `json:"data,omitempty"` // base64
	T    int64  `json:"t,omitempty"`

	// Streams announces raw stream support; N acknowledges stream bytes.
	Streams int `json:"streams,omitempty"`
	N       int `json:"n,omitempty"`
}

// Keepalive timings. Both ends ping, because both failures are real: the control
// plane needs to know it is routing ingress to a live tunnel, and we need to know
// our socket has not been quietly dropped by whatever NAT we sit behind. A socket
// whose mapping has expired stays open on both ends and never delivers anything,
// so silence is the only signal available.
const (
	// Shorter than the idle timeout of the NATs and stateful firewalls agents
	// commonly sit behind, so this also keeps the mapping from expiring.
	pingPeriod = 25 * time.Second
	// Must stay longer than the control plane's ping period (25s) or a healthy
	// but idle tunnel would tear itself down on schedule.
	pongWait = 70 * time.Second
	// Control frames are tiny; if one cannot go out in this long the socket is
	// not usable anyway.
	writeWait = 10 * time.Second
	// Response bodies are not tiny, and an upload on a slow uplink is allowed to
	// take its time — but not forever, which is what no deadline at all meant.
	dataWriteWait = 60 * time.Second
)

type Client struct {
	NodeID          string
	taskMu          sync.Mutex
	tasks           map[string]context.CancelFunc
	taskDocker      *docker.Client
	Builder         *build.Executor
	Databases       *database.Handler
	controlPlaneURL string
	agentToken      string
	log             *slog.Logger
	httpClient      *http.Client
	mu              sync.Mutex
	conn            *websocket.Conn
	termMgr         *terminal.Manager
	streamMu        sync.Mutex
	streams         map[string]*stream
}

func New(controlPlaneURL, agentToken string, log *slog.Logger) *Client {
	c := &Client{
		controlPlaneURL: controlPlaneURL,
		agentToken:      agentToken,
		log:             log,
		httpClient: &http.Client{
			Timeout: 30 * time.Second,
			// A redirect belongs to the visitor. Following it here answered a
			// login with the page after it and dropped the session cookie.
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
		streams: map[string]*stream{},
	}
	c.tasks = map[string]context.CancelFunc{}
	c.taskDocker = docker.New("")
	c.termMgr = terminal.NewManager(log, func(sessionID string, data []byte) {
		c.sendResponse(&TunnelResponse{
			Type: "terminal_data",
			ID:   sessionID,
			Data: base64.StdEncoding.EncodeToString(data),
		})
	}, func(sessionID string) {
		c.sendResponse(&TunnelResponse{
			Type: "terminal_close",
			ID:   sessionID,
		})
	})
	return c
}

func (c *Client) Run(ctx context.Context) {
	wsURL := c.buildWsURL()

	for {
		select {
		case <-ctx.Done():
			return
		default:
		}

		c.log.Info("connecting reverse tunnel to control plane", "url", wsURL)
		err := c.connectAndServe(ctx, wsURL)
		if err != nil && !strings.Contains(err.Error(), "context canceled") {
			c.log.Warn("reverse tunnel disconnected, retrying in 3s", "err", err)
		}

		select {
		case <-ctx.Done():
			return
		case <-time.After(3 * time.Second):
		}
	}
}

func (c *Client) buildWsURL() string {
	base := strings.TrimRight(c.controlPlaneURL, "/")
	if strings.HasPrefix(base, "https://") {
		return "wss://" + strings.TrimPrefix(base, "https://") + "/agent/tunnel"
	}
	if strings.HasPrefix(base, "http://") {
		return "ws://" + strings.TrimPrefix(base, "http://") + "/agent/tunnel"
	}
	return "wss://" + base + "/agent/tunnel"
}

func (c *Client) connectAndServe(ctx context.Context, wsURL string) error {
	ctx, cancelTasks := context.WithCancel(ctx)
	defer cancelTasks()

	header := http.Header{}
	header.Set("Authorization", "Bearer "+c.agentToken)

	dialer := websocket.Dialer{
		HandshakeTimeout: 10 * time.Second,
	}

	conn, _, err := dialer.DialContext(ctx, wsURL, header)
	if err != nil {
		return fmt.Errorf("dial tunnel: %w", err)
	}
	defer conn.Close()

	c.mu.Lock()
	c.conn = conn
	c.mu.Unlock()

	// Stop writing responses to a socket we have already left, which otherwise
	// happens for any request still in flight when the tunnel drops.
	defer func() {
		c.mu.Lock()
		if c.conn == conn {
			c.conn = nil
		}
		c.mu.Unlock()
		if c.termMgr != nil {
			c.termMgr.CloseAll()
		}
		c.closeStreams()
	}()

	// Silence past pongWait means the socket is gone, whatever the OS thinks.
	// Every ping and pong pushes the deadline out again.
	_ = conn.SetReadDeadline(time.Now().Add(pongWait))
	conn.SetPongHandler(func(string) error {
		return conn.SetReadDeadline(time.Now().Add(pongWait))
	})
	// Replaces gorilla's default ping handler, which replies but does not extend
	// the read deadline — without this a tunnel that is idle apart from the
	// control plane's own pings would hit the deadline and reconnect every 70s.
	conn.SetPingHandler(func(appData string) error {
		_ = conn.SetReadDeadline(time.Now().Add(pongWait))
		// WriteControl is the one write method safe to use concurrently with the
		// response writer, so this needs no lock.
		err := conn.WriteControl(websocket.PongMessage, []byte(appData), time.Now().Add(writeWait))
		if err == websocket.ErrCloseSent {
			return nil
		}
		return err
	})

	stop := make(chan struct{})
	defer close(stop)
	go func() {
		ticker := time.NewTicker(pingPeriod)
		defer ticker.Stop()
		for {
			select {
			case <-stop:
				return
			case <-ctx.Done():
				// Unblock the read loop rather than let shutdown wait out the
				// read deadline.
				_ = conn.Close()
				return
			case <-ticker.C:
				if err := conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(writeWait)); err != nil {
					// Close so the read loop returns now and reconnects, instead
					// of sitting on a socket we already know is broken.
					_ = conn.Close()
					return
				}
			}
		}
	}()

	cleanup, stopCleanup := context.WithTimeout(ctx, 10*time.Second)
	if err := c.taskDocker.CleanupTasks(cleanup, c.NodeID); err != nil {
		c.log.Warn("temporary task cleanup failed", "err", err)
	}
	stopCleanup()
	c.log.Info("reverse tunnel established successfully")
	// An older control plane ignores this and keeps sending whole requests.
	c.sendResponse(&TunnelResponse{Type: "hello", Streams: 1})
	if c.Builder != nil {
		c.Builder.Replay()
	}

	for {
		_, message, err := conn.ReadMessage()
		if err != nil {
			return fmt.Errorf("read message: %w", err)
		}

		var req TunnelRequest
		if err := json.Unmarshal(message, &req); err != nil {
			continue
		}

		if strings.HasPrefix(req.Type, "build.") && c.Builder != nil {
			c.Builder.Handle(ctx, message)
			continue
		}
		if strings.HasPrefix(req.Type, "db.") && c.Databases != nil {
			c.Databases.Handle(ctx, message)
			continue
		}
		switch req.Type {
		case "task_start":
			c.startTask(ctx, req)
		case "task_cancel":
			c.taskMu.Lock()
			if cancel := c.tasks[req.ID]; cancel != nil {
				cancel()
			}
			c.taskMu.Unlock()
		case "http_request":
			go c.handleHttpRequest(&req)
		case "stream_open":
			c.openStream(req.ID, req.Port)
		case "stream_data", "stream_ack", "stream_close":
			c.handleStream(req)
		case "terminal_start":
			go func(r TunnelRequest) {
				if err := c.termMgr.Start(r.ID, r.Cols, r.Rows, r.Shell); err != nil {
					c.sendResponse(&TunnelResponse{
						Type:  "terminal_close",
						ID:    r.ID,
						Error: err.Error(),
					})
				}
			}(req)
		case "terminal_data":
			if req.Data != "" {
				decoded, err := base64.StdEncoding.DecodeString(req.Data)
				if err == nil {
					_ = c.termMgr.HandleInput(req.ID, decoded)
				}
			}
		case "terminal_resize":
			_ = c.termMgr.Resize(req.ID, req.Cols, req.Rows)
		case "terminal_ping":
			c.sendResponse(&TunnelResponse{
				Type: "terminal_pong",
				ID:   req.ID,
				T:    req.T,
			})
		case "terminal_close":
			c.termMgr.Close(req.ID)
		}
	}
}

func (c *Client) handleHttpRequest(req *TunnelRequest) {
	targetURL := fmt.Sprintf("http://127.0.0.1:%d%s", req.Port, req.Path)

	var reqBody io.Reader
	if req.Body != "" {
		decoded, err := base64.StdEncoding.DecodeString(req.Body)
		if err == nil {
			reqBody = bytes.NewReader(decoded)
		}
	}

	httpReq, err := http.NewRequest(req.Method, targetURL, reqBody)
	if err != nil {
		c.sendResponse(&TunnelResponse{
			Type:   "http_response",
			ID:     req.ID,
			Status: http.StatusInternalServerError,
			Error:  err.Error(),
		})
		return
	}

	for k, v := range req.Headers {
		// Go builds the outgoing Host from the URL and ignores this header, so
		// setting it like the rest would leave the container seeing
		// "127.0.0.1:32768" as the name it was asked for — and building its
		// redirects and absolute URLs from that. The direct ingress path passes
		// the real Host through, so this one has to as well.
		if strings.EqualFold(k, "host") {
			httpReq.Host = v
			continue
		}
		httpReq.Header.Set(k, v)
	}

	res, err := c.httpClient.Do(httpReq)
	if err != nil {
		c.sendResponse(&TunnelResponse{
			Type:   "http_response",
			ID:     req.ID,
			Status: http.StatusBadGateway,
			Error:  err.Error(),
		})
		return
	}
	defer res.Body.Close()

	bodyBytes, _ := io.ReadAll(res.Body)
	respHeaders := make(map[string]string)
	for k, v := range res.Header {
		if len(v) > 0 {
			respHeaders[k] = v[0]
		}
	}

	c.sendResponse(&TunnelResponse{
		Type:    "http_response",
		ID:      req.ID,
		Status:  res.StatusCode,
		Headers: respHeaders,
		Body:    base64.StdEncoding.EncodeToString(bodyBytes),
	})
}

func (c *Client) sendResponse(resp *TunnelResponse) {
	c.mu.Lock()
	defer c.mu.Unlock()

	if c.conn == nil {
		return
	}

	payload, err := json.Marshal(resp)
	if err != nil {
		return
	}

	_ = c.conn.SetWriteDeadline(time.Now().Add(dataWriteWait))
	_ = c.conn.WriteMessage(websocket.TextMessage, payload)
}

// SendBuild uses the same serialized writer as ingress and terminal traffic.
func (c *Client) SendBuild(ev build.Event) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.conn == nil {
		return
	}
	_ = c.conn.SetWriteDeadline(time.Now().Add(writeWait))
	_ = c.conn.WriteJSON(ev)
}

func (c *Client) SendDatabase(ctx context.Context, event database.Event) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.conn == nil || ctx.Err() != nil {
		return
	}
	_ = c.conn.SetWriteDeadline(time.Now().Add(writeWait))
	_ = c.conn.WriteJSON(event)
}

// Register before spawning so a cancellation cannot overtake task creation.
func (c *Client) startTask(ctx context.Context, req TunnelRequest) {
	c.taskMu.Lock()
	if req.Task == nil || c.NodeID == "" || c.tasks[req.ID] != nil || len(c.tasks) >= 2 {
		c.taskMu.Unlock()
		c.sendResponse(&TunnelResponse{Type: "task_result", ID: req.ID, Result: &docker.TaskResult{ExitCode: -1, Error: "task unavailable or concurrency limit reached"}})
		return
	}
	ctx, cancel := context.WithCancel(ctx)
	c.tasks[req.ID] = cancel
	c.taskMu.Unlock()
	spec := *req.Task
	spec.ID, spec.NodeID = req.ID, c.NodeID
	go func() {
		defer cancel()
		defer func() { c.taskMu.Lock(); delete(c.tasks, req.ID); c.taskMu.Unlock() }()
		result := c.taskDocker.RunTask(ctx, spec)
		if len(result.Error) > 2000 {
			result.Error = result.Error[:2000]
		}
		c.sendResponse(&TunnelResponse{Type: "task_result", ID: req.ID, Result: &result})
	}()
}
