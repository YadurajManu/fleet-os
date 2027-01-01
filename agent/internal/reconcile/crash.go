package reconcile

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/fleet-os/fleet-os/agent/internal/client"
	"github.com/fleet-os/fleet-os/agent/internal/docker"
	"github.com/fleet-os/fleet-os/agent/internal/health"
)

const (
	crashLogLines = 200
	// The control plane refuses more than this, so the limit is applied here
	// where the end of the log, which is the part that matters, can be kept.
	crashLogBytes   = 32_000
	crashErrorBytes = 1_000

	// A container that restarted and has been up for less than this is still
	// flapping. One that has been up longer recovered, and its output is that
	// of a working service rather than of a crash.
	flapWindow = 5 * time.Minute

	// Reports wait here while the control plane is unreachable. Bounded so a
	// long outage on a busy node cannot grow the agent without limit.
	maxPendingCrashes = 20
)

// recordCrash keeps what a failed container can still tell us, just before it
// is removed. Removal deletes its logs and exit state, and after an automatic
// rollback nothing else on the node remembers why the release failed.
//
// Best effort: failing to read the evidence never blocks the removal.
func (e *Engine) recordCrash(ctx context.Context, c docker.ContainerSummary, verdict string) {
	id := c.Labels[docker.LabelDeployment]
	if id == "" {
		return
	}
	for _, pending := range e.crashes {
		// A removal that failed is retried every pass. The first reading was
		// taken while the health verdict was still known, so it stands.
		if pending.ContainerID == c.ID {
			return
		}
	}

	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	state, err := e.Docker.Inspect(ctx, c.ID)
	if err != nil {
		e.Log.Debug("could not inspect a container before removing it", "deployment", id, "err", err)
		return
	}
	if verdict == "" {
		verdict = healthFromStatus(c.Status)
	}
	if !crashed(state, verdict, time.Now()) {
		return
	}

	logs, err := e.Docker.Logs(ctx, c.ID, crashLogLines)
	if err != nil {
		// The exit state is still worth sending without the output.
		e.Log.Debug("could not read a failed container's logs", "deployment", id, "err", err)
	}

	report := client.CrashReport{
		DeploymentID:  id,
		ContainerID:   c.ID,
		State:         state.Status,
		OOMKilled:     state.OOMKilled,
		Restarts:      state.Restarts,
		Health:        verdict,
		Error:         lastBytes(state.Error, crashErrorBytes),
		MemoryLimitMb: int(state.MemoryLimit / (1 << 20)),
		StartedAt:     knownTime(state.StartedAt),
		FinishedAt:    knownTime(state.FinishedAt),
		Logs:          lastBytes(logs, crashLogBytes),
	}
	// Docker resets the exit code when a container starts again, so a zero read
	// from a running one means "not known", not "exited cleanly".
	if !state.Running || state.Restarting {
		code := state.ExitCode
		report.ExitCode = &code
	}

	if len(e.crashes) >= maxPendingCrashes {
		e.crashes = e.crashes[1:]
	}
	e.crashes = append(e.crashes, report)
}

// crashed separates a container that failed from one that is simply no longer
// wanted. Most removals are the second kind: every successful rollout retires
// a healthy container.
func crashed(s *docker.ContainerState, verdict string, now time.Time) bool {
	switch {
	case s.OOMKilled, s.Restarting, s.Error != "":
		return true
	case !s.Running:
		return s.ExitCode != 0
	case verdict == health.StatusUnhealthy:
		return true
	default:
		return s.Restarts > 0 && now.Sub(s.StartedAt) < flapWindow
	}
}

// FlushCrashes sends waiting reports. One the control plane refuses outright is
// dropped: either it predates this endpoint or the deployment is gone, and
// neither changes by asking again. Anything else is kept for the next pass.
func (e *Engine) FlushCrashes(ctx context.Context) {
	for len(e.crashes) > 0 {
		report := e.crashes[0]
		if err := e.Client.ReportCrash(ctx, report); err != nil {
			var apiErr *client.APIError
			refused := errors.As(err, &apiErr) &&
				apiErr.StatusCode < 500 &&
				apiErr.StatusCode != http.StatusTooManyRequests &&
				apiErr.StatusCode != http.StatusRequestTimeout
			if !refused {
				e.Log.Debug("crash report not delivered, will retry", "deployment", report.DeploymentID, "err", err)
				return
			}
			e.Log.Debug("crash report refused", "deployment", report.DeploymentID, "err", err)
		} else {
			e.Log.Info("reported a crashed container", "deployment", report.DeploymentID, "oom_killed", report.OOMKilled)
		}
		e.crashes = e.crashes[1:]
	}
}

// lastBytes keeps the end of text, starting on a whole line where it can.
func lastBytes(text string, limit int) string {
	if len(text) > limit {
		text = text[len(text)-limit:]
		if i := strings.IndexByte(text, '\n'); i >= 0 && i < len(text)-1 {
			text = text[i+1:]
		}
	}
	return strings.ToValidUTF8(text, "\uFFFD")
}

// knownTime drops Docker's year-one placeholder for "this never happened".
func knownTime(t time.Time) *time.Time {
	if t.Year() <= 1 {
		return nil
	}
	return &t
}
