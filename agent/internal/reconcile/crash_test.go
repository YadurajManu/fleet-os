package reconcile

import (
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/fleet-os/fleet-os/agent/internal/client"
	"github.com/fleet-os/fleet-os/agent/internal/docker"
	"github.com/fleet-os/fleet-os/agent/internal/health"
)

// withEvidence answers inspect and logs for one container and passes everything
// else to the fake daemon. It fails the test if evidence is read too late.
func (d *fakeDaemon) withEvidence(t *testing.T, id, inspect, logs string) {
	t.Helper()
	next := d.server.Config.Handler
	d.server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		inspecting := strings.HasSuffix(r.URL.Path, "/containers/"+id+"/json")
		reading := strings.HasSuffix(r.URL.Path, "/containers/"+id+"/logs")
		if !inspecting && !reading {
			next.ServeHTTP(w, r)
			return
		}
		d.mu.Lock()
		for _, removed := range d.removedIDs {
			if removed == id {
				t.Errorf("read %s after the container was removed", r.URL.Path)
			}
		}
		d.mu.Unlock()
		if inspecting {
			_, _ = w.Write([]byte(inspect))
			return
		}
		// Docker frames log output with an 8-byte header.
		frame := make([]byte, 8, 8+len(logs))
		frame[0] = 2
		binary.BigEndian.PutUint32(frame[4:], uint32(len(logs)))
		_, _ = w.Write(append(frame, logs...))
	})
}

func TestACrashLoopingContainerLeavesEvidenceBeforeItIsReplaced(t *testing.T) {
	c := managed("api", "dep1", true)
	c.State, c.Status = "restarting", "Restarting (137) 2 seconds ago"
	d := newFakeDaemon(t, c)
	d.withEvidence(t, c.ID, `{
		"Id":"api-dep1","RestartCount":4,
		"State":{"Status":"restarting","Running":true,"Restarting":true,"OOMKilled":true,"ExitCode":137,
			"StartedAt":"2027-01-01T02:00:00Z","FinishedAt":"2027-01-01T02:00:42Z"},
		"HostConfig":{"Memory":268435456}}`, "loading model\nallocating\n")

	e := d.engine(t)
	if _, err := e.Reconcile(t.Context(), desire(svc("api", "dep1"))); err != nil {
		t.Fatal(err)
	}
	if len(e.crashes) != 1 {
		t.Fatalf("expected one report, got %+v", e.crashes)
	}
	got := e.crashes[0]
	if got.DeploymentID != "dep1" || !got.OOMKilled || got.Restarts != 4 || got.MemoryLimitMb != 256 {
		t.Errorf("wrong evidence: %+v", got)
	}
	if got.ExitCode == nil || *got.ExitCode != 137 {
		t.Errorf("exit code = %v, want 137", got.ExitCode)
	}
	if got.Logs != "loading model\nallocating\n" {
		t.Errorf("logs = %q", got.Logs)
	}
	if got.FinishedAt == nil || got.FinishedAt.Second() != 42 {
		t.Errorf("finished at = %v", got.FinishedAt)
	}
	if len(d.removedIDs) != 1 {
		t.Errorf("the container must still be replaced, removed=%v", d.removedIDs)
	}
}

func TestARolledBackReleaseKeepsItsHealthVerdict(t *testing.T) {
	// The prober forgets a deployment as soon as it leaves desired state, which
	// is the same pass that removes its container.
	c := managed("api", "bad", true)
	c.Status = "Up 2 minutes"
	d := newFakeDaemon(t, managed("api", "good", true), c)
	d.withEvidence(t, c.ID, `{"Id":"api-bad","State":{"Status":"running","Running":true,"StartedAt":"2027-01-01T02:00:00Z"}}`,
		"listening on the wrong port\n")

	dead := httptest.NewServer(http.NotFoundHandler())
	defer dead.Close()
	e := d.engine(t)
	e.settled = true
	e.Health = health.New()
	e.Health.Track([]health.Target{{DeploymentID: "bad", URL: dead.URL, Interval: time.Nanosecond, Grace: time.Nanosecond}})
	for range health.Retries {
		e.Health.Probe(t.Context())
	}

	if _, err := e.Reconcile(t.Context(), desire(svc("api", "good"))); err != nil {
		t.Fatal(err)
	}
	if len(e.crashes) != 1 || e.crashes[0].Health != health.StatusUnhealthy {
		t.Fatalf("the failed health check was lost: %+v", e.crashes)
	}
	if e.crashes[0].ExitCode != nil {
		t.Errorf("a running container has no exit code, got %d", *e.crashes[0].ExitCode)
	}
}

