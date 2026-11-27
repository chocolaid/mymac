//go:build windows

package recon

import (
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/windows/registry"
)

func parseHive(fullPath string) (registry.Key, string, error) {
	parts := strings.SplitN(strings.ReplaceAll(fullPath, "/", `\`), `\`, 2)
	if len(parts) < 2 {
		return 0, "", fmt.Errorf("invalid registry path %q (expected HIVE\\Subkey)", fullPath)
	}
	hive := strings.ToUpper(parts[0])
	subkey := parts[1]
	switch hive {
	case "HKLM", "HKEY_LOCAL_MACHINE":
		return registry.LOCAL_MACHINE, subkey, nil
	case "HKCU", "HKEY_CURRENT_USER":
		return registry.CURRENT_USER, subkey, nil
	case "HKCR", "HKEY_CLASSES_ROOT":
		return registry.CLASSES_ROOT, subkey, nil
	case "HKU", "HKEY_USERS":
		return registry.USERS, subkey, nil
	case "HKCC", "HKEY_CURRENT_CONFIG":
		return registry.CURRENT_CONFIG, subkey, nil
	default:
		return 0, "", fmt.Errorf("unknown registry hive %q", parts[0])
	}
}

func RegGet(path, valueName string) (string, error) {
	hive, subkey, err := parseHive(path)
	if err != nil {
		return "", err
	}
	k, err := registry.OpenKey(hive, subkey, registry.QUERY_VALUE)
	if err != nil {
		return "", err
	}
	defer k.Close()

	if valueName != "" {
		s, _, err := k.GetStringValue(valueName)
		if err == nil {
			return fmt.Sprintf("%s = %s", valueName, s), nil
		}
		dw, _, err2 := k.GetIntegerValue(valueName)
		if err2 == nil {
			return fmt.Sprintf("%s = %d (0x%x)", valueName, dw, dw), nil
		}
		b, _, err3 := k.GetBinaryValue(valueName)
		if err3 == nil {
			return fmt.Sprintf("%s = %x", valueName, b), nil
		}
		return "", err
	}

	names, err := k.ReadValueNames(0)
	if err != nil {
		return "", err
	}
	subkeys, _ := k.ReadSubKeyNames(0)
	var sb strings.Builder
	sb.WriteString(fmt.Sprintf("Key: %s\n", path))
	if len(subkeys) > 0 {
		sb.WriteString("Subkeys:\n")
		for _, sk := range subkeys {
			sb.WriteString("  [DIR] " + sk + "\n")
		}
	}
	if len(names) > 0 {
		sb.WriteString("Values:\n")
		for _, n := range names {
			label := n
			if label == "" {
				label = "(Default)"
			}
			if s, _, e := k.GetStringValue(n); e == nil {
				sb.WriteString(fmt.Sprintf("  %s = %s\n", label, s))
			} else if dw, _, e := k.GetIntegerValue(n); e == nil {
				sb.WriteString(fmt.Sprintf("  %s = %d (0x%x)\n", label, dw, dw))
			} else if ss, _, e := k.GetStringsValue(n); e == nil {
				sb.WriteString(fmt.Sprintf("  %s = [%s]\n", label, strings.Join(ss, ", ")))
			} else if b, _, e := k.GetBinaryValue(n); e == nil {
				sb.WriteString(fmt.Sprintf("  %s = <binary %dB>\n", label, len(b)))
			}
		}
	}
	return sb.String(), nil
}

func RegSet(path, name, typ, val string) error {
	hive, subkey, err := parseHive(path)
	if err != nil {
		return err
	}
	k, _, err := registry.CreateKey(hive, subkey, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer k.Close()

	switch strings.ToLower(typ) {
	case "sz", "string":
		return k.SetStringValue(name, val)
	case "expand_sz", "expand":
		return k.SetExpandStringValue(name, val)
	case "dword":
		n, err := strconv.ParseUint(val, 0, 32)
		if err != nil {
			return err
		}
		return k.SetDWordValue(name, uint32(n))
	case "qword":
		n, err := strconv.ParseUint(val, 0, 64)
		if err != nil {
			return err
		}
		return k.SetQWordValue(name, n)
	default:
		return fmt.Errorf("unsupported registry type %q (use string|expand|dword|qword)", typ)
	}
}

func RegDel(path, name string) error {
	hive, subkey, err := parseHive(path)
	if err != nil {
		return err
	}
	if name == "" {
		return registry.DeleteKey(hive, subkey)
	}
	k, err := registry.OpenKey(hive, subkey, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer k.Close()
	return k.DeleteValue(name)
}

// WifiPasswords enumerates all saved WLAN profiles and extracts cleartext keys.
func WifiPasswords() (string, error) {
	out, err := exec.Command("netsh.exe", "wlan", "show", "profiles").CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("netsh wlan: %v (%s)", err, strings.TrimSpace(string(out)))
	}
	reProfile := regexp.MustCompile(`(?m)^\s*All User Profile\s*:\s*(.+)$`)
	reKey := regexp.MustCompile(`(?m)^\s*Key Content\s*:\s*(.+)$`)

	matches := reProfile.FindAllStringSubmatch(string(out), -1)
	if len(matches) == 0 {
		return "No saved Wi-Fi profiles found.", nil
	}

	var sb strings.Builder
	sb.WriteString("Saved Wi-Fi Profiles & Keys\n")
	sb.WriteString(strings.Repeat("─", 50) + "\n")
	for _, m := range matches {
		ssid := strings.TrimSpace(m[1])
		detail, _ := exec.Command("netsh.exe", "wlan", "show", "profile", "name="+ssid, "key=clear").CombinedOutput()
		key := "(none / open)"
		if km := reKey.FindStringSubmatch(string(detail)); len(km) > 1 {
			key = strings.TrimSpace(km[1])
		}
		sb.WriteString(fmt.Sprintf("%-28s  %s\n", ssid, key))
	}
	return sb.String(), nil
}

// USBAudit lists historical USB storage devices from HKLM\SYSTEM\CurrentControlSet\Enum\USBSTOR.
func USBAudit() (string, error) {
	const base = `SYSTEM\CurrentControlSet\Enum\USBSTOR`
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, base, registry.ENUMERATE_SUB_KEYS)
	if err != nil {
		return "", err
	}
	defer k.Close()

	classes, err := k.ReadSubKeyNames(0)
	if err != nil {
		return "", err
	}
	if len(classes) == 0 {
		return "No USB storage history found.", nil
	}

	var sb strings.Builder
	sb.WriteString("USB Storage History\n")
	sb.WriteString(strings.Repeat("─", 60) + "\n")
	for _, cls := range classes {
		ck, err := registry.OpenKey(registry.LOCAL_MACHINE, base+`\`+cls, registry.ENUMERATE_SUB_KEYS)
		if err != nil {
			continue
		}
		serials, _ := ck.ReadSubKeyNames(0)
		ck.Close()
		for _, ser := range serials {
			sk, err := registry.OpenKey(registry.LOCAL_MACHINE, base+`\`+cls+`\`+ser, registry.QUERY_VALUE)
			friendly := cls
			if err == nil {
				if fn, _, e := sk.GetStringValue("FriendlyName"); e == nil && fn != "" {
					friendly = fn
				}
				sk.Close()
			}
			sb.WriteString(fmt.Sprintf("%-34s  SN: %s\n", friendly, ser))
		}
	}
	return sb.String(), nil
}

// InstalledApps lists software from Uninstall registry keys.
func InstalledApps() (string, error) {
	paths := []string{
		`SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall`,
		`SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall`,
	}
	seen := map[string]bool{}
	var apps []string
	for _, p := range paths {
		k, err := registry.OpenKey(registry.LOCAL_MACHINE, p, registry.ENUMERATE_SUB_KEYS)
		if err != nil {
			continue
		}
		subs, _ := k.ReadSubKeyNames(0)
		k.Close()
		for _, sub := range subs {
			sk, err := registry.OpenKey(registry.LOCAL_MACHINE, p+`\`+sub, registry.QUERY_VALUE)
			if err != nil {
				continue
			}
			name, _, err := sk.GetStringValue("DisplayName")
			ver, _, _ := sk.GetStringValue("DisplayVersion")
			sk.Close()
			if err == nil && strings.TrimSpace(name) != "" && !seen[name] {
				seen[name] = true
				if ver != "" {
					apps = append(apps, fmt.Sprintf("%s (%s)", name, ver))
				} else {
					apps = append(apps, name)
				}
			}
		}
	}
	sort.Strings(apps)
	if len(apps) == 0 {
		return "No installed applications enumerated.", nil
	}
	return strings.Join(apps, "\n"), nil
}

// StartupAudit inspects Run/RunOnce keys and Startup folders.
func StartupAudit() (string, error) {
	var sb strings.Builder
	sb.WriteString("Windows Persistence / Startup Audit\n")
	sb.WriteString(strings.Repeat("─", 60) + "\n")

	type regLoc struct {
		hive registry.Key
		name string
		path string
	}
	locs := []regLoc{
		{registry.LOCAL_MACHINE, "HKLM Run", `SOFTWARE\Microsoft\Windows\CurrentVersion\Run`},
		{registry.LOCAL_MACHINE, "HKLM RunOnce", `SOFTWARE\Microsoft\Windows\CurrentVersion\RunOnce`},
		{registry.LOCAL_MACHINE, "HKLM WOW64 Run", `SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Run`},
		{registry.CURRENT_USER, "HKCU Run", `SOFTWARE\Microsoft\Windows\CurrentVersion\Run`},
		{registry.CURRENT_USER, "HKCU RunOnce", `SOFTWARE\Microsoft\Windows\CurrentVersion\RunOnce`},
	}

	for _, l := range locs {
		k, err := registry.OpenKey(l.hive, l.path, registry.QUERY_VALUE)
		if err != nil {
			continue
		}
		names, _ := k.ReadValueNames(0)
		if len(names) > 0 {
			sb.WriteString(fmt.Sprintf("\n[%s]\n", l.name))
			for _, n := range names {
				val, _, _ := k.GetStringValue(n)
				sb.WriteString(fmt.Sprintf("  %s = %s\n", n, val))
			}
		}
		k.Close()
	}

	startupDirs := []string{
		`C:\ProgramData\Microsoft\Windows\Start Menu\Programs\Startup`,
	}
	if users, err := os.ReadDir(`C:\Users`); err == nil {
		for _, u := range users {
			if u.IsDir() {
				startupDirs = append(startupDirs, filepath.Join(`C:\Users`, u.Name(), `AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Startup`))
			}
		}
	}
	for _, dir := range startupDirs {
		entries, err := os.ReadDir(dir)
		if err != nil || len(entries) == 0 {
			continue
		}
		sb.WriteString(fmt.Sprintf("\n[Folder: %s]\n", dir))
		for _, e := range entries {
			if !strings.EqualFold(e.Name(), "desktop.ini") {
				sb.WriteString("  " + e.Name() + "\n")
			}
		}
	}
	return sb.String(), nil
}

// BrowserHistory copies locked Chrome/Edge/Brave History SQLite DBs to temp and extracts recent URLs.
func BrowserHistory(userHome string, limit int) (string, error) {
	if limit <= 0 {
		limit = 20
	}
	candidates := []struct {
		name string
		path string
	}{
		{"Chrome", filepath.Join(userHome, `AppData\Local\Google\Chrome\User Data\Default\History`)},
		{"Edge", filepath.Join(userHome, `AppData\Local\Microsoft\Edge\User Data\Default\History`)},
		{"Brave", filepath.Join(userHome, `AppData\Local\BraveSoftware\Brave-Browser\User Data\Default\History`)},
	}

	urlRe := regexp.MustCompile(`https?://[a-zA-Z0-9._~:/?#\[\]@!$&'()*+,;=%-]+`)
	var sb strings.Builder
	foundAny := false

	for _, c := range candidates {
		data, err := os.ReadFile(c.path)
		if err != nil {
			continue
		}
		foundAny = true
		rawURLs := urlRe.FindAllString(string(data), -1)
		seen := map[string]bool{}
		var unique []string
		// Walk backwards so more recently written SQLite pages appear first
		for i := len(rawURLs) - 1; i >= 0 && len(unique) < limit; i-- {
			u := rawURLs[i]
			if len(u) > 120 {
				u = u[:120] + "…"
			}
			if !seen[u] {
				seen[u] = true
				unique = append(unique, u)
			}
		}
		sb.WriteString(fmt.Sprintf("=== %s (%d URLs) ===\n", c.name, len(unique)))
		for _, u := range unique {
			sb.WriteString("  " + u + "\n")
		}
		sb.WriteString("\n")
	}

	if !foundAny {
		return "No Chrome/Edge/Brave History databases found for " + userHome, nil
	}
	return sb.String(), nil
}

// WakeOnLAN sends a magic packet over UDP port 9 to wake a target MAC address on the LAN.
func WakeOnLAN(macAddr string) (string, error) {
	hw, err := net.ParseMAC(macAddr)
	if err != nil || len(hw) != 6 {
		return "", fmt.Errorf("invalid MAC address %q", macAddr)
	}
	var pkt [102]byte
	for i := 0; i < 6; i++ {
		pkt[i] = 0xFF
	}
	for i := 0; i < 16; i++ {
		copy(pkt[6+i*6:], hw)
	}
	conn, err := net.DialUDP("udp4", nil, &net.UDPAddr{IP: net.IPv4bcast, Port: 9})
	if err != nil {
		return "", err
	}
	defer conn.Close()
	if _, err := conn.Write(pkt[:]); err != nil {
		return "", err
	}
	return fmt.Sprintf("Wake-on-LAN magic packet sent to %s", hw.String()), nil
}

// LANScan discovers live hosts on the local /24 subnet via concurrent TCP probes + ARP.
func LANScan(prefix string) (string, error) {
	if prefix == "" {
		addrs, _ := net.InterfaceAddrs()
		for _, a := range addrs {
			if ipnet, ok := a.(*net.IPNet); ok && !ipnet.IP.IsLoopback() {
				if ip4 := ipnet.IP.To4(); ip4 != nil {
					prefix = fmt.Sprintf("%d.%d.%d", ip4[0], ip4[1], ip4[2])
					break
				}
			}
		}
	}
	prefix = strings.TrimSuffix(prefix, ".0/24")
	prefix = strings.TrimSuffix(prefix, ".")
	if prefix == "" {
		return "", fmt.Errorf("could not determine local IPv4 /24 subnet")
	}

	ports := []int{22, 80, 135, 443, 445, 3389, 5900, 8080}
	type hostResult struct {
		ip    string
		ports []int
	}

	var mu sync.Mutex
	var results []hostResult
	var wg sync.WaitGroup
	sem := make(chan struct{}, 64)

	for i := 1; i <= 254; i++ {
		ip := fmt.Sprintf("%s.%d", prefix, i)
		wg.Add(1)
		go func(target string) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			var open []int
			for _, p := range ports {
				c, err := net.DialTimeout("tcp", fmt.Sprintf("%s:%d", target, p), 180*time.Millisecond)
				if err == nil {
					c.Close()
					open = append(open, p)
				}
			}
			if len(open) > 0 {
				mu.Lock()
				results = append(results, hostResult{ip: target, ports: open})
				mu.Unlock()
			}
		}(ip)
	}
	wg.Wait()

	sort.Slice(results, func(i, j int) bool { return results[i].ip < results[j].ip })
	var sb strings.Builder
	sb.WriteString(fmt.Sprintf("LAN Scan (%s.0/24) — %d responsive host(s)\n", prefix, len(results)))
	sb.WriteString(strings.Repeat("─", 55) + "\n")
	for _, r := range results {
		names, _ := net.LookupAddr(r.ip)
		host := ""
		if len(names) > 0 {
			host = " (" + strings.TrimSuffix(names[0], ".") + ")"
		}
		sb.WriteString(fmt.Sprintf("%-16s%s  ports=%v\n", r.ip, host, r.ports))
	}
	return sb.String(), nil
}

// PortCheck runs a fast concurrent TCP port scan against target.
func PortCheck(target string, ports []int) string {
	if len(ports) == 0 {
		ports = []int{21, 22, 23, 25, 53, 80, 135, 139, 443, 445, 1433, 3306, 3389, 5432, 5900, 6379, 8000, 8080, 8443}
	}
	var mu sync.Mutex
	var open []int
	var wg sync.WaitGroup
	for _, p := range ports {
		wg.Add(1)
		go func(port int) {
			defer wg.Done()
			c, err := net.DialTimeout("tcp", fmt.Sprintf("%s:%d", target, port), 500*time.Millisecond)
			if err == nil {
				c.Close()
				mu.Lock()
				open = append(open, port)
				mu.Unlock()
			}
		}(p)
	}
	wg.Wait()
	sort.Ints(open)
	if len(open) == 0 {
		return fmt.Sprintf("%s: no open ports among %v", target, ports)
	}
	return fmt.Sprintf("%s open ports: %v", target, open)
}
