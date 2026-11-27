//go:build windows

package session

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	modWtsapi32 = windows.NewLazySystemDLL("wtsapi32.dll")
	modUserenv  = windows.NewLazySystemDLL("userenv.dll")
	modKernel32 = windows.NewLazySystemDLL("kernel32.dll")

	procWTSEnumerateSessionsW      = modWtsapi32.NewProc("WTSEnumerateSessionsW")
	procWTSFreeMemory              = modWtsapi32.NewProc("WTSFreeMemory")
	procWTSQueryUserToken          = modWtsapi32.NewProc("WTSQueryUserToken")
	procWTSQuerySessionInfoW       = modWtsapi32.NewProc("WTSQuerySessionInformationW")
	procWTSSendMessageW            = modWtsapi32.NewProc("WTSSendMessageW")
	procCreateEnvironmentBlock     = modUserenv.NewProc("CreateEnvironmentBlock")
	procDestroyEnvironmentBlock    = modUserenv.NewProc("DestroyEnvironmentBlock")
	procWTSGetActiveConsoleSession = modKernel32.NewProc("WTSGetActiveConsoleSessionId")
	procProcessIdToSessionId       = modKernel32.NewProc("ProcessIdToSessionId")
)

const (
	wtsCurrentServerHandle = 0
	wtsActive              = 0
	wtsUserName            = 5
	wtsDomainName          = 7
	wtsClientName          = 10
)

// wtsSessionInfo matches WTS_SESSION_INFOW on 64-bit Windows.
type wtsSessionInfo struct {
	SessionID      uint32
	_              uint32
	WinStationName uintptr
	State          uint32
	_              uint32
}

type Info struct {
	SessionID uint32
	Station   string
	User      string
	Domain    string
	Client    string
	State     string
}

func CurrentSessionID() uint32 {
	var sid uint32
	pid := uint32(os.Getpid())
	procProcessIdToSessionId.Call(uintptr(pid), uintptr(unsafe.Pointer(&sid)))
	return sid
}

func wtsQueryString(sid uint32, infoClass uint32) string {
	var buf uintptr
	var bytesRet uint32
	r, _, _ := procWTSQuerySessionInfoW.Call(
		wtsCurrentServerHandle,
		uintptr(sid),
		uintptr(infoClass),
		uintptr(unsafe.Pointer(&buf)),
		uintptr(unsafe.Pointer(&bytesRet)),
	)
	if r == 0 || buf == 0 {
		return ""
	}
	defer procWTSFreeMemory.Call(buf)
	return windows.UTF16PtrToString((*uint16)(unsafe.Pointer(buf)))
}

func sessionStateName(state uint32) string {
	switch state {
	case 0:
		return "Active"
	case 1:
		return "Connected"
	case 2:
		return "ConnectQuery"
	case 3:
		return "Shadow"
	case 4:
		return "Disconnected"
	case 5:
		return "Idle"
	case 6:
		return "Listen"
	case 7:
		return "Reset"
	case 8:
		return "Down"
	case 9:
		return "Init"
	default:
		return fmt.Sprintf("State(%d)", state)
	}
}

// ListSessions enumerates all WTS sessions (Console, RDP, Services).
func ListSessions() ([]Info, error) {
	var pInfo uintptr
	var count uint32
	r, _, err := procWTSEnumerateSessionsW.Call(
		wtsCurrentServerHandle,
		0,
		1,
		uintptr(unsafe.Pointer(&pInfo)),
		uintptr(unsafe.Pointer(&count)),
	)
	if r == 0 {
		return nil, fmt.Errorf("WTSEnumerateSessionsW: %w", err)
	}
	defer procWTSFreeMemory.Call(pInfo)

	size := unsafe.Sizeof(wtsSessionInfo{})
	out := make([]Info, 0, count)
	for i := uint32(0); i < count; i++ {
		entry := (*wtsSessionInfo)(unsafe.Pointer(pInfo + uintptr(i)*size))
		station := ""
		if entry.WinStationName != 0 {
			station = windows.UTF16PtrToString((*uint16)(unsafe.Pointer(entry.WinStationName)))
		}
		out = append(out, Info{
			SessionID: entry.SessionID,
			Station:   station,
			User:      wtsQueryString(entry.SessionID, wtsUserName),
			Domain:    wtsQueryString(entry.SessionID, wtsDomainName),
			Client:    wtsQueryString(entry.SessionID, wtsClientName),
			State:     sessionStateName(entry.State),
		})
	}
	return out, nil
}