func TestRetiringAHealthyReleaseIsNotACrash(t *testing.T) {
	c := managed("web", "old", true)
	d := newFakeDaemon(t, managed("web", "new", true), c)
	d.withEvidence(t, c.ID, `{"Id":"web-old","State":{"Status":"running","Running":true,"StartedAt":"2027-01-01T02:00:00Z"}}`, "ok\n")
	e := d.engine(t)
	e.settled = true
	if _, err := e.Reconcile(t.Context(), desire(svc("web", "new"))); err != nil {
		t.Fatal(err)
	}
	if len(d.removedIDs) != 1 || len(e.crashes) != 0 {
		t.Errorf("removed=%v crashes=%+v", d.removedIDs, e.crashes)
	}
}

func TestWhatCountsAsACrash(t *testing.T) {
	now := time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)
	for name, tc := range map[string]struct {
		state   docker.ContainerState
		verdict string
		want    bool
	}{
		"exited cleanly":           {docker.ContainerState{}, "", false},
		"exited with an error":     {docker.ContainerState{ExitCode: 1}, "", true},
		"never started":            {docker.ContainerState{Error: "exec: not found"}, "", true},
		"restarting after exit 0":  {docker.ContainerState{Running: true, Restarting: true}, "", true},
		"still starting":           {docker.ContainerState{Running: true}, health.StatusStarting, false},
		"up again a moment ago":    {docker.ContainerState{Running: true, Restarts: 3, StartedAt: now.Add(-time.Second)}, "", true},
		"restarted once last week": {docker.ContainerState{Running: true, Restarts: 1, StartedAt: now.Add(-7 * 24 * time.Hour)}, health.StatusHealthy, false},
	} {
		if got := crashed(&tc.state, tc.verdict, now); got != tc.want {
			t.Errorf("%s: crashed = %v, want %v", name, got, tc.want)
		}
	}
}

func TestReportsWaitForTheControlPlaneButNotForever(t *testing.T) {
	status := http.StatusServiceUnavailable
	var received []string
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body client.CrashReport
		_ = json.NewDecoder(r.Body).Decode(&body)
		received = append(received, r.URL.Path+" "+body.DeploymentID)
		w.WriteHeader(status)
		_, _ = w.Write([]byte(`{}`))
	}))
	defer api.Close()

	e := newFakeDaemon(t).engine(t)
	e.Client = client.New(api.URL, "token")
	e.crashes = []client.CrashReport{{DeploymentID: "one"}, {DeploymentID: "two"}}

	e.FlushCrashes(t.Context())
	if len(e.crashes) != 2 || len(received) != 1 {
		t.Fatalf("an outage must keep the queue and stop trying: queue=%d sent=%v", len(e.crashes), received)
	}

	// An older control plane has no such endpoint and never will answer.
	status = http.StatusNotFound
	e.FlushCrashes(t.Context())
	if len(e.crashes) != 0 {
		t.Errorf("refused reports must be dropped, %d left", len(e.crashes))
	}
	if received[len(received)-1] != "/agent/crashes two" {
		t.Errorf("sent %v", received)
	}
}

func TestLongOutputKeepsTheEnd(t *testing.T) {
	text := strings.Repeat("noise line\n", 5_000) + "panic: the actual reason\n"
	got := lastBytes(text, crashLogBytes)
	if len(got) > crashLogBytes || !strings.HasSuffix(got, "panic: the actual reason\n") || !strings.HasPrefix(got, "noise line\n") {
		t.Errorf("kept %d bytes, starting %q", len(got), got[:20])
	}
}
