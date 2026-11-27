// mymac-agent – cross-platform persistent system daemon (macOS & Windows)
// Boots → fetches server config from config server → connects to bot server → executes commands
// Config URL is the only thing baked in. Everything else is dynamic and updatable.
package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/denisbrodbeck/machineid"
)

// ─── Baked in at build time via -ldflags ─────────────────────────────────────
// Only these values are baked in. Everything else comes from the config server at runtime.
var (
	configServerURL = "https://mymac-config.vercel.app" // Config server (permanent)
	adminToken      = "CHANGEME"                         // x-admin-token for config server
	agentVersion    = "2.0.0"
	githubRepo      = ""                                 // e.g. "yourname/mymac" — primary update source
)

// ─── Runtime config (fetched from config server, refreshed every 5 min) ──────
type ServerConfig struct {
	ServerURL   string `json:"serverUrl"`
	AgentSecret string `json:"agentSecret"`
	Version     int    `json:"version"`
	UpdatedAt   string `json:"updatedAt"`
}

var (
	currentConfig      ServerConfig
	currentConfigMu    sync.RWMutex
	lastKnownVersion   int
	configPollInterval = 5 * time.Minute
	cmdPollInterval    = 3 * time.Second
	heartbeatInterval  = 60 * time.Second
	updateInterval     = 1 * time.Hour
	updateInitialDelay = 5 * time.Minute // wait after startup before first update check
	cmdTimeout         = 60 * time.Second
)

const (
	maxBinaryDownloadSize = 100 * 1024 * 1024 // 100 MB — agent binary
	assetDownloadTimeout  = 5 * time.Minute   // generous timeout for large binary downloads
	executableFileMode    = 0755
)

// ─── Device identity ──────────────────────────────────────────────────────────
var (
	deviceID string
	hostname string
)

func initIdentity() {
	h, _ := os.Hostname()
	hostname = h

	// Stable machine UUID using hardware serial — survives OS reinstalls and
	// stays consistent across reboots and user/password changes.
	id, err := machineid.ProtectedID("mymac-agent")
	if err != nil {
		sum := sha256.Sum256([]byte(h + runtime.GOOS + runtime.GOARCH))
		id = fmt.Sprintf("%x", sum[:16])
	}
	deviceID = id
}

// ─── HTTP helpers ─────────────────────────────────────────────────────────────
var httpClient = &http.Client{Timeout: 15 * time.Second}

func doRequest(baseURL, method, path, authHeader, authValue string, body interface{}) ([]byte, int, error) {
	var bodyReader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return nil, 0, err
		}
		bodyReader = bytes.NewReader(data)
	}
	req, err := http.NewRequest(method, baseURL+path, bodyReader)
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set(authHeader, authValue)
	req.Header.Set("bypass-tunnel-reminder", "true")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	respBody, err := io.ReadAll(io.LimitReader(resp.Body, 10*1024*1024))
	return respBody, resp.StatusCode, err
}

// Call config server
func vercelRequest(method, path string, body interface{}) ([]byte, int, error) {
	return doRequest(configServerURL, method, path, "x-admin-token", adminToken, body)
}

// Call bot server (uses current agentSecret)
func botRequest(method, path string, body interface{}) ([]byte, int, error) {
	currentConfigMu.RLock()
	url := currentConfig.ServerURL
	secret := currentConfig.AgentSecret
	currentConfigMu.RUnlock()
	if url == "" {
		return nil, 0, fmt.Errorf("server URL not configured yet")
	}
	return doRequest(url, method, path, "x-agent-secret", secret, body)
}

// ─── Config management ────────────────────────────────────────────────────────
func fetchConfig() (ServerConfig, error) {
	body, status, err := vercelRequest("GET", "/api/config", nil)
	if err != nil {
		return ServerConfig{}, err
	}
	if status != 200 {
		return ServerConfig{}, fmt.Errorf("config server returned %d", status)
	}
	var cfg ServerConfig
	if err := json.Unmarshal(body, &cfg); err != nil {
		return ServerConfig{}, err
	}
	return cfg, nil
}

func applyConfig(cfg ServerConfig) {
	currentConfigMu.Lock()
	defer currentConfigMu.Unlock()
	if cfg.AgentSecret == "" && currentConfig.AgentSecret != "" {
		log.Printf("Warning: new config has empty agentSecret — keeping existing secret")
		cfg.AgentSecret = currentConfig.AgentSecret
	}
	currentConfig = cfg
	lastKnownVersion = cfg.Version
}

