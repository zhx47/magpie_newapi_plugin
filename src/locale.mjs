import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
let cached;
let expires = 0;

/** 系统显示语言短暂缓存；使用异步查询，避免阻塞其他账号的请求。 */
export function systemLanguage() {
  if (!cached || Date.now() >= expires) {
    expires = Date.now() + 60_000;
    cached = detectLanguage().catch(() => Intl.DateTimeFormat().resolvedOptions().locale);
  }
  return cached;
}

async function detectLanguage() {
  const options = { timeout: 3000, windowsHide: true, maxBuffer: 16 * 1024 };
  if (process.platform === "win32") {
    const { stdout } = await run("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-Command", "[System.Globalization.CultureInfo]::CurrentUICulture.Name",
    ], options);
    if (stdout.trim()) return stdout.trim();
  } else if (process.platform === "darwin") {
    const { stdout } = await run("/usr/bin/defaults", ["read", "-g", "AppleLanguages"], options);
    const first = stdout.match(/[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]+)*/)?.[0];
    if (first) return first;
  }
  for (const key of ["LC_ALL", "LC_MESSAGES", "LANG", "LANGUAGE"]) {
    if (process.env[key]) return process.env[key];
  }
  return Intl.DateTimeFormat().resolvedOptions().locale;
}
