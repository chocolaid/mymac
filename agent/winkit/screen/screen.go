//go:build windows

package screen

import (
	"bytes"
	"fmt"
	"image"
	"image/jpeg"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	modUser32 = windows.NewLazySystemDLL("user32.dll")
	modGdi32  = windows.NewLazySystemDLL("gdi32.dll")

	procSetProcessDPIAware      = modUser32.NewProc("SetProcessDPIAware")
	procGetSystemMetrics        = modUser32.NewProc("GetSystemMetrics")
	procGetDC                   = modUser32.NewProc("GetDC")
	procReleaseDC               = modUser32.NewProc("ReleaseDC")
	procGetForegroundWindow     = modUser32.NewProc("GetForegroundWindow")
	procEnumWindows             = modUser32.NewProc("EnumWindows")
	procIsWindowVisible         = modUser32.NewProc("IsWindowVisible")
	procGetWindowTextW          = modUser32.NewProc("GetWindowTextW")
	procGetWindowTextLengthW    = modUser32.NewProc("GetWindowTextLengthW")
	procGetWindowThreadProcId   = modUser32.NewProc("GetWindowThreadProcessId")
	procGetWindowRect           = modUser32.NewProc("GetWindowRect")
	procPrintWindow             = modUser32.NewProc("PrintWindow")
	procShowWindow              = modUser32.NewProc("ShowWindow")
	procSetForegroundWindow     = modUser32.NewProc("SetForegroundWindow")
	procPostMessageW            = modUser32.NewProc("PostMessageW")
	procEnumDisplayMonitors     = modUser32.NewProc("EnumDisplayMonitors")
	procGetMonitorInfoW         = modUser32.NewProc("GetMonitorInfoW")
	procCreateCompatibleDC      = modGdi32.NewProc("CreateCompatibleDC")
	procDeleteDC                = modGdi32.NewProc("DeleteDC")
	procCreateCompatibleBitmap  = modGdi32.NewProc("CreateCompatibleBitmap")
	procSelectObject            = modGdi32.NewProc("SelectObject")
	procDeleteObject            = modGdi32.NewProc("DeleteObject")
	procBitBlt                  = modGdi32.NewProc("BitBlt")
	procGetDIBits               = modGdi32.NewProc("GetDIBits")
)

const (
	smXVirtualScreen  = 76
	smYVirtualScreen  = 77
	smCXVirtualScreen = 78
	smCYVirtualScreen = 79
	srccopy           = 0x00CC0020
	captureblt        = 0x40000000
	biRGB             = 0
	dibRGBColors      = 0
	pwRenderFull      = 0x00000002
	swRestore         = 9
	swMinimize        = 6
	swMaximize        = 3
	wmClose           = 0x0010
)

type rect struct {
	Left, Top, Right, Bottom int32
}

type bitmapInfoHeader struct {
	BiSize          uint32
	BiWidth         int32
	BiHeight        int32
	BiPlanes        uint16
	BiBitCount      uint16
	BiCompression   uint32
	BiSizeImage     uint32
	BiXPelsPerMeter int32
	BiYPelsPerMeter int32
	BiClrUsed       uint32
	BiClrImportant  uint32
}

type WindowInfo struct {
	HWND    uintptr
	PID     uint32
	Process string
	Title   string
	Rect    [4]int32 // left, top, right, bottom
}

func init() {
	procSetProcessDPIAware.Call()
}

func captureRectJPEG(x, y, w, h, quality int) ([]byte, error) {
	if w <= 0 || h <= 0 {
		return nil, fmt.Errorf("invalid capture dimensions %dx%d", w, h)
	}
	hdcScreen, _, err := procGetDC.Call(0)
	if hdcScreen == 0 {
		return nil, fmt.Errorf("GetDC failed: %w", err)
	}
	defer procReleaseDC.Call(0, hdcScreen)

	hdcMem, _, err := procCreateCompatibleDC.Call(hdcScreen)
	if hdcMem == 0 {
		return nil, fmt.Errorf("CreateCompatibleDC failed: %w", err)
	}
	defer procDeleteDC.Call(hdcMem)

	hBmp, _, err := procCreateCompatibleBitmap.Call(hdcScreen, uintptr(w), uintptr(h))
	if hBmp == 0 {
		return nil, fmt.Errorf("CreateCompatibleBitmap failed: %w", err)
	}
	defer procDeleteObject.Call(hBmp)

	oldObj, _, _ := procSelectObject.Call(hdcMem, hBmp)
	defer procSelectObject.Call(hdcMem, oldObj)

	ok, _, err := procBitBlt.Call(
		hdcMem, 0, 0, uintptr(w), uintptr(h),
		hdcScreen, uintptr(x), uintptr(y),
		srccopy|captureblt,
	)
	if ok == 0 {
		return nil, fmt.Errorf("BitBlt failed: %w", err)
	}

	return bitmapToJPEG(hdcMem, hBmp, w, h, quality)
}