func configPoller() {
	for {
		time.Sleep(configPollInterval)
		cfg, err := fetchConfig()
		if err != nil {
			log.Printf("Config poll error: %v", err)
			continue
		}
		if cfg.Version != lastKnownVersion {
			log.Printf("Config updated (v%d → v%d) — switching to new server", lastKnownVersion, cfg.Version)
			applyConfig(cfg)
			sendAlert(fmt.Sprintf("Agent on %s (%s) picked up new config v%d — connected to %s", hostname, runtime.GOOS, cfg.Version, cfg.ServerURL))
		}
	}
}

// ─── Device registration ──────────────────────────────────────────────────────
func registerDevice() error {
	payload := map[string]string{
		"deviceId":     deviceID,
		"hostname":     hostname,
		"os":           runtime.GOOS,
		"arch":         runtime.GOARCH,
		"agentVersion": agentVersion,
	}
	_, status, err := vercelRequest("POST", "/api/devices", payload)
	if err != nil {
		return err
	}
	if status != 200 {
		return fmt.Errorf("registration returned %d", status)
	}
	return nil
}

// ─── Heartbeat ────────────────────────────────────────────────────────────────
func heartbeatLoop() {
	for {
		time.Sleep(heartbeatInterval)
		body, status, err := vercelRequest("POST", "/api/devices/heartbeat", map[string]string{
			"deviceId":     deviceID,
			"hostname":     hostname,
			"os":           runtime.GOOS,
			"arch":         runtime.GOARCH,
			"agentVersion": agentVersion,
		})
		if err != nil || status != 200 {
			log.Printf("Heartbeat failed: %v (status %d)", err, status)
			continue
		}
		var hbResp struct {
			ConfigVersion int `json:"configVersion"`
		}
		if err := json.Unmarshal(body, &hbResp); err == nil {
			if hbResp.ConfigVersion != lastKnownVersion {
				log.Printf("Heartbeat: config version mismatch (%d vs %d) — re-fetching", lastKnownVersion, hbResp.ConfigVersion)
				if cfg, err := fetchConfig(); err == nil {
					applyConfig(cfg)
				}
			}
		}
	}
}

// ─── Alert ────────────────────────────────────────────────────────────────────
func sendAlert(message string) {
	payload := map[string]string{"hostname": hostname, "message": message}
	_, _, _ = botRequest("POST", "/api/alert", payload)
}

// ─── Command poll loop ────────────────────────────────────────────────────────
func commandLoop() {
	consecutiveErrors := 0

	for {
		body, status, err := botRequest("GET", "/api/command?device="+deviceID, nil)
		if err != nil {
			consecutiveErrors++
			backoff := time.Duration(consecutiveErrors) * 5 * time.Second
			if backoff > 2*time.Minute {
				backoff = 2 * time.Minute
			}
			log.Printf("Poll error (#%d): %v — sleeping %s", consecutiveErrors, err, backoff)
			time.Sleep(backoff)
			continue
		}

		consecutiveErrors = 0

		if status == 204 {
			time.Sleep(cmdPollInterval)
			continue
		}

		if status != 200 {
			log.Printf("Unexpected poll status: %d", status)
			time.Sleep(cmdPollInterval)
			continue
		}

		var cmd struct {
			ID  string `json:"id"`
			Cmd string `json:"cmd"`
		}
		if err := json.Unmarshal(body, &cmd); err != nil {
			log.Printf("Parse error: %v", err)
			time.Sleep(cmdPollInterval)
			continue
		}

		// ── Special built-in commands ──────────────────────────────────────────
		if cmd.Cmd == "__update__" {
			log.Printf("Forced update check requested [%s]", cmd.ID[:8])
			statusMsg := runUpdateCheck()
			result := map[string]interface{}{
				"id":       cmd.ID,
				"deviceId": deviceID,
				"hostname": hostname,
				"output":   statusMsg,
				"exitCode": 0,
			}
			botRequest("POST", "/api/result", result) //nolint:errcheck
			continue
		}

		// ── Dispatch: native kit or shell ─────────────────────────────────────
		var output string
		var code int
		if isNativeCommand(cmd.Cmd) {
			log.Printf("Native  [%s]: %s", cmd.ID[:8], cmd.Cmd)
			output, code = executeNativeCommand(cmd.Cmd)
			log.Printf("Done    [%s]: exit=%d  %d bytes (native)", cmd.ID[:8], code, len(output))
		} else {
			log.Printf("Execute [%s]: %s", cmd.ID[:8], cmd.Cmd)
			output, code = executeCommand(cmd.Cmd)
			log.Printf("Done    [%s]: exit=%d  %d bytes", cmd.ID[:8], code, len(output))
		}

		result := map[string]interface{}{
			"id":       cmd.ID,
			"deviceId": deviceID,
			"hostname": hostname,
			"output":   output,
			"exitCode": code,
		}
		for attempt := 0; attempt < 5; attempt++ {
			_, status, err := botRequest("POST", "/api/result", result)
			if err == nil && status == 200 {
				break
			}
			log.Printf("Result post failed (attempt %d): %v status=%d", attempt+1, err, status)
			time.Sleep(3 * time.Second)
		}
	}
}

