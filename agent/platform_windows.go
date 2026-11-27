//go:build windows

package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
)

const winServiceName = "WinSysMonSvc"

func defaultLogPath() string {
	return `C:\ProgramData\WinSysMon\agent.log`
}

func cleanupOldBinary() {
	if exe, err := os.Executable(); err == nil {
		_ = os.Remove(exe + ".old")
	}
}

func isNativeCommand(cmd string) bool {
	return isWinkitCommand(cmd)
}

func executeNativeCommand(cmd string) (string, int) {
	return executeWinkitCommand(cmd)
}

func releaseAssetForPlatform(rel *releaseInfo) (url, expectedSHA, binaryName string) {
	if runtime.GOARCH == "arm64" {
		return rel.WinArm64URL, rel.WinArm64Sha256, "agent-windows-arm64.exe"
	}
	return rel.WinAmd64URL, rel.WinAmd64Sha256, "agent-windows-amd64.exe"
}

// platformApplyUpdate renames the running .exe to .exe.old (allowed on Windows
// even while executing) and writes the new binary to the original path.
func platformApplyUpdate(newData []byte) error {
	exe, err := os.Executable()
	if err != nil {
		return fmt.Errorf("resolve executable: %w", err)
	}
	exe, err = filepath.EvalSymlinks(exe)
	if err != nil {
		return fmt.Errorf("resolve symlinks: %w", err)
	}
	oldPath := exe + ".old"
	_ = os.Remove(oldPath)

	if err := os.Rename(exe, oldPath); err != nil {
		return fmt.Errorf("rename running binary: %w", err)
	}
	if err := os.WriteFile(exe, newData, 0755); err != nil {
		_ = os.Rename(oldPath, exe) // rollback
		return fmt.Errorf("write new binary: %w", err)
	}
	return nil
}

// restartAfterUpdate spawns a detached restart helper when running as a Windows
// Service (or launches the updated binary directly) and exits.
func restartAfterUpdate() {
	if isSvc, err := svc.IsWindowsService(); err == nil && isSvc {
		cmd := exec.Command("cmd.exe", "/C", fmt.Sprintf("ping -n 3 127.0.0.1 >nul & net stop %s & net start %s", winServiceName, winServiceName))
		cmd.SysProcAttr = &syscall.SysProcAttr{
			HideWindow:    true,
			CreationFlags: windows.CREATE_NO_WINDOW | windows.DETACHED_PROCESS,
		}
		_ = cmd.Start()
		os.Exit(0)
	}
	if exe, err := os.Executable(); err == nil {
		c := exec.Command(exe)
		c.SysProcAttr = &syscall.SysProcAttr{
			HideWindow:    true,
			CreationFlags: windows.CREATE_NO_WINDOW | windows.DETACHED_PROCESS,
		}
		_ = c.Start()
	}
	os.Exit(0)
}

// jobObjectKiller runs PowerShell inside a Win32 Job Object with
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE so child processes never orphan on timeout.
func executeCommand(cmd string) (string, int) {
	ctx, cancel := context.WithTimeout(context.Background(), cmdTimeout)
	defer cancel()

	// Wrap command to force UTF-8 console & pipeline output
	psScript := "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8;\n" + cmd
	c := exec.CommandContext(ctx, "powershell.exe",
		"-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psScript)
	c.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: windows.CREATE_NO_WINDOW,
	}

	var out bytes.Buffer
	c.Stdout = &out
	c.Stderr = &out

	job, jobErr := windows.CreateJobObject(nil, nil)
	if jobErr == nil {
		defer windows.CloseHandle(job)
		var info windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
		info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
		_, _ = windows.SetInformationJobObject(
			job,
			windows.JobObjectExtendedLimitInformation,
			uintptr(unsafe.Pointer(&info)),
			uint32(unsafe.Sizeof(info)),
		)
	}

	if err := c.Start(); err != nil {
		return "[agent] start error: " + err.Error(), -1
	}

	if jobErr == nil && c.Process != nil {
		if ph, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(c.Process.Pid)); err == nil {
			_ = windows.AssignProcessToJobObject(job, ph)
			_ = windows.CloseHandle(ph)
		}
	}

	c.Cancel = func() error {
		if jobErr == nil {
			return windows.TerminateJobObject(job, 1)
		}
		if c.Process != nil {
			return c.Process.Kill()
		}
		return nil
	}
	c.WaitDelay = 3 * time.Second

	err := c.Wait()
	code := 0
	if err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok {
			code = exitErr.ExitCode()
		} else {
			code = -1
			out.WriteString("\n[agent] " + err.Error())
		}
	}

	output := out.String()
	if len(output) > 500_000 {
		output = output[:500_000] + "\n…(truncated by agent)"
	}
	return output, code
}

// ─── Windows Service Host ─────────────────────────────────────────────────────
type winService struct {
	startLoop func()
}

func (s *winService) Execute(_ []string, r <-chan svc.ChangeRequest, changes chan<- svc.Status) (bool, uint32) {
	const cmdsAccepted = svc.AcceptStop | svc.AcceptShutdown
	changes <- svc.Status{State: svc.StartPending}
	go s.startLoop()
	changes <- svc.Status{State: svc.Running, Accepts: cmdsAccepted}

	for c := range r {
		switch c.Cmd {
		case svc.Interrogate:
			changes <- c.CurrentStatus
		case svc.Stop, svc.Shutdown:
			changes <- svc.Status{State: svc.StopPending}
			return false, 0
		}
	}
	return false, 0
}

func runAgent(startLoop func()) {
	// Support desktop-session helper mode (spawned from Session 0 via WTSQueryUserToken)
	if len(os.Args) >= 3 && os.Args[1] == "--winkit-helper" {
		raw, err := base64.StdEncoding.DecodeString(os.Args[2])
		cmd := strings.Join(os.Args[2:], " ")
		if err == nil {
			cmd = string(raw)
		}
		out, code := executeWinkitDirect(cmd)
		fmt.Print(out)
		os.Exit(code)
	}

	if isSvc, err := svc.IsWindowsService(); err == nil && isSvc {
		log.Printf("Running as Windows Service (%s)", winServiceName)
		if err := svc.Run(winServiceName, &winService{startLoop: startLoop}); err != nil {
			log.Fatalf("Windows Service failed: %v", err)
		}
		return
	}

	startLoop()
}
