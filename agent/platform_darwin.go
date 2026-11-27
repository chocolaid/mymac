//go:build darwin

package main

import (
	"bytes"
	"context"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"syscall"
	"time"
)

func defaultLogPath() string {
	return "/var/log/com.apple.sysmon.agent.log"
}

func cleanupOldBinary() {}

func isNativeCommand(cmd string) bool {
	return isMackitCommand(cmd)
}

func executeNativeCommand(cmd string) (string, int) {
	return executeMackitCommand(cmd)
}

func releaseAssetForPlatform(rel *releaseInfo) (url, expectedSHA, binaryName string) {
	if runtime.GOARCH == "arm64" {
		return rel.Arm64URL, rel.Arm64Sha256, "agent-darwin-arm64"
	}
	return rel.Amd64URL, rel.Amd64Sha256, "agent-darwin-amd64"
}

func platformApplyUpdate(newData []byte) error {
	exe, err := os.Executable()
	if err != nil {
		return fmt.Errorf("resolve executable: %w", err)
	}
	exe, err = filepath.EvalSymlinks(exe)
	if err != nil {
		return fmt.Errorf("resolve symlinks: %w", err)
	}
	tmp, err := os.CreateTemp(filepath.Dir(exe), ".mymac-update-*")
	if err != nil {
		return fmt.Errorf("create temp file: %w", err)
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)
	if _, err := tmp.Write(newData); err != nil {
		tmp.Close()
		return fmt.Errorf("write temp file: %w", err)
	}
	if err := tmp.Chmod(executableFileMode); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, exe); err != nil {
		return fmt.Errorf("replace binary: %w", err)
	}
	return nil
}

func restartAfterUpdate() {
	os.Exit(0)
}

func executeCommand(cmd string) (string, int) {
	ctx, cancel := context.WithTimeout(context.Background(), cmdTimeout)
	defer cancel()

	c := exec.CommandContext(ctx, "/bin/bash", "-c", cmd)
	var out bytes.Buffer
	c.Stdout = &out
	c.Stderr = &out
	c.Env = []string{
		"HOME=/var/root",
		"USER=root",
		"LOGNAME=root",
		"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/opt/homebrew/bin",
		"SHELL=/bin/bash",
		"TERM=xterm-256color",
	}
	c.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	c.Cancel = func() error {
		if c.Process == nil {
			return nil
		}
		err := syscall.Kill(-c.Process.Pid, syscall.SIGKILL)
		if err != nil && err != syscall.ESRCH {
			log.Printf("kill process group -%d: %v", c.Process.Pid, err)
		}
		return err
	}
	c.WaitDelay = 3 * time.Second

	err := c.Run()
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

func runAgent(startLoop func()) {
	startLoop()
}
