//go:build windows

package proc

import (
	"fmt"
	"os/exec"
	"sort"
	"strconv"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	modKernel32              = windows.NewLazySystemDLL("kernel32.dll")
	modPsapi                 = windows.NewLazySystemDLL("psapi.dll")
	modShell32               = windows.NewLazySystemDLL("shell32.dll")
	procProcessIdToSessionId = modKernel32.NewProc("ProcessIdToSessionId")
	procGetProcessMemoryInfo = modPsapi.NewProc("GetProcessMemoryInfo")
	procIsUserAnAdmin        = modShell32.NewProc("IsUserAnAdmin")
)

type processMemoryCounters struct {
	Cb                         uint32
	PageFaultCount             uint32
	PeakWorkingSetSize         uintptr
	WorkingSetSize             uintptr
	QuotaPeakPagedPoolUsage    uintptr
	QuotaPagedPoolUsage        uintptr
	QuotaPeakNonPagedPoolUsage uintptr
	QuotaNonPagedPoolUsage     uintptr
	PagefileUsage              uintptr
	PeakPagefileUsage          uintptr
}

type ProcInfo struct {
	PID     uint32
	PPID    uint32
	Session uint32
	MemMB   float64
	Name    string
}

func getMemMB(pid uint32) float64 {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.PROCESS_VM_READ, false, pid)
	if err != nil {
		return 0
	}
	defer windows.CloseHandle(h)
	var pmc processMemoryCounters
	pmc.Cb = uint32(unsafe.Sizeof(pmc))
	r, _, _ := procGetProcessMemoryInfo.Call(uintptr(h), uintptr(unsafe.Pointer(&pmc)), uintptr(pmc.Cb))
	if r == 0 {
		return 0
	}
	return float64(pmc.WorkingSetSize) / (1024 * 1024)
}

// List returns all running Windows processes sorted by memory usage descending.
func List() ([]ProcInfo, error) {
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil, fmt.Errorf("CreateToolhelp32Snapshot: %w", err)
	}
	defer windows.CloseHandle(snap)

	var pe windows.ProcessEntry32
	pe.Size = uint32(unsafe.Sizeof(pe))
	if err := windows.Process32First(snap, &pe); err != nil {
		return nil, err
	}

	var out []ProcInfo
	for {
		var sid uint32
		procProcessIdToSessionId.Call(uintptr(pe.ProcessID), uintptr(unsafe.Pointer(&sid)))
		out = append(out, ProcInfo{
			PID:     pe.ProcessID,
			PPID:    pe.ParentProcessID,
			Session: sid,
			MemMB:   getMemMB(pe.ProcessID),
			Name:    windows.UTF16ToString(pe.ExeFile[:]),
		})
		if err := windows.Process32Next(snap, &pe); err != nil {
			break
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].MemMB > out[j].MemMB })
	return out, nil
}

func FindPIDs(name string) ([]uint32, error) {
	list, err := List()
	if err != nil {
		return nil, err
	}
	q := strings.ToLower(strings.TrimSuffix(name, ".exe"))
	var pids []uint32
	for _, p := range list {
		n := strings.ToLower(strings.TrimSuffix(p.Name, ".exe"))
		if n == q || strings.Contains(n, q) {
			pids = append(pids, p.PID)
		}
	}
	return pids, nil
}

func Kill(target string) (string, error) {
	if pid, err := strconv.Atoi(target); err == nil {
		out, err := exec.Command("taskkill.exe", "/F", "/T", "/PID", strconv.Itoa(pid)).CombinedOutput()
		if err != nil {
			return "", fmt.Errorf("taskkill %d: %v (%s)", pid, err, strings.TrimSpace(string(out)))
		}
		return strings.TrimSpace(string(out)), nil
	}
	out, err := exec.Command("taskkill.exe", "/F", "/T", "/IM", target).CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("taskkill %s: %v (%s)", target, err, strings.TrimSpace(string(out)))
	}
	return strings.TrimSpace(string(out)), nil
}

func IsAdmin() bool {
	r, _, _ := procIsUserAnAdmin.Call()
	return r != 0
}

func Privileges() (string, error) {
	out, err := exec.Command("whoami.exe", "/all").CombinedOutput()
	if err != nil {
		return string(out), err
	}
	return string(out), nil
}
