// Package loopback hosts private, per-session HTTP handlers on IPv4 loopback.
package loopback

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

type Server struct {
	http   *http.Server
	base   string
	routes sync.Map
}

func Listen() (*Server, error) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	s := &Server{base: "http://" + ln.Addr().String()}
	s.http = &http.Server{Handler: http.NewCrossOriginProtection().Handler(s), ReadHeaderTimeout: 5 * time.Second}
	go func() {
		if err := s.http.Serve(ln); !errors.Is(err, http.ErrServerClosed) {
			slog.Error("loopback", "error", err)
		}
	}()
	return s, nil
}
func (s *Server) Close() error { return s.http.Close() }
func (s *Server) Mount(h http.Handler) (string, func()) {
	var key [16]byte
	rand.Read(key[:])
	secret := hex.EncodeToString(key[:])
	path := "/" + secret
	s.routes.Store(secret, http.StripPrefix(path, h))
	return s.base + path + "/", func() { s.routes.Delete(secret) }
}
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	key, _, ok := strings.Cut(strings.TrimPrefix(r.URL.Path, "/"), "/")
	if h, found := s.routes.Load(key); ok && found {
		h.(http.Handler).ServeHTTP(w, r)
		return
	}
	http.NotFound(w, r)
}