func bitmapToJPEG(hdc, hBmp uintptr, w, h, quality int) ([]byte, error) {
	bi := bitmapInfoHeader{
		BiSize:        uint32(unsafe.Sizeof(bitmapInfoHeader{})),
		BiWidth:       int32(w),
		BiHeight:      -int32(h), // top-down DIB
		BiPlanes:      1,
		BiBitCount:    32,
		BiCompression: biRGB,
	}

	pix := make([]byte, w*h*4)
	lines, _, err := procGetDIBits.Call(
		hdc, hBmp, 0, uintptr(h),
		uintptr(unsafe.Pointer(&pix[0])),
		uintptr(unsafe.Pointer(&bi)),
		dibRGBColors,
	)
	if lines == 0 {
		return nil, fmt.Errorf("GetDIBits failed: %w", err)
	}

	img := image.NewRGBA(image.Rect(0, 0, w, h))
	// Convert BGRA (Windows DIB) to RGBA (image.RGBA)
	for i := 0; i < len(pix); i += 4 {
		img.Pix[i+0] = pix[i+2] // R
		img.Pix[i+1] = pix[i+1] // G
		img.Pix[i+2] = pix[i+0] // B
		img.Pix[i+3] = 255      // A
	}

	if quality <= 0 || quality > 100 {
		quality = 80
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: quality}); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// CaptureFullScreenJPEG captures the entire virtual multi-monitor desktop as JPEG.
func CaptureFullScreenJPEG(quality int) ([]byte, error) {
	procSetProcessDPIAware.Call()
	x, _, _ := procGetSystemMetrics.Call(smXVirtualScreen)
	y, _, _ := procGetSystemMetrics.Call(smYVirtualScreen)
	w, _, _ := procGetSystemMetrics.Call(smCXVirtualScreen)
	h, _, _ := procGetSystemMetrics.Call(smCYVirtualScreen)
	return captureRectJPEG(int(int32(x)), int(int32(y)), int(w), int(h), quality)
}

// CaptureWindowJPEG captures the first visible window whose title or process matches query.
func CaptureWindowJPEG(query string, quality int) ([]byte, error) {
	procSetProcessDPIAware.Call()
	wins, err := WindowList()
	if err != nil {
		return nil, err
	}
	q := strings.ToLower(query)
	var target *WindowInfo
	for i := range wins {
		if strings.Contains(strings.ToLower(wins[i].Title), q) ||
			strings.Contains(strings.ToLower(wins[i].Process), q) {
			target = &wins[i]
			break
		}
	}
	if target == nil {
		return nil, fmt.Errorf("no visible window matching %q", query)
	}

	w := int(target.Rect[2] - target.Rect[0])
	h := int(target.Rect[3] - target.Rect[1])
	if w <= 0 || h <= 0 {
		return nil, fmt.Errorf("window %q has zero bounds", target.Title)
	}

	hdcScreen, _, _ := procGetDC.Call(0)
	if hdcScreen == 0 {
		return nil, fmt.Errorf("GetDC failed")
	}
	defer procReleaseDC.Call(0, hdcScreen)

	hdcMem, _, _ := procCreateCompatibleDC.Call(hdcScreen)
	if hdcMem == 0 {
		return nil, fmt.Errorf("CreateCompatibleDC failed")
	}
	defer procDeleteDC.Call(hdcMem)

	hBmp, _, _ := procCreateCompatibleBitmap.Call(hdcScreen, uintptr(w), uintptr(h))
	if hBmp == 0 {
		return nil, fmt.Errorf("CreateCompatibleBitmap failed")
	}
	defer procDeleteObject.Call(hBmp)

	oldObj, _, _ := procSelectObject.Call(hdcMem, hBmp)
	defer procSelectObject.Call(hdcMem, oldObj)

	ok, _, _ := procPrintWindow.Call(target.HWND, hdcMem, pwRenderFull)
	if ok == 0 {
		return captureRectJPEG(int(target.Rect[0]), int(target.Rect[1]), w, h, quality)
	}
	return bitmapToJPEG(hdcMem, hBmp, w, h, quality)
}

