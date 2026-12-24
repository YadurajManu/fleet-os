package docker

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"strings"

	"github.com/fleet-os/fleet-os/agent/internal/capability"
)

const connectorOwner = "io.fleet.db-connector"
const connectorNetwork = "io.fleet.connector-network"
const connectorHash = "io.fleet.connector-hash"
const connectorKind = "io.fleet.connector-kind"

var connectorID = regexp.MustCompile("^[a-f0-9-]{36}$")
var connectorImage = regexp.MustCompile("^[a-zA-Z0-9.:-]+/fleet-databases/connector@sha256:[a-f0-9]{64}$")
var connectorDNS = regexp.MustCompile("^[a-z0-9][a-z0-9-]{0,62}$")

func ConnectorName(deployment, link string) string { return "fleet-link-" + deployment + "-" + link }

func (c *Client) EnsureConnector(ctx context.Context, s capability.DatabaseConnector, deployment, node, auth string) error {
	endpoint, err := url.Parse(s.URL)
	linkPath := "/database-links/" + deployment + "/" + s.ID
	replicationPath := "/database-replication/" + deployment + "/" + s.ID
	replication := s.Purpose == "replication" && s.SourceID == deployment && endpoint != nil && strings.HasSuffix(endpoint.Path, replicationPath)
	if err != nil || endpoint.Scheme != "wss" || endpoint.Host == "" || endpoint.User != nil || (!replication && (s.Purpose != "" || s.SourceID != "" || !strings.HasSuffix(endpoint.Path, linkPath))) || !connectorID.MatchString(deployment) || !connectorID.MatchString(s.ID) || node == "" || !connectorID.MatchString(s.FleetID) || !databaseNetworkName.MatchString(s.Network) || !connectorImage.MatchString(s.Image) || !connectorDNS.MatchString(s.Name) || len(s.Token) != 64 || (s.Engine != "redis" && s.Engine != "postgres") {
		return fmt.Errorf("invalid database connector")
	}
	if auth != "" {
		var creds struct{ ServerAddress string }
		if json.Unmarshal([]byte(auth), &creds) != nil || strings.Split(s.Image, "/")[0] != strings.TrimPrefix(strings.TrimPrefix(creds.ServerAddress, "https://"), "http://") {
			return fmt.Errorf("connector registry mismatch")
		}
	}
	name := ConnectorName(deployment, s.ID)
	raw, _ := json.Marshal(s)
	hash := fmt.Sprintf("%x", sha256.Sum256(raw))
	old, err := c.Inspect(ctx, name)
	if err == nil {
		if old.Labels[connectorOwner] != node {
			return fmt.Errorf("connector ownership mismatch")
		}
		if old.Labels[connectorHash] == hash {
			if old.Running {
				return nil
			}
			return c.Start(ctx, old.ID)
		}
	} else if !IsNotFound(err) {
		return err
	}
	if err := c.ensureDatabaseNetwork(ctx, DatabaseIdentity{FleetID: s.FleetID}, s.Network); err != nil {
		return err
	}
	if err := c.PullForPlatform(ctx, s.Image, auth, "", nil); err != nil {
		return err
	}
	if old != nil {
		if err := c.Remove(ctx, old.ID); err != nil {
			return err
		}
	}
	aliases := []string{s.Name + ".fleet.internal"}
	if s.Engine == "postgres" {
		aliases = append(aliases, s.Name+"-pool.fleet.internal")
	}
	body := map[string]any{
		"Image": s.Image, "Labels": map[string]string{connectorOwner: node, connectorNetwork: s.Network, connectorHash: hash, connectorKind: s.Purpose},
		"Env":              []string{"FLEET_LINK_URL=" + s.URL, "FLEET_LINK_TOKEN=" + s.Token, "FLEET_LINK_ENGINE=" + s.Engine},
		"HostConfig":       map[string]any{"NetworkMode": s.Network, "ReadonlyRootfs": true, "CapDrop": []string{"ALL"}, "Memory": 32 << 20, "RestartPolicy": map[string]string{"Name": "unless-stopped"}},
		"NetworkingConfig": map[string]any{"EndpointsConfig": map[string]any{s.Network: map[string]any{"Aliases": aliases}}},
	}
	if err := c.do(ctx, "POST", "/"+c.api(ctx)+"/containers/create?name="+name, body, nil); err != nil {
		return err
	}
	return c.Start(ctx, name)
}

func (c *Client) RemoveDatabaseConnector(ctx context.Context, deployment, link, node string) error {
	if !connectorID.MatchString(deployment) || !connectorID.MatchString(link) || node == "" {
		return databaseFailure("connector removal scope")
	}
	name := ConnectorName(deployment, link)
	state, err := c.Inspect(ctx, name)
	if IsNotFound(err) {
		return nil
	}
	if err != nil || state.Labels[connectorOwner] != node || state.Labels[connectorKind] != "replication" {
		return databaseFailure("connector removal ownership")
	}
	return c.Remove(ctx, state.ID)
}
func (c *Client) PruneConnectors(ctx context.Context, node string, wanted map[string]bool) error {
	filters, _ := json.Marshal(map[string][]string{"label": {connectorOwner + "=" + node}})
	var rows []ContainerSummary
	base := "/" + c.api(ctx)
	if err := c.do(ctx, "GET", base+"/containers/json?all=1&filters="+url.QueryEscape(string(filters)), nil, &rows); err != nil {
		return err
	}
	for _, row := range rows {
		if node == "" || row.Labels[connectorOwner] != node || row.Labels[connectorKind] == "replication" || len(row.Names) == 0 || !strings.HasPrefix(row.Names[0], "/fleet-link-") || wanted[strings.TrimPrefix(row.Names[0], "/")] {
			continue
		}
		if err := c.Remove(ctx, row.ID); err != nil {
			return err
		}
		// Docker refuses removal while any app or another link is attached.
		network := row.Labels[connectorNetwork]
		if databaseNetworkName.MatchString(network) && row.NetworkSettings != nil {
			if _, ok := row.NetworkSettings.Networks[network]; ok {
				_ = c.do(ctx, "DELETE", base+"/networks/"+network, nil, nil)
			}
		}
	}
	return nil
}
