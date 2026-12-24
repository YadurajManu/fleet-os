package capability

type DatabaseConnector struct {
	ID       string `json:"id"`
	FleetID  string `json:"fleet_id"`
	Network  string `json:"network"`
	Name     string `json:"name"`
	Engine   string `json:"engine"`
	Image    string `json:"image"`
	URL      string `json:"url"`
	Token    string `json:"token"`
	SourceID string `json:"source_id,omitempty"`
	Purpose  string `json:"purpose,omitempty"`
}
