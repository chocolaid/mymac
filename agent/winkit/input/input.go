//go:build windows

package input

import (
	"fmt"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

var (
	modUser32   = windows.NewLazySystemDLL("user32.dll")
	modPowrProf = windows.NewLazySystemDLL("powrprof.dll")
	modKernel32 = windows.NewLazySystemDLL("kernel32.dll")

	procLockWorkStation         = modUser32.NewProc("LockWorkStation")
	procSendMessageW            = modUser32.NewProc("SendMessageW")
	procSendMessageTimeoutW     = modUser32.NewProc("SendMessageTimeoutW")
	procSetCursorPos            = modUser32.NewProc("SetCursorPos")
	procMouseEvent              = modUser32.NewProc("mouse_event")
	procGetLastInputInfo        = modUser32.NewProc("GetLastInputInfo")
	procSetSuspendState         = modPowrProf.NewProc("SetSuspendState")
	procSetThreadExecutionState = modKernel32.NewProc("SetThreadExecutionState")
	procGetTickCount            = modKernel32.NewProc("GetTickCount")
)

const (
	hwndBroadcast  = 0xFFFF
	wmSysCommand   = 0x0112
	scMonitorPower = 0xF170
	wmSettingChg   = 0x001A
	smtoAbortIfHung = 0x0002

	mouseEventLeftDown   = 0x0002
	mouseEventLeftUp     = 0x0004
	mouseEventRightDown  = 0x0008
	mouseEventRightUp    = 0x0010

	esContinuous      = 0x80000000
	esSystemRequired  = 0x00000001
	esDisplayRequired = 0x00000002
)

func LockWorkStation() error {
	r, _, err := procLockWorkStation.Call()
	if r == 0 {
		return fmt.Errorf("LockWorkStation: %w", err)
	}
	return nil
}

func Sleep(hibernate bool) error {
	var hib uintptr
	if hibernate {
		hib = 1
	}
	r, _, err := procSetSuspendState.Call(hib, 0, 0)
	if r == 0 {
		return fmt.Errorf("SetSuspendState: %w", err)
	}
	return nil
}

func DisplayPower(on bool) error {
	var state int32 = 2 // monitor off
	if on {
		state = -1 // monitor on
	}
	procSendMessageW.Call(hwndBroadcast, wmSysCommand, scMonitorPower, uintptr(state))
	return nil
}

var (
	awakeMu    sync.Mutex
	awakeStop  chan struct{}
)

// StayAwake uses SetThreadExecutionState in a background goroutine for secs seconds.
func StayAwake(secs int) {
	awakeMu.Lock()
	if awakeStop != nil {
		close(awakeStop)
	}
	stop := make(chan struct{})
	awakeStop = stop
	awakeMu.Unlock()

	go func() {
		defer procSetThreadExecutionState.Call(esContinuous)
		deadline := time.Now().Add(time.Duration(secs) * time.Second)
		for time.Now().Before(deadline) {
			procSetThreadExecutionState.Call(esContinuous | esSystemRequired | esDisplayRequired)
			select {
			case <-stop:
				return
			case <-time.After(30 * time.Second):
			}
		}
	}()
}

// Mouse moves the cursor and optionally clicks (move|click|rightclick|doubleclick).
func Mouse(x, y int, action string) error {
	r, _, err := procSetCursorPos.Call(uintptr(x), uintptr(y))
	if r == 0 {
		return fmt.Errorf("SetCursorPos: %w", err)
	}
	switch action {
	case "", "move":
		return nil
	case "click", "left":
		procMouseEvent.Call(mouseEventLeftDown, 0, 0, 0, 0)
		procMouseEvent.Call(mouseEventLeftUp, 0, 0, 0, 0)
	case "doubleclick", "dblclick":
		procMouseEvent.Call(mouseEventLeftDown, 0, 0, 0, 0)
		procMouseEvent.Call(mouseEventLeftUp, 0, 0, 0, 0)
		time.Sleep(50 * time.Millisecond)
		procMouseEvent.Call(mouseEventLeftDown, 0, 0, 0, 0)
		procMouseEvent.Call(mouseEventLeftUp, 0, 0, 0, 0)
	case "rightclick", "right":
		procMouseEvent.Call(mouseEventRightDown, 0, 0, 0, 0)
		procMouseEvent.Call(mouseEventRightUp, 0, 0, 0, 0)
	default:
		return fmt.Errorf("unknown mouse action %q", action)
	}
	return nil
}

type lastInputInfo struct {
	CbSize uint32
	DwTime uint32
}

// IdleSeconds returns seconds since last user keyboard/mouse input in current session.
func IdleSeconds() (uint32, error) {
	var lii lastInputInfo
	lii.CbSize = uint32(unsafe.Sizeof(lii))
	r, _, err := procGetLastInputInfo.Call(uintptr(unsafe.Pointer(&lii)))
	if r == 0 {
		return 0, fmt.Errorf("GetLastInputInfo: %w", err)
	}
	tick, _, _ := procGetTickCount.Call()
	diffMs := uint32(tick) - lii.DwTime
	return diffMs / 1000, nil
}

// ToggleDarkMode flips Windows 10/11 AppsUseLightTheme & SystemUsesLightTheme in HKCU.
func ToggleDarkMode() (string, error) {
	const path = `Software\Microsoft\Windows\CurrentVersion\Themes\Personalize`
	k, _, err := registry.CreateKey(registry.CURRENT_USER, path, registry.QUERY_VALUE|registry.SET_VALUE)
	if err != nil {
		return "", err
	}
	defer k.Close()

	cur, _, err := k.GetIntegerValue("AppsUseLightTheme")
	if err != nil {
		cur = 1
	}
	next := uint32(0)
	mode := "dark"
	if cur == 0 {
		next = 1
		mode = "light"
	}
	if err := k.SetDWordValue("AppsUseLightTheme", next); err != nil {
		return "", err
	}
	_ = k.SetDWordValue("SystemUsesLightTheme", next)

	param, _ := windows.UTF16PtrFromString("ImmersiveColorSet")
	var res uintptr
	procSendMessageTimeoutW.Call(hwndBroadcast, wmSettingChg, 0, uintptr(unsafe.Pointer(param)), smtoAbortIfHung, 2000, uintptr(unsafe.Pointer(&res)))
	return fmt.Sprintf("Windows theme switched to %s mode", mode), nil
}