func processNameByPID(pid uint32) string {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return "?"
	}
	defer windows.CloseHandle(h)
	var buf [windows.MAX_PATH]uint16
	sz := uint32(len(buf))
	if err := windows.QueryFullProcessImageName(h, 0, &buf[0], &sz); err != nil {
		return "?"
	}
	full := windows.UTF16ToString(buf[:sz])
	if idx := strings.LastIndexAny(full, `\/`); idx >= 0 {
		return full[idx+1:]
	}
	return full
}

func readWindowInfo(hwnd uintptr) (WindowInfo, bool) {
	length, _, _ := procGetWindowTextLengthW.Call(hwnd)
	if length == 0 {
		return WindowInfo{}, false
	}
	buf := make([]uint16, length+1)
	procGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), length+1)
	title := windows.UTF16ToString(buf)
	if strings.TrimSpace(title) == "" {
		return WindowInfo{}, false
	}
	var pid uint32
	procGetWindowThreadProcId.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	var r rect
	procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&r)))
	return WindowInfo{
		HWND:    hwnd,
		PID:     pid,
		Process: processNameByPID(pid),
		Title:   title,
		Rect:    [4]int32{r.Left, r.Top, r.Right, r.Bottom},
	}, true
}

// ActiveWindow returns the current foreground window.
func ActiveWindow() (WindowInfo, error) {
	hwnd, _, _ := procGetForegroundWindow.Call()
	if hwnd == 0 {
		return WindowInfo{}, fmt.Errorf("no foreground window")
	}
	info, ok := readWindowInfo(hwnd)
	if !ok {
		return WindowInfo{HWND: hwnd, Title: "(untitled)"}, nil
	}
	return info, nil
}

// WindowList lists all visible top-level windows.
func WindowList() ([]WindowInfo, error) {
	var list []WindowInfo
	cb := syscall.NewCallback(func(hwnd uintptr, lparam uintptr) uintptr {
		vis, _, _ := procIsWindowVisible.Call(hwnd)
		if vis == 0 {
			return 1
		}
		if info, ok := readWindowInfo(hwnd); ok {
			list = append(list, info)
		}
		return 1
	})
	procEnumWindows.Call(cb, 0)
	return list, nil
}

// ControlWindow performs focus, minimize, maximize, or close on the first matching window.
func ControlWindow(query, action string) (string, error) {
	wins, err := WindowList()
	if err != nil {
		return "", err
	}
	q := strings.ToLower(query)
	for _, w := range wins {
		if strings.Contains(strings.ToLower(w.Title), q) ||
			strings.Contains(strings.ToLower(w.Process), q) {
			switch action {
			case "focus":
				procShowWindow.Call(w.HWND, swRestore)
				procSetForegroundWindow.Call(w.HWND)
			case "minimize":
				procShowWindow.Call(w.HWND, swMinimize)
			case "maximize":
				procShowWindow.Call(w.HWND, swMaximize)
			case "close":
				procPostMessageW.Call(w.HWND, wmClose, 0, 0)
			default:
				return "", fmt.Errorf("unknown window action %q", action)
			}
			return fmt.Sprintf("%s → %s (%s)", action, w.Title, w.Process), nil
		}
	}
	return "", fmt.Errorf("no visible window matching %q", query)
}

type monitorInfoEx struct {
	CbSize    uint32
	RcMonitor rect
	RcWork    rect
	DwFlags   uint32
	SzDevice  [32]uint16
}

// Monitors lists all attached displays and their coordinates/resolutions.
func Monitors() (string, error) {
	procSetProcessDPIAware.Call()
	var lines []string
	idx := 0
	cb := syscall.NewCallback(func(hMon, hdcMon, lprc, dwData uintptr) uintptr {
		idx++
		var mi monitorInfoEx
		mi.CbSize = uint32(unsafe.Sizeof(mi))
		r, _, _ := procGetMonitorInfoW.Call(hMon, uintptr(unsafe.Pointer(&mi)))
		if r != 0 {
			name := windows.UTF16ToString(mi.SzDevice[:])
			w := mi.RcMonitor.Right - mi.RcMonitor.Left
			h := mi.RcMonitor.Bottom - mi.RcMonitor.Top
			primary := ""
			if mi.DwFlags&1 != 0 {
				primary = " [PRIMARY]"
			}
			lines = append(lines, fmt.Sprintf("#%d %-16s %dx%d at (%d,%d)%s",
				idx, name, w, h, mi.RcMonitor.Left, mi.RcMonitor.Top, primary))
		}
		return 1
	})
	procEnumDisplayMonitors.Call(0, 0, cb, 0)
	if len(lines) == 0 {
		return "No monitors detected.", nil
	}
	return strings.Join(lines, "\n"), nil
}
