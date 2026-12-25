import { clipboard, shell } from 'electron';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { WinHostClient } from '../main/os/win-host-client';
import { scrubEnv } from '../main/security/env-scrubber';

const run = promisify(execFile);

export interface WindowInfo {
  pid: number;
  process: string;
  title: string;
  active: boolean;
  hwnd?: string;
}

const SITE_SHORTCUTS: Readonly<Record<string, string>> = {
  whatsapp: 'https://web.whatsapp.com',
  'whatsapp web': 'https://web.whatsapp.com',
  gmail: 'https://mail.google.com',
  mail: 'https://mail.google.com',
  youtube: 'https://www.youtube.com',
  github: 'https://github.com',
  google: 'https://www.google.com',
  chatgpt: 'https://chatgpt.com',
  gemini: 'https://gemini.google.com',
  instagram: 'https://www.instagram.com',
  linkedin: 'https://www.linkedin.com',
  twitter: 'https://x.com',
  x: 'https://x.com',
  maps: 'https://maps.google.com',
  drive: 'https://drive.google.com',
  calendar: 'https://calendar.google.com',
  notion: 'https://www.notion.so',
};

/** Validates and normalizes an http/https URL. Rejects javascript:, file:, data:, etc. */
export function validateWebUrl(raw: string): string {
  const input = raw.trim();
  if (!input) throw new Error('Empty website URL.');
  const shortcut = SITE_SHORTCUTS[input.toLowerCase()];
  if (shortcut) return shortcut;

  if (/^[a-z][a-z0-9+.-]*:/i.test(input) && !/^https?:\/\//i.test(input)) {
    throw new Error('Only http:// and https:// websites are allowed.');
  }

  let candidate = input;
  if (!/^https?:\/\//i.test(candidate)) {
    if (/\s/.test(candidate)) {
      return `https://www.google.com/search?q=${encodeURIComponent(candidate)}`;
    }
    if (/^[a-z0-9.-]+\.[a-z]{2,}(\/.*)?$/i.test(candidate)) {
      candidate = `https://${candidate}`;
    } else {
      return `https://www.google.com/search?q=${encodeURIComponent(candidate)}`;
    }
  }

  const parsed = new URL(candidate);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked URL scheme: ${parsed.protocol}`);
  }
  return parsed.toString();
}

/** Rejects loopback, private, and link-local hosts for automated server/page fetching. */
export function isBlockedInternalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h === '::1' || h === '0.0.0.0' || h.endsWith('.local')) return true;
  if (/^127\./.test(h)) return true;
  if (/^10\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(h)) return true;
  if (/^(fc|fd|fe80)/i.test(h)) return true;
  return false;
}

const PS_LIST_WINDOWS = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WinFg {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
"@
$fg = [WinFg]::GetForegroundWindow()
$wins = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -ne '' } | ForEach-Object {
  [PSCustomObject]@{
    pid = $_.Id
    process = $_.ProcessName
    title = $_.MainWindowTitle
    active = ($_.MainWindowHandle -eq $fg)
  }
}
@($wins) | ConvertTo-Json -Compress
`;

const PS_FOCUS_WINDOW = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$q = $env:AMMU_WIN_QUERY
if ([string]::IsNullOrWhiteSpace($q)) { throw "Empty window query" }
$ql = $q.ToLowerInvariant()
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WinAct {
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
}
"@
$match = Get-Process | Where-Object {
  $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -ne '' -and
  ($_.MainWindowTitle.ToLowerInvariant().Contains($ql) -or $_.ProcessName.ToLowerInvariant().Contains($ql))
} | Select-Object -First 1
if (-not $match) {
  Write-Output '{"found":false}'
  exit 0
}
[WinAct]::ShowWindowAsync($match.MainWindowHandle, 9) | Out-Null
[WinAct]::SetForegroundWindow($match.MainWindowHandle) | Out-Null
[PSCustomObject]@{ found = $true; process = $match.ProcessName; title = $match.MainWindowTitle } | ConvertTo-Json -Compress
`;

export class DesktopController {
  constructor(private readonly winHost?: WinHostClient) {}

  async openWebsite(rawUrlOrQuery: string): Promise<string> {
    const url = validateWebUrl(rawUrlOrQuery);
    await shell.openExternal(url);
    return url;
  }

  async listOpenWindows(): Promise<{ activeWindow: WindowInfo | null; windows: WindowInfo[]; note?: string }> {
    if (this.winHost?.isConnected) {
      try {
        const res = await this.winHost.call('window.list', {}, 2500);
        const windows: WindowInfo[] = res.windows.map((w) => ({
          pid: w.pid,
          process: w.processName,
          title: w.title,
          active: w.active,
          hwnd: w.hwnd,
        }));
        return {
          activeWindow: windows.find((w) => w.active) ?? null,
          windows,
        };
      } catch {
        /* fall back below */
      }
    }

    if (process.platform !== 'win32') {
      return {
        activeWindow: null,
        windows: [],
        note: 'Open window inspection is available on Windows desktop.',
      };
    }
    const { stdout } = await run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', PS_LIST_WINDOWS],
      { timeout: 10_000, windowsHide: true, maxBuffer: 1 << 20, env: scrubEnv(process.env) },
    );
    const trimmed = stdout.trim();
    if (!trimmed) return { activeWindow: null, windows: [] };
    let parsed: WindowInfo | WindowInfo[];
    try {
      const jsonLine = trimmed.split(/\r?\n/).reverse().find((l) => l.startsWith('[') || l.startsWith('{')) ?? trimmed;
      parsed = JSON.parse(jsonLine) as WindowInfo | WindowInfo[];
    } catch {
      return { activeWindow: null, windows: [], note: 'Could not parse open windows list.' };
    }
    const list = (Array.isArray(parsed) ? parsed : [parsed]).slice(0, 40).map((w) => ({
      pid: Number(w.pid) || 0,
      process: String(w.process ?? '').slice(0, 80),
      title: String(w.title ?? '').slice(0, 160),
      active: Boolean(w.active),
    }));
    return {
      activeWindow: list.find((w) => w.active) ?? null,
      windows: list,
    };
  }

  async focusWindow(query: string): Promise<{ found: boolean; process?: string; title?: string }> {
    const q = query.trim().slice(0, 100);
    if (!q) throw new Error('Empty window query.');

    if (this.winHost?.isConnected) {
      try {
        const res = await this.winHost.call('window.focus', { query: q }, 2500);
        if (res.ok) {
          return {
            found: true,
            process: res.window?.processName,
            title: res.window?.title,
          };
        }
        return { found: false };
      } catch {
        /* fall back below */
      }
    }

    if (process.platform !== 'win32') {
      throw new Error('Window focusing is available on Windows desktop.');
    }
    const { stdout } = await run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', PS_FOCUS_WINDOW],
      {
        timeout: 10_000,
        windowsHide: true,
        maxBuffer: 1 << 20,
        env: scrubEnv({ ...process.env, AMMU_WIN_QUERY: q }),
      },
    );
    const trimmed = stdout.trim();
    try {
      const jsonLine = trimmed.split(/\r?\n/).reverse().find((l) => l.startsWith('{')) ?? '{"found":false}';
      return JSON.parse(jsonLine) as { found: boolean; process?: string; title?: string };
    } catch {
      return { found: false };
    }
  }

  readClipboard(): string {
    return clipboard.readText().slice(0, 3000);
  }

  writeClipboard(text: string): void {
    clipboard.writeText(text.slice(0, 10_000));
  }
}