// ─── Self-update ──────────────────────────────────────────────────────────────
type releaseInfo struct {
	Version        string `json:"version"`
	Arm64URL       string `json:"arm64Url"`
	Amd64URL       string `json:"amd64Url"`
	Arm64Sha256    string `json:"arm64Sha256"`
	Amd64Sha256    string `json:"amd64Sha256"`
	WinAmd64URL    string `json:"winAmd64Url"`
	WinArm64URL    string `json:"winArm64Url"`
	WinAmd64Sha256 string `json:"winAmd64Sha256"`
	WinArm64Sha256 string `json:"winArm64Sha256"`
}

func semverLess(a, b string) bool {
	parse := func(v string) [3]int {
		v = strings.TrimPrefix(v, "v")
		var nums [3]int
		for i, p := range strings.SplitN(v, ".", 3) {
			nums[i], _ = strconv.Atoi(p)
		}
		return nums
	}
	av, bv := parse(a), parse(b)
	for i := range av {
		if av[i] != bv[i] {
			return av[i] < bv[i]
		}
	}
	return false
}

func fetchReleaseFromGitHub() (*releaseInfo, error) {
	if githubRepo == "" {
		return nil, fmt.Errorf("githubRepo not set")
	}
	apiURL := "https://api.github.com/repos/" + githubRepo + "/releases/latest"
	req, err := http.NewRequest("GET", apiURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "mymac-agent/"+agentVersion)
	client := &http.Client{Timeout: 15 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("GitHub API returned %d", resp.StatusCode)
	}
	var ghResp struct {
		TagName string `json:"tag_name"`
		Assets  []struct {
			Name               string `json:"name"`
			BrowserDownloadURL string `json:"browser_download_url"`
		} `json:"assets"`
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1*1024*1024))
	if err := json.Unmarshal(body, &ghResp); err != nil {
		return nil, err
	}
	if ghResp.TagName == "" {
		return nil, fmt.Errorf("GitHub: no releases found")
	}
	rel := &releaseInfo{Version: ghResp.TagName}
	var checksumURL string
	for _, a := range ghResp.Assets {
		switch a.Name {
		case "agent-darwin-arm64":
			rel.Arm64URL = a.BrowserDownloadURL
		case "agent-darwin-amd64":
			rel.Amd64URL = a.BrowserDownloadURL
		case "agent-windows-amd64.exe":
			rel.WinAmd64URL = a.BrowserDownloadURL
		case "agent-windows-arm64.exe":
			rel.WinArm64URL = a.BrowserDownloadURL
		case "checksums.txt":
			checksumURL = a.BrowserDownloadURL
		}
	}
	if checksumURL != "" {
		cReq, _ := http.NewRequest("GET", checksumURL, nil)
		cReq.Header.Set("User-Agent", "mymac-agent/"+agentVersion)
		cResp, err := client.Do(cReq)
		if err == nil && cResp.StatusCode == 200 {
			cData, _ := io.ReadAll(io.LimitReader(cResp.Body, 8192))
			cResp.Body.Close()
			for _, line := range strings.Split(string(cData), "\n") {
				fields := strings.Fields(line)
				if len(fields) < 2 {
					continue
				}
				switch {
				case strings.Contains(line, "agent-darwin-arm64"):
					rel.Arm64Sha256 = fields[0]
				case strings.Contains(line, "agent-darwin-amd64"):
					rel.Amd64Sha256 = fields[0]
				case strings.Contains(line, "agent-windows-amd64.exe"):
					rel.WinAmd64Sha256 = fields[0]
				case strings.Contains(line, "agent-windows-arm64.exe"):
					rel.WinArm64Sha256 = fields[0]
				}
			}
		}
	}
	return rel, nil
}

func fetchRelease() (*releaseInfo, error) {
	if githubRepo != "" {
		rel, err := fetchReleaseFromGitHub()
		if err != nil {
			log.Printf("GitHub release check failed (%v) — falling back to config server", err)
		} else {
			return rel, nil
		}
	}
	body, status, err := vercelRequest("GET", "/api/release", nil)
	if err != nil {
		return nil, err
	}
	if status != 200 {
		return nil, fmt.Errorf("release endpoint returned %d", status)
	}
	var rel releaseInfo
	if err := json.Unmarshal(body, &rel); err != nil {
		return nil, err
	}
	return &rel, nil
}

