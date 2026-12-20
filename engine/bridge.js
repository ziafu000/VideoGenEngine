const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('./config');
const lifecycle = require('./lifecycle');
const { sleep, listPages, resolveCdpUrl, verifyCdpIsolation } = require('./cdp');

function resolveRenderLaunchPort(options = {}) {
  const renderCfg = config.getCdpRenderConfig(options);
  const publishCfg = config.getCdpPublishConfig(options);
  if (renderCfg.portSource === 'default' && publishCfg.port !== 9222) {
    return 9222;
  }
  return Number.isInteger(renderCfg.port) ? renderCfg.port : config.DEFAULT_CDP_RENDER_PORT;
}

async function isBridgeRunning(options = {}) {
  const context = (options && options.context) ? String(options.context).trim().toLowerCase() : 'render';
  const fetchFn = typeof options.fetchFn === 'function' ? options.fetchFn : fetch;
  if (context === 'publish') {
    const publishUrl = resolveCdpUrl({ context: 'publish', ...options });
    try {
      const res = await fetchFn(`${publishUrl}/json/version`, { signal: AbortSignal.timeout(2000) });
      return Boolean(res.ok);
    } catch {
      return false;
    }
  }

  const renderCfg = config.getCdpRenderConfig(options);
  const renderUrl = resolveCdpUrl({ context: 'render', ...options });
  const publishCfg = config.getCdpPublishConfig(options);
  const candidateUrls = [renderUrl];
  const hasExplicitPort = renderCfg.portSource !== 'default';
  const hostLower = String(renderCfg.host || '').trim().toLowerCase();
  const isLocalHost = hostLower === '127.0.0.1' || hostLower === 'localhost' || hostLower === '::1' || hostLower === '[::1]';
  if (!hasExplicitPort && (process.platform === 'win32' || process.platform === 'darwin' || isLocalHost)) {
    for (const port of [9222, 9223]) {
      if (port === publishCfg.port) continue;
      const localUrl = `http://127.0.0.1:${port}`;
      if (!candidateUrls.includes(localUrl)) {
        candidateUrls.push(localUrl);
      }
    }
  }

  for (const url of candidateUrls) {
    try {
      const res = await fetchFn(`${url}/json/version`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) {
        if (!options.env && config.CDP_URL !== url) {
          config.CDP_URL = url;
          config.CDP_RENDER_URL = url;
          try {
            const parsed = new URL(url);
            if (parsed.port) {
              const p = parseInt(parsed.port, 10);
              config.CDP_PORT = p;
              config.CDP_RENDER_PORT = p;
            }
          } catch {}
        }
        return true;
      }
    } catch {}
  }
  return false;
}

function syncHardenedProxyScript() {
  const winUser = String(config.WIN_USER || '').replace(/[^a-zA-Z0-9._ -]/g, '');
  if (process.platform === 'darwin') {
    return { winUser, winProxyPath: null };
  }
  const proxyScriptSrc = path.join(__dirname, 'cdp_proxy.js');
  const winProxyPath = process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Google', 'Chrome', 'cdp_proxy.js')
    : `/mnt/c/Users/${winUser}/AppData/Local/Google/Chrome/cdp_proxy.js`;
  if (winUser && fs.existsSync(proxyScriptSrc)) {
    try {
      const destDir = path.dirname(winProxyPath);
      if (process.platform === 'win32' || fs.existsSync('/mnt/c/Users')) {
        if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
        fs.copyFileSync(proxyScriptSrc, winProxyPath);
      }
    } catch (e) {
      console.warn('    [!] Không thể copy cdp_proxy.js sang Windows AppData:', e.message);
    }
  }
  return { winUser, winProxyPath };
}

const KNOWN_BRIDGE_TABS = {
  flow: {
    label: 'Google Flow',
    match: (u) => u.includes('flow.google.com'),
    url: 'https://flow.google.com'
  },
  elevenlabs: {
    label: 'ElevenLabs',
    match: (u) => u.includes('elevenlabs.io'),
    url: 'https://elevenlabs.io/app/speech-synthesis/text-to-speech'
  }
};

