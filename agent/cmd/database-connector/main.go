// One deployment-scoped database link. No ports are published on the Docker host.
package main

import (
	"context"
	"github.com/gorilla/websocket"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"sync"
	"time"
)

func main() {
	endpoint, err := url.Parse(os.Getenv("FLEET_LINK_URL"))
	token := os.Getenv("FLEET_LINK_TOKEN")
	if err != nil || endpoint.Scheme != "wss" || endpoint.Host == "" || token == "" {
		os.Exit(2)
	}
	ports := []string{"5432", "6432"}
	switch os.Getenv("FLEET_LINK_ENGINE") {
	case "redis":
		ports = []string{"6379"}
	case "postgres":
	default:
		os.Exit(2)
	}
	slots := make(chan struct{}, 8)
	var wg sync.WaitGroup
	for _, port := range ports {
		l, err := net.Listen("tcp4", ":"+port)
		if err != nil {
			os.Exit(1)
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				conn, err := l.Accept()
				if err != nil {
					return
				}
				select {
				case slots <- struct{}{}:
					go func() { defer func() { <-slots }(); forward(conn, endpoint.String()+"/"+port, token) }()
				default:
					conn.Close()
				}
			}
		}()
	}
	wg.Wait()
}
func forward(c net.Conn, endpoint, token string) {
	defer c.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	ws, resp, err := websocket.DefaultDialer.DialContext(ctx, endpoint, http.Header{"Authorization": {"Bearer " + token}})
	if err != nil {
		if resp != nil {
			resp.Body.Close()
		}
		return
	}
	defer ws.Close()
	ws.SetReadLimit(1 << 20)
	go func() {
		defer ws.Close()
		buf := make([]byte, 32*1024)
		for {
			n, err := c.Read(buf)
			if n > 0 && ws.WriteMessage(websocket.BinaryMessage, buf[:n]) != nil {
				return
			}
			if err != nil {
				return
			}
		}
	}()
	for {
		kind, r, err := ws.NextReader()
		if err != nil || kind != websocket.BinaryMessage {
			return
		}
		if _, err := io.Copy(c, r); err != nil {
			return
		}
	}
}