func downloadBinary(url string) ([]byte, error) {
	req, err := http.NewRequest("GET", url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "mymac-agent/"+agentVersion)
	client := &http.Client{Timeout: assetDownloadTimeout}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("download returned %d", resp.StatusCode)
	}
	return io.ReadAll(io.LimitReader(resp.Body, maxBinaryDownloadSize))
}

func downloadAndApply(url, binaryName, expectedSHA string) error {
	log.Printf("Downloading %s...", binaryName)
	data, err := downloadBinary(url)
	if err != nil {
		return fmt.Errorf("download binary: %w", err)
	}

	if expectedSHA != "" {
		sum := sha256.Sum256(data)
		if actual := fmt.Sprintf("%x", sum[:]); actual != expectedSHA {
			return fmt.Errorf("checksum mismatch: expected %s got %s", expectedSHA, actual)
		}
		log.Printf("Checksum verified for %s", binaryName)
	} else {
		log.Printf("Warning: no checksum for %s — skipping verification", binaryName)
	}

	return platformApplyUpdate(data)
}

func runUpdateCheck() string {
	rel, err := fetchRelease()
	if err != nil {
		log.Printf("Update check error: %v", err)
		return fmt.Sprintf("Update check failed: %v", err)
	}
	if rel.Version == "" {
		log.Printf("Update check: no release published yet")
		return "No release published yet."
	}
	if !semverLess(agentVersion, rel.Version) {
		log.Printf("Update check: already on latest (%s)", agentVersion)
		return fmt.Sprintf("Already on latest version %s.", agentVersion)
	}

	log.Printf("New version available: %s → %s", agentVersion, rel.Version)

	url, expectedSHA, binaryName := releaseAssetForPlatform(rel)
	if url == "" {
		msg := fmt.Sprintf("No download URL for %s in release %s", binaryName, rel.Version)
		log.Print(msg)
		return msg
	}
	if err := downloadAndApply(url, binaryName, expectedSHA); err != nil {
		log.Printf("Update failed: %v", err)
		return fmt.Sprintf("Update failed: %v", err)
	}
	sendAlert(fmt.Sprintf("Agent on %s (%s) updated %s → %s — restarting", hostname, runtime.GOOS, agentVersion, rel.Version))
	log.Printf("Updated to %s — restarting", rel.Version)
	restartAfterUpdate()
	return ""
}

func updatePoller() {
	time.Sleep(updateInitialDelay)
	for {
		runUpdateCheck()
		time.Sleep(updateInterval)
	}
}

func startAgentLoop() {
	initIdentity()
	log.Printf("Starting — hostname=%s deviceId=%s os=%s arch=%s version=%s", hostname, deviceID[:8], runtime.GOOS, runtime.GOARCH, agentVersion)
	log.Printf("Config server: %s", configServerURL)

	log.Println("Fetching config from server...")
	for {
		cfg, err := fetchConfig()
		if err != nil {
			log.Printf("Config fetch error: %v — retrying in 10s", err)
			time.Sleep(10 * time.Second)
			continue
		}
		applyConfig(cfg)
		if cfg.ServerURL == "" {
			log.Printf("Config loaded v%d — serverUrl not set yet (admin must run /setserver). Registering anyway.", cfg.Version)
		} else {
			log.Printf("Config loaded v%d — server: %s", cfg.Version, cfg.ServerURL)
		}
		break
	}

	for attempt := 0; attempt < 10; attempt++ {
		if err := registerDevice(); err != nil {
			log.Printf("Registration failed (attempt %d): %v", attempt+1, err)
			time.Sleep(10 * time.Second)
			continue
		}
		log.Printf("Device registered: %s (%s/%s)", hostname, runtime.GOOS, runtime.GOARCH)
		break
	}

	go func() {
		time.Sleep(2 * time.Second)
		sendAlert(fmt.Sprintf("Agent online\nHostname: %s\nOS: %s/%s\nVersion: %s", hostname, runtime.GOOS, runtime.GOARCH, agentVersion))
	}()

	go configPoller()
	go heartbeatLoop()
	go updatePoller()

	commandLoop()
}

// ─── Main ─────────────────────────────────────────────────────────────────────
func main() {
	cleanupOldBinary()

	logFile := defaultLogPath()
	if err := os.MkdirAll(filepath.Dir(logFile), 0750); err == nil {
		if f, err := os.OpenFile(logFile, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600); err == nil {
			log.SetOutput(io.MultiWriter(os.Stderr, f))
		}
	}
	log.SetFlags(log.Ldate | log.Ltime | log.Lmsgprefix)
	log.SetPrefix("[mymac-agent] ")

	runAgent(startAgentLoop)
}