async function ensureBridge(options = {}) {
  const requestedTabs = Array.isArray(options && options.tabs)
    ? Array.from(new Set(options.tabs.map(t => String(t || '').trim().toLowerCase()).filter(Boolean)))
    : ['flow', 'elevenlabs'];

  console.log(`[-] [1/3] Kiểm tra kết nối tới CDP bridge (${config.CDP_URL})...`);
  const running = await isBridgeRunning(options);
  if (running) {
    console.log(`    [✓] CDP bridge đã sẵn sàng tại ${config.CDP_URL}`);
  } else {
    const { winUser } = syncHardenedProxyScript();
    console.log('    [-] CDP bridge chưa chạy, đang tự động khởi động Chrome...');

    const renderCfg = config.getCdpRenderConfig(options);
    const launchPort = resolveRenderLaunchPort(options);
    const safeQuote = (val) => String(val || '').replace(/["'`$;|&<>]/g, '');
    const chromeUserData = safeQuote(renderCfg.userDataDir);
    const chromeProfile = safeQuote(renderCfg.profile);
    const chromeFlags = [`--remote-debugging-port=${launchPort}`, '--remote-debugging-address=127.0.0.1'];
    if (chromeUserData) chromeFlags.push(`--user-data-dir="${chromeUserData}"`);
    if (chromeProfile) chromeFlags.push(`--profile-directory="${chromeProfile}"`);

    if (process.platform === 'darwin') {
      const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
      const defaultMacDataDir = chromeUserData || path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome', 'AutomationProfile');
      const macFlags = [`--remote-debugging-port=${launchPort}`, '--remote-debugging-address=127.0.0.1', `--user-data-dir=${defaultMacDataDir}`];
      if (chromeProfile) macFlags.push(`--profile-directory=${chromeProfile}`);
      try {
        if (fs.existsSync(macChrome)) {
          const child = spawn(macChrome, macFlags, { detached: true, stdio: 'ignore' });
          child.unref();
        } else {
          lifecycle.runExecFileSync('open', ['-na', 'Google Chrome', '--args', ...macFlags], {
            stdio: 'ignore',
            timeout: lifecycle.getHttpTimeoutMs()
          });
        }
      } catch (err) {
        console.warn('    [!] Lỗi khi khởi động Google Chrome trên macOS:', err.message);
      }
    } else if (process.platform === 'linux' && !fs.existsSync('/mnt/c/Windows') && !process.env.WSL_DISTRO_NAME) {
      const defaultLinuxDataDir = chromeUserData || path.join(os.homedir(), '.config', 'google-chrome-automation');
      const linuxFlags = [`--remote-debugging-port=${launchPort}`, '--remote-debugging-address=127.0.0.1', `--user-data-dir=${defaultLinuxDataDir}`];
      if (chromeProfile) linuxFlags.push(`--profile-directory=${chromeProfile}`);
      for (const bin of ['google-chrome', 'google-chrome-stable', 'chromium-browser', 'chromium']) {
        try {
          lifecycle.runExecFileSync('which', [bin], { stdio: 'ignore', timeout: 500 });
          const child = spawn(bin, linuxFlags, { detached: true, stdio: 'ignore' });
          child.unref();
          break;
        } catch {}
      }
    } else {
      const psChromeArgList = chromeFlags.map(f => `'${f}'`).join(', ');
      const psCmd = `
      $listening = Get-NetTCPConnection -LocalPort ${launchPort} -State Listen -ErrorAction SilentlyContinue
      if (-not $listening) {
          $chromeLnk = if ($env:CHROME_SHORTCUT_PATH -and (Test-Path $env:CHROME_SHORTCUT_PATH)) { $env:CHROME_SHORTCUT_PATH } else { (Get-ChildItem -Path "C:\\Users\\${winUser}\\Desktop\\*Chrome*.lnk" -ErrorAction SilentlyContinue | Select-Object -First 1).FullName }
          if ($chromeLnk -and (Test-Path $chromeLnk)) {
              $sh = New-Object -ComObject WScript.Shell
              $target = $sh.CreateShortcut($chromeLnk)
              $lnkArgs = $target.Arguments
              if ($lnkArgs -notmatch '--remote-debugging-port=') { $lnkArgs += ' --remote-debugging-port=${launchPort}' }
              if ($lnkArgs -notmatch '--remote-debugging-address=') { $lnkArgs += ' --remote-debugging-address=127.0.0.1' }
              Start-Process $target.TargetPath -ArgumentList $lnkArgs.Trim()
          } else {
              Start-Process 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' -ArgumentList @(${psChromeArgList})
          }
          Start-Sleep -Seconds 3
      }
      # Find WSL guest IP to explicitly authorize in CDP_ALLOWED_CLIENTS
      $wslHostIp = ${JSON.stringify(String(config.WIN_HOST || ''))}
      $wslGuestIp = ${JSON.stringify(String(config.getWslGuestIp ? config.getWslGuestIp() : ''))}
      if ($wslHostIp) { $env:CDP_PROXY_BIND = $wslHostIp }
      if ($wslGuestIp -and $wslHostIp) {
          $env:CDP_ALLOWED_CLIENTS = "$wslHostIp,$wslGuestIp,127.0.0.1"
      } elseif ($wslHostIp) {
          $env:CDP_ALLOWED_CLIENTS = "$wslHostIp,127.0.0.1"
      }

      $proxyConns = Get-NetTCPConnection -LocalPort 9223 -ErrorAction SilentlyContinue
      $hasHostBind = $false
      foreach ($conn in $proxyConns) {
          if ($conn.LocalAddress -eq '0.0.0.0' -or $conn.LocalAddress -eq '::') {
              Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'cdp_proxy' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
          } elseif ($wslHostIp -and $conn.LocalAddress -eq $wslHostIp) {
              $hasHostBind = $true
          }
      }
      if ($wslHostIp -and -not $hasHostBind -and $proxyConns) {
          Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'cdp_proxy' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
          Start-Sleep -Milliseconds 300
      }
      $proxyListening = Get-NetTCPConnection -LocalPort 9223 -ErrorAction SilentlyContinue | Where-Object { -not $wslHostIp -or $_.LocalAddress -eq $wslHostIp }
      if (-not $proxyListening) {
          Start-Process node -ArgumentList "C:\\Users\\${winUser}\\AppData\\Local\\Google\\Chrome\\cdp_proxy.js" -WindowStyle Hidden
      }
    `;

      const psExec = config.getPowerShellCmd();
      try {
        lifecycle.runExecFileSync(psExec, ['-NoProfile', '-Command', psCmd], {
          stdio: 'inherit',
          timeout: Math.max(30000, lifecycle.getHttpTimeoutMs())
        });
      } catch (err) {
        console.warn('    [!] Error starting Chrome via PowerShell:', err.message);
      }
    }

    console.log('    [-] Đang chờ CDP bridge phản hồi...');
    let connected = false;
    for (let i = 0; i < 15; i++) {
      await sleep(1000);
      if (await isBridgeRunning(options)) {
        connected = true;
        break;
      }
    }

    if (!connected) {
      throw new Error(`Không thể kết nối tới CDP bridge tại ${config.CDP_URL} sau 15 giây!`);
    }
    console.log(`    [✓] Kết nối thành công tới CDP bridge!`);
  }

  // Check required tabs (selective when options.tabs is passed; defaults to ['flow', 'elevenlabs'])
  if (requestedTabs.length === 0) {
    console.log(`[-] [2/3] Không yêu cầu mở sẵn tab trình duyệt chuyên biệt (tabs=[]).`);
  } else {
    console.log(`[-] [2/3] Kiểm tra các tab cần thiết trong Chrome (${requestedTabs.join(', ')})...`);
    const pages = await listPages();
    const pageUrls = pages.filter(p => p.type === 'page').map(p => p.url || '');

    for (const tabKey of requestedTabs) {
      const tabSpec = KNOWN_BRIDGE_TABS[tabKey];
      if (!tabSpec) continue;
      if (!pageUrls.some(u => tabSpec.match(u))) {
        console.log(`    [-] Tự động mở tab ${tabSpec.label}...`);
        await fetch(`${config.CDP_URL}/json/new?${tabSpec.url}`, {
          method: 'PUT',
          signal: AbortSignal.timeout(lifecycle.getHttpTimeoutMs())
        });
        await sleep(2000);
      } else {
        console.log(`    [✓] Tab ${tabSpec.label} đã mở`);
      }
    }
  }

  console.log(`[-] [3/3] Danh sách các tab đang kết nối:`);
  const updatedPages = await listPages();
  for (const p of updatedPages.filter(p => p.type === 'page')) {
    console.log(`    - [${p.id}] ${p.title} (${p.url.slice(0, 70)}...)`);
  }
}

async function status() {
  const renderRunning = await isBridgeRunning({ context: 'render' });
  const publishRunning = await isBridgeRunning({ context: 'publish' });
  const renderCfg = config.getCdpRenderConfig();
  const publishCfg = config.getCdpPublishConfig();
  console.log(`=== CDP BRIDGE STATUS ===`);
  console.log(`Render URL:  ${resolveCdpUrl({ context: 'render' })}${renderCfg.profile ? ` (profile: ${renderCfg.profile})` : ''}`);
  console.log(`Render:      ${renderRunning ? 'ĐANG HOẠT ĐỘNG (READY)' : 'CHƯA KẾT NỐI (OFFLINE)'}`);
  console.log(`Publish URL: ${resolveCdpUrl({ context: 'publish' })}${publishCfg.profile ? ` (profile: ${publishCfg.profile})` : ''}`);
  console.log(`Publish:     ${publishRunning ? 'ĐANG HOẠT ĐỘNG (READY)' : 'CHƯA KẾT NỐI (OFFLINE)'}`);
  if (renderRunning) {
    const pages = await listPages({ context: 'render' });
    console.log(`Render tabs: ${pages.filter(p => p.type === 'page').length}`);
    for (const p of pages.filter(p => p.type === 'page')) {
      console.log(`  * ${p.title} -> ${p.url}`);
    }
  }
  if (publishRunning) {
    const pubPages = await listPages({ context: 'publish' });
    console.log(`Publish tabs: ${pubPages.filter(p => p.type === 'page').length}`);
    for (const p of pubPages.filter(p => p.type === 'page')) {
      console.log(`  * ${p.title} -> ${p.url}`);
    }
  }
  const iso = await verifyCdpIsolation({ checkRenderTargets: renderRunning });
  console.log(`Isolation:   ${iso.ok ? 'OK' : 'FAILED'}`);
  if (!iso.ok) {
    console.error(iso.message);
  }
}

module.exports = {
  resolveRenderLaunchPort,
  isBridgeRunning,
  ensureBridge,
  status
};