// ActiveUserSessionID finds the active interactive user session (console or RDP).
func ActiveUserSessionID() (uint32, bool) {
	sessions, err := ListSessions()
	if err == nil {
		for _, s := range sessions {
			if s.State == "Active" && s.SessionID != 0 && s.User != "" {
				return s.SessionID, true
			}
		}
	}
	r, _, _ := procWTSGetActiveConsoleSession.Call()
	sid := uint32(r)
	if sid == 0xFFFFFFFF || sid == 0 {
		return 0, false
	}
	return sid, true
}

// ActiveUserHome returns the profile directory of the active interactive user.
func ActiveUserHome() string {
	sid, ok := ActiveUserSessionID()
	if ok {
		user := wtsQueryString(sid, wtsUserName)
		if user != "" {
			candidate := `C:\Users\` + user
			if _, err := os.Stat(candidate); err == nil {
				return candidate
			}
		}
	}
	home, _ := os.UserHomeDir()
	return home
}

// ShowUserMessageBox pops a non-blocking or timed dialog in the active user session
// directly from Session 0 using WTSSendMessageW.
func ShowUserMessageBox(title, message string) error {
	sid, ok := ActiveUserSessionID()
	if !ok {
		sid = CurrentSessionID()
	}
	t16, _ := windows.UTF16FromString(title)
	m16, _ := windows.UTF16FromString(message)
	tBytes := uint32((len(t16) - 1) * 2)
	mBytes := uint32((len(m16) - 1) * 2)
	var resp uint32
	const mbOKInfo = 0x00000040 | 0x00040000 // MB_ICONINFORMATION | MB_TOPMOST
	r, _, err := procWTSSendMessageW.Call(
		wtsCurrentServerHandle,
		uintptr(sid),
		uintptr(unsafe.Pointer(&t16[0])),
		uintptr(tBytes),
		uintptr(unsafe.Pointer(&m16[0])),
		uintptr(mBytes),
		mbOKInfo,
		0,
		uintptr(unsafe.Pointer(&resp)),
		0, // bWait = FALSE (non-blocking)
	)
	if r == 0 {
		return fmt.Errorf("WTSSendMessageW: %w", err)
	}
	return nil
}

// RunInActiveSession executes commandLine inside the active desktop user session
// when running as a Session 0 SYSTEM service, or falls back to running directly.
func RunInActiveSession(appPath string, cmdLine string, timeout time.Duration) (string, int, error) {
	sid, ok := ActiveUserSessionID()
	curSID := CurrentSessionID()

	// If we're already inside the interactive user session (or no active user session found),
	// run directly with standard exec.
	if !ok || curSID == sid {
		return runDirect(appPath, cmdLine, timeout)
	}

	var userToken windows.Token
	r, _, err := procWTSQueryUserToken.Call(uintptr(sid), uintptr(unsafe.Pointer(&userToken)))
	if r == 0 {
		// Likely not running as LocalSystem; fall back to direct execution.
		return runDirect(appPath, cmdLine, timeout)
	}
	defer userToken.Close()

	var primaryToken windows.Token
	if err := windows.DuplicateTokenEx(
		userToken,
		windows.MAXIMUM_ALLOWED,
		nil,
		windows.SecurityIdentification,
		windows.TokenPrimary,
		&primaryToken,
	); err != nil {
		return runDirect(appPath, cmdLine, timeout)
	}
	defer primaryToken.Close()

	var envBlock uintptr
	rEnv, _, _ := procCreateEnvironmentBlock.Call(uintptr(unsafe.Pointer(&envBlock)), uintptr(primaryToken), 0)
	if rEnv != 0 && envBlock != 0 {
		defer procDestroyEnvironmentBlock.Call(envBlock)
	}

	var readPipe, writePipe windows.Handle
	sa := windows.SecurityAttributes{
		Length:        uint32(unsafe.Sizeof(windows.SecurityAttributes{})),
		InheritHandle: 1,
	}
	if err := windows.CreatePipe(&readPipe, &writePipe, &sa, 0); err != nil {
		return "", -1, fmt.Errorf("CreatePipe: %w", err)
	}
	_ = windows.SetHandleInformation(readPipe, windows.HANDLE_FLAG_INHERIT, 0)

	desktopPtr, _ := windows.UTF16PtrFromString(`winsta0\default`)
	si := windows.StartupInfo{
		Cb:         uint32(unsafe.Sizeof(windows.StartupInfo{})),
		Desktop:    desktopPtr,
		Flags:      windows.STARTF_USESTDHANDLES | windows.STARTF_USESHOWWINDOW,
		ShowWindow: windows.SW_HIDE,
		StdOutput:  writePipe,
		StdError:   writePipe,
	}
	var pi windows.ProcessInformation

	var appPtr *uint16
	if appPath != "" {
		appPtr, _ = windows.UTF16PtrFromString(appPath)
	}
	cmdPtr, _ := windows.UTF16PtrFromString(cmdLine)
	flags := uint32(windows.CREATE_NO_WINDOW | windows.CREATE_UNICODE_ENVIRONMENT)

	err = windows.CreateProcessAsUser(
		primaryToken,
		appPtr,
		cmdPtr,
		nil,
		nil,
		true,
		flags,
		(*uint16)(unsafe.Pointer(envBlock)),
		nil,
		&si,
		&pi,
	)
	_ = windows.CloseHandle(writePipe)
	if err != nil {
		_ = windows.CloseHandle(readPipe)
		return "", -1, fmt.Errorf("CreateProcessAsUser: %w", err)
	}
	defer windows.CloseHandle(pi.Process)
	defer windows.CloseHandle(pi.Thread)

	pipeFile := os.NewFile(uintptr(readPipe), "session-pipe")
	defer pipeFile.Close()

	var buf bytes.Buffer
	readDone := make(chan struct{})
	go func() {
		_, _ = io.Copy(&buf, io.LimitReader(pipeFile, 16*1024*1024))
		close(readDone)
	}()

	waitRes, _ := windows.WaitForSingleObject(pi.Process, uint32(timeout.Milliseconds()))
	if waitRes == uint32(windows.WAIT_TIMEOUT) {
		_ = windows.TerminateProcess(pi.Process, 1)
		_ = pipeFile.Close()
		<-readDone
		return strings.TrimSpace(buf.String()) + "\n[session] timed out", -1, fmt.Errorf("timed out after %s", timeout)
	}

	<-readDone
	var exitCode uint32
	_ = windows.GetExitCodeProcess(pi.Process, &exitCode)
	return buf.String(), int(exitCode), nil
}

func runDirect(appPath string, cmdLine string, timeout time.Duration) (string, int, error) {
	var c *exec.Cmd
	if appPath != "" {
		c = exec.Command(appPath)
		c.SysProcAttr = &syscall.SysProcAttr{
			CmdLine:       cmdLine,
			HideWindow:    true,
			CreationFlags: windows.CREATE_NO_WINDOW,
		}
	} else {
		c = exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", cmdLine)
		c.SysProcAttr = &syscall.SysProcAttr{
			HideWindow:    true,
			CreationFlags: windows.CREATE_NO_WINDOW,
		}
	}
	var out bytes.Buffer
	c.Stdout = &out
	c.Stderr = &out

	done := make(chan error, 1)
	if err := c.Start(); err != nil {
		return "", -1, err
	}
	go func() { done <- c.Wait() }()

	select {
	case err := <-done:
		code := 0
		if err != nil {
			if ee, ok := err.(*exec.ExitError); ok {
				code = ee.ExitCode()
			} else {
				code = -1
			}
		}
		return out.String(), code, nil
	case <-time.After(timeout):
		if c.Process != nil {
			_ = c.Process.Kill()
		}
		return out.String() + "\n[direct] timed out", -1, fmt.Errorf("timed out")
	}
}
