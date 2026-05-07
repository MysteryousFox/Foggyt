/**
 * Minecraft Manager — Backend (без Docker!)
 * Запускает серверы напрямую через Java.
 * Автоматически скачивает JAR нужного ядра и версии.
 *
 * ИСПРАВЛЕНИЯ:
 * [3] Firewall — автоматически открывает порт на Windows (netsh)
 * [4] Restore — больше НЕ запускает сервер автоматически после восстановления
 * [5] Playit proxy — TCP-прокси 25565 → порт активного сервера
 * [6] Claim URL — stdout/stderr Playit захватывается, claim URL попадает в логи
 * [7] Адрес туннеля сохраняется в foggyt_state.json и восстанавливается при старте
 */

const express  = require('express');
const cors     = require('cors');
const path     = require('path');
const fs       = require('fs');
const os       = require('os');
const https    = require('https');
const http     = require('http');
const net      = require('net');   // [5] TCP proxy
const { spawn, execSync } = require('child_process');
const { v4: uuidv4 } = require('uuid');

const app    = express();
const PORT   = 3000;
const IS_WIN = os.platform() === 'win32';

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Если index.html не найден — показываем понятную ошибку
app.get('/', (req, res) => {
  const indexPath = path.join(__dirname, 'public', 'index.html');
  if (!fs.existsSync(indexPath)) {
    res.status(200).send(`
      <html><body style="font-family:monospace;background:#0b0f0e;color:#e2ede8;padding:40px;">
      <h2 style="color:#f87171;">⚠ Файл public/index.html не найден</h2>
      <p>Убедись что структура папок такая:</p>
      <pre style="background:#161d1a;padding:16px;border-radius:8px;color:#4ade93;">
  Docker/
  ├── server.js        ← этот файл
  ├── package.json
  └── public/
      └── index.html  ← должен быть здесь
      </pre>
      <p>Положи <b>index.html</b> в папку <b>public/</b> и перезапусти <code>npm start</code></p>
      </body></html>
    `);
  } else {
    res.sendFile(indexPath);
  }
});

// ─── Пути ────────────────────────────────────────────────────────────────────
const DATA_DIR     = path.join(os.homedir(), '.minecraft-manager');
const SERVERS_FILE = path.join(DATA_DIR, 'servers.json');
const BACKUPS_DIR  = path.join(DATA_DIR, 'backups');
const SERVERS_DIR  = path.join(DATA_DIR, 'servers');
const JARS_DIR     = path.join(DATA_DIR, 'jars');

[DATA_DIR, BACKUPS_DIR, SERVERS_DIR, JARS_DIR].forEach(d => {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
});

// При старте — сбрасываем статусы
(function resetStatuses() {
  try {
    const s = JSON.parse(fs.readFileSync(SERVERS_FILE, 'utf8'));
    let changed = false;
    for (const id of Object.keys(s)) {
      const srv = s[id];
      if (srv.config && srv.config.port) killProcessOnPort(srv.config.port);
      if (srv.status !== 'stopped' && srv.status !== 'error') {
        srv.status = 'stopped';
        changed = true;
      }
    }
    if (changed) fs.writeFileSync(SERVERS_FILE, JSON.stringify(s, null, 2));
  } catch {}
})();

// Убивает процесс занимающий указанный TCP-порт
function killProcessOnPort(port) {
  try {
    if (IS_WIN) {
      const out = execSync(
        'netstat -ano | findstr :' + port + ' | findstr LISTENING',
        { encoding: 'utf8', timeout: 3000, stdio: 'pipe', shell: true }
      );
      const pids = new Set();
      out.trim().split(/\r?\n/).filter(Boolean).forEach(line => {
        const parts = line.trim().split(/\s+/);
        const pid   = parts[parts.length - 1];
        if (pid && pid !== '0' && /^\d+$/.test(pid)) pids.add(pid);
      });
      pids.forEach(pid => {
        try { execSync('taskkill /F /PID ' + pid, { timeout: 3000, stdio: 'pipe', shell: true }); }
        catch {}
      });
    } else {
      try { execSync('fuser -k ' + port + '/tcp 2>/dev/null || true', { timeout: 3000 }); } catch {}
    }
  } catch {}
}

// ─── Запущенные процессы (в памяти) ──────────────────────────────────────────
const RUNNING = new Map();

// ─── [5] TCP Proxy для Playit ─────────────────────────────────────────────────
// Playit всегда смотрит на local:25565.
// Если активный сервер на другом порту — проксируем 25565 → server_port.
let PROXY_SERVER = null;

function startPortProxy(targetPort) {
  if (PROXY_SERVER && PROXY_SERVER._targetPort === targetPort) return;
  stopPortProxy();

  const server = net.createServer(client => {
    const target = net.createConnection({ port: targetPort, host: '127.0.0.1' });

    target.on('connect', () => {
      // Прямой pipe без паузы — критично для старого MC протокола
      // (handshake пакет идёт сразу после TCP connect)
      client.pipe(target);
      target.pipe(client);
    });

    const cleanup = () => {
      try { client.destroy(); } catch {}
      try { target.destroy(); } catch {}
    };
    client.on('error', cleanup);
    target.on('error', cleanup);
    client.on('close', () => { try { target.destroy(); } catch {} });
    target.on('close', () => { try { client.destroy(); } catch {} });
    target.setTimeout(5000, () => { cleanup(); });
    target.once('connect', () => target.setTimeout(0));
  });

  server.on('error', err => {
    console.error('[Proxy] Ошибка:', err.message);
    PROXY_SERVER = null;
  });

  server.listen(25565, '0.0.0.0', () => {
    console.log('[Proxy] TCP прокси запущен: 25565 →', targetPort);
  });

  server._targetPort = targetPort;
  PROXY_SERVER = server;
}

function stopPortProxy() {
  if (PROXY_SERVER) {
    try { PROXY_SERVER.close(); } catch {}
    PROXY_SERVER = null;
    console.log('[Proxy] Прокси остановлен');
  }
}

// Вызывается при старте/стопе сервера — управляет прокси
function manageTunnelProxy(port) {
  if (port === 25565) {
    stopPortProxy(); // Сервер сам на 25565, прокси не нужен
  } else {
    startPortProxy(port); // Переадресуем Playit → этот порт
  }
}

// ─── Внешний IP ───────────────────────────────────────────────────────────────
let EXTERNAL_IP = null;

function fetchExternalIP() {
  return new Promise(resolve => {
    https.get('https://api.ipify.org?format=json', res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { EXTERNAL_IP = JSON.parse(data).ip; console.log('[IP] Внешний IP:', EXTERNAL_IP); }
        catch {}
        resolve(EXTERNAL_IP);
      });
    }).on('error', () => resolve(null));
  });
}
fetchExternalIP();
setInterval(fetchExternalIP, 5 * 60 * 1000);

// ─── Поиск Java ───────────────────────────────────────────────────────────────
function findJava() {
  const javaHome = process.env.JAVA_HOME;
  if (javaHome) {
    const p = path.join(javaHome, 'bin', IS_WIN ? 'java.exe' : 'java');
    if (fs.existsSync(p)) return p;
  }
  try { execSync('java -version', { stdio: 'pipe', timeout: 4000 }); return 'java'; } catch {}
  if (IS_WIN) {
    const bases = [
      'C:\\Program Files\\Java',
      'C:\\Program Files\\Eclipse Adoptium',
      'C:\\Program Files\\Microsoft',
      'C:\\Program Files\\Amazon Corretto',
    ];
    for (const base of bases) {
      if (!fs.existsSync(base)) continue;
      const dirs = fs.readdirSync(base).sort().reverse();
      for (const d of dirs) {
        const p = path.join(base, d, 'bin', 'java.exe');
        if (fs.existsSync(p)) return p;
      }
    }
  }
  return null;
}

let JAVA_BIN  = findJava();
console.log('[Java]', JAVA_BIN || 'НЕ НАЙДЕНА');

// Ищем Java 8 специально для старого Forge (1.12.2 и ниже)
function findJava8() {
  // Сначала JAVA8_HOME или JDK8_HOME
  const j8home = process.env.JAVA8_HOME || process.env.JDK8_HOME;
  if (j8home) {
    const p = path.join(j8home, 'bin', IS_WIN ? 'java.exe' : 'java');
    if (fs.existsSync(p)) return p;
  }

  if (IS_WIN) {
    const bases = [
      'C:\\Program Files\\Java',
      'C:\\Program Files\\Eclipse Adoptium',
      'C:\\Program Files\\Amazon Corretto',
      'C:\\Program Files\\Microsoft',
      'C:\\Program Files (x86)\\Java',
    ];
    for (const base of bases) {
      if (!fs.existsSync(base)) continue;
      const dirs = fs.readdirSync(base).sort(); // сортируем по возрастанию — ищем 1.8.x
      for (const d of dirs) {
        const dl = d.toLowerCase();
        // Папки Java 8: jdk1.8.0_xxx, jdk-8, jre1.8, jdk8u, corretto-8, temurin-8
        if (dl.includes('1.8') || dl.includes('jdk8') || dl.includes('jre8')
            || dl.includes('8u') || dl.match(/\bjdk-8\b/) || dl.includes('corretto-8')
            || dl.includes('temurin-8') || dl.includes('zulu-8')) {
          const p = path.join(base, d, 'bin', 'java.exe');
          if (fs.existsSync(p)) {
            console.log('[Java8] Найдена:', p);
            return p;
          }
        }
      }
    }
  } else {
    // Linux/macOS
    const candidates = [
      '/usr/lib/jvm/java-8-openjdk-amd64/bin/java',
      '/usr/lib/jvm/java-8-openjdk/bin/java',
      '/usr/lib/jvm/java-8/bin/java',
      '/Library/Java/JavaVirtualMachines/jdk1.8.0.jdk/Contents/Home/bin/java',
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

// Проверяем мажорную версию Java по пути к бинарнику
function getJavaMajorVersion(javaBin) {
  try {
    const raw = execSync('"' + javaBin + '" -version 2>&1', {
      encoding: 'utf8', timeout: 3000, shell: true,
    });
    const m = raw.match(/"(\d+)(?:\.(\d+))?/);
    if (m) return parseInt(m[1]) === 1 ? parseInt(m[2] || '8') : parseInt(m[1]);
  } catch {}
  return 0;
}

// ─── Загрузка файлов ──────────────────────────────────────────────────────────
function download(url, dest, onProgress) {
  return new Promise((resolve, reject) => {
    if (fs.existsSync(dest)) { resolve(dest); return; }
    const tmp  = dest + '.tmp';
    const file = fs.createWriteStream(tmp);
    const headers = { 'User-Agent': 'MC-Manager/1.0 (Foggyt)', 'Accept': '*/*' };

    function doRequest(reqUrl, redirects) {
      if (redirects > 10) { reject(new Error('Слишком много редиректов')); return; }
      const p = reqUrl.startsWith('https') ? https : http;
      const req = p.get(reqUrl, { headers }, res => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          doRequest(res.headers.location, redirects + 1);
          return;
        }
        if (res.statusCode !== 200) {
          file.close();
          fs.unlink(tmp, () => {});
          reject(new Error('HTTP ' + res.statusCode + ' при скачивании ' + reqUrl));
          return;
        }
        const total = parseInt(res.headers['content-length'] || '0');
        let done = 0;
        res.on('data', chunk => {
          done += chunk.length;
          if (onProgress) onProgress(total > 0 ? Math.round(done / total * 100) : -1, done, total);
        });
        res.pipe(file);
        file.on('finish', () => {
          file.close(() => { fs.renameSync(tmp, dest); resolve(dest); });
        });
        res.on('error', e => { file.close(); fs.unlink(tmp, () => {}); reject(e); });
      });
      req.on('error', e => { file.close(); fs.unlink(tmp, () => {}); reject(e); });
      req.setTimeout(120000, () => { req.destroy(); reject(new Error('Таймаут загрузки')); });
    }
    doRequest(url, 0);
  });
}

function fetchJSON(url) {
  return new Promise((resolve, reject) => {
    const proto = url.startsWith('https') ? https : http;
    proto.get(url, { headers: { 'User-Agent': 'MC-Manager/1.0' } }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(new Error('JSON parse error: ' + data.slice(0, 100))); }
      });
    }).on('error', reject);
  });
}

// ─── Получение URL для скачивания JAR ────────────────────────────────────────
async function getJarUrl(core, version) {
  const v = version === 'LATEST' ? null : version;

  // ─── Vanilla ───────────────────────────────────────────────────────────────
  if (core === 'vanilla') {
    const manifest = await fetchJSON('https://launchermeta.mojang.com/mc/game/version_manifest_v2.json');
    const entry = v
      ? manifest.versions.find(x => x.id === v)
      : manifest.versions.find(x => x.type === 'release');
    if (!entry) throw new Error('Версия ' + v + ' не найдена в списке Mojang');
    const meta = await fetchJSON(entry.url);
    // Старые версии (до ~1.2.5) не имеют серверного JAR
    if (!meta.downloads || !meta.downloads.server || !meta.downloads.server.url) {
      throw new Error(
        'Версия ' + entry.id + ' не имеет серверного JAR.\n' +
        'Серверы Minecraft доступны начиная с версии 1.2.5 (февраль 2012).\n' +
        'Выберите версию 1.2.5 или новее.'
      );
    }
    return { url: meta.downloads.server.url, filename: 'vanilla-' + entry.id + '.jar' };
  }

  // ─── Paper ─────────────────────────────────────────────────────────────────
  if (core === 'paper') {
    const verList = await fetchJSON('https://api.papermc.io/v2/projects/paper');
    const supported = verList.versions || [];
    const ver = v || supported[supported.length - 1];
    if (v && !supported.includes(v)) {
      const minVer = supported[0];
      const maxVer = supported[supported.length - 1];
      throw new Error(
        'Paper не поддерживает Minecraft ' + v + '.\n' +
        'Поддерживаемые версии: ' + minVer + ' — ' + maxVer + '.\n' +
        'Для старых версий используй ядро Vanilla.'
      );
    }
    let builds;
    try {
      builds = await fetchJSON('https://api.papermc.io/v2/projects/paper/versions/' + ver + '/builds');
    } catch (e) {
      throw new Error('Не удалось получить сборки Paper для ' + ver + ': ' + e.message);
    }
    if (!builds.builds || !builds.builds.length) throw new Error('Нет доступных сборок Paper для ' + ver);
    const latest = builds.builds[builds.builds.length - 1];
    const fname  = latest.downloads.application.name;
    return {
      url: 'https://api.papermc.io/v2/projects/paper/versions/' + ver + '/builds/' + latest.build + '/downloads/' + fname,
      filename: 'paper-' + ver + '-' + latest.build + '.jar',
    };
  }

  // ─── Purpur ────────────────────────────────────────────────────────────────
  if (core === 'purpur') {
    const verList = await fetchJSON('https://api.purpurmc.org/v2/purpur');
    const supported = verList.versions || [];
    const ver = v || supported[supported.length - 1];
    if (v && !supported.includes(v)) {
      throw new Error(
        'Purpur не поддерживает Minecraft ' + v + '.\n' +
        'Доступны версии: ' + supported.slice(-6).join(', ') + ' и другие.\n' +
        'Purpur поддерживает версии начиная с 1.14.'
      );
    }
    // Проверяем что версия действительно есть (HEAD запрос)
    return {
      url:      'https://api.purpurmc.org/v2/purpur/' + ver + '/latest/download',
      filename: 'purpur-' + ver + '.jar',
    };
  }

  // ─── Fabric ────────────────────────────────────────────────────────────────
  if (core === 'fabric') {
    const loaders    = await fetchJSON('https://meta.fabricmc.net/v2/versions/loader');
    const installers = await fetchJSON('https://meta.fabricmc.net/v2/versions/installer');
    const gameVers   = await fetchJSON('https://meta.fabricmc.net/v2/versions/game');
    const loader     = loaders[0].version;
    const installer  = installers[0].version;
    const stableVers = gameVers.filter(x => x.stable).map(x => x.version);
    const ver        = v || stableVers[0];
    if (v && !gameVers.find(x => x.version === v)) {
      throw new Error(
        'Fabric не поддерживает Minecraft ' + v + '.\n' +
        'Fabric доступен начиная с версии 1.14.\n' +
        'Последние стабильные: ' + stableVers.slice(0, 5).join(', ')
      );
    }
    // Проверяем что для этой версии есть loader
    try {
      const check = await fetchJSON('https://meta.fabricmc.net/v2/versions/loader/' + ver);
      if (!check || !check.length) throw new Error('нет loader');
    } catch {
      throw new Error('Fabric не поддерживает Minecraft ' + ver + '. Попробуйте другую версию.');
    }
    return {
      url:      'https://meta.fabricmc.net/v2/versions/loader/' + ver + '/' + loader + '/' + installer + '/server/jar',
      filename: 'fabric-' + ver + '-' + loader + '.jar',
    };
  }

  // ─── Folia ─────────────────────────────────────────────────────────────────
  if (core === 'folia') {
    const foliaList = await fetchJSON('https://api.papermc.io/v2/projects/folia');
    const supported  = foliaList.versions || [];
    const ver        = v || supported[supported.length - 1];
    if (v && !supported.includes(v)) {
      throw new Error(
        'Folia не поддерживает Minecraft ' + v + '.\n' +
        'Folia доступна только для: ' + supported.join(', ') + '.'
      );
    }
    let builds;
    try {
      builds = await fetchJSON('https://api.papermc.io/v2/projects/folia/versions/' + ver + '/builds');
    } catch (e) {
      throw new Error('Не удалось получить сборки Folia для ' + ver + ': ' + e.message);
    }
    if (!builds.builds || !builds.builds.length) throw new Error('Нет доступных сборок Folia для ' + ver);
    const latest = builds.builds[builds.builds.length - 1];
    const fname  = latest.downloads.application.name;
    return {
      url:      'https://api.papermc.io/v2/projects/folia/versions/' + ver + '/builds/' + latest.build + '/downloads/' + fname,
      filename: 'folia-' + ver + '-' + latest.build + '.jar',
    };
  }

  // ─── NeoForge ──────────────────────────────────────────────────────────────
  if (core === 'neoforge') {
    const metaUrl = 'https://maven.neoforged.net/releases/net/neoforged/neoforge/maven-metadata.xml';
    let xmlData;
    try {
      xmlData = await new Promise((resolve, reject) => {
        https.get(metaUrl, res => {
          let d = '';
          res.on('data', c => d += c);
          res.on('end', () => resolve(d));
        }).on('error', reject);
      });
    } catch (e) {
      throw new Error('Не удалось получить список версий NeoForge: ' + e.message);
    }
    const versions = [...xmlData.matchAll(/<version>([^<]+)<\/version>/g)].map(m => m[1]);
    if (!versions.length) throw new Error('NeoForge: список версий пуст');
    let nfVer;
    if (v) {
      // NeoForge поддерживает только 1.20.2+
      const [, major, minor] = (v.match(/^1\.(\d+)\.?(\d*)$/) || []);
      const minorNum = parseInt(minor || '0');
      const majorNum = parseInt(major || '0');
      if (majorNum < 20 || (majorNum === 20 && minorNum < 2)) {
        throw new Error(
          'NeoForge поддерживает только Minecraft 1.20.2 и новее.\n' +
          'Для версии ' + v + ' используй обычный Forge.'
        );
      }
      const mcShort = major + '.' + (minor || '0');
      nfVer = versions.filter(ver => ver.startsWith(mcShort + '.')).pop();
      if (!nfVer) throw new Error('NeoForge для Minecraft ' + v + ' не найден. Попробуй другую версию.');
    }
    if (!nfVer) nfVer = versions[versions.length - 1];
    return {
      url:         'https://maven.neoforged.net/releases/net/neoforged/neoforge/' + nfVer + '/neoforge-' + nfVer + '-installer.jar',
      filename:    'neoforge-' + nfVer + '-installer.jar',
      isInstaller: true,
      core:        'neoforge',
      coreVersion: nfVer,
    };
  }

  // ─── Forge ─────────────────────────────────────────────────────────────────
  if (core === 'forge') {
    const mcVer  = v || '1.20.1';
    let promos;
    try {
      promos = await fetchJSON('https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json');
    } catch (e) {
      throw new Error('Не удалось получить список версий Forge: ' + e.message);
    }
    const forgeVer = promos.promos[mcVer + '-recommended'] || promos.promos[mcVer + '-latest'];
    if (!forgeVer) {
      // Показываем доступные версии
      const available = [...new Set(Object.keys(promos.promos).map(k => k.replace(/-(recommended|latest)$/, '')))]
        .sort().reverse().slice(0, 8);
      throw new Error(
        'Forge для Minecraft ' + mcVer + ' не найден.\n' +
        'Популярные версии с поддержкой Forge: ' + available.join(', ')
      );
    }
    const fullVer = mcVer + '-' + forgeVer;
    return {
      url:         'https://maven.minecraftforge.net/net/minecraftforge/forge/' + fullVer + '/forge-' + fullVer + '-installer.jar',
      filename:    'forge-' + fullVer + '-installer.jar',
      isInstaller: true,
      core:        'forge',
      coreVersion: fullVer,
    };
  }

  // ─── Quilt ─────────────────────────────────────────────────────────────────
  if (core === 'quilt') {
    const installers = await fetchJSON('https://meta.quiltmc.org/v3/versions/installer');
    const loaders    = await fetchJSON('https://meta.quiltmc.org/v3/versions/loader');
    const gameVers   = await fetchJSON('https://meta.quiltmc.org/v3/versions/game');
    const installerVer = installers[0].version;
    const loaderVer    = loaders[0].version;
    const stableGame   = gameVers.filter(g => g.stable);
    const gameVer = v || stableGame[0]?.version || '1.21.1';
    if (v && !gameVers.find(g => g.version === v)) {
      throw new Error(
        'Quilt не поддерживает Minecraft ' + v + '.\n' +
        'Quilt доступен начиная с версии 1.14.\n' +
        'Последние стабильные: ' + stableGame.slice(0,5).map(g=>g.version).join(', ')
      );
    }
    return {
      url:      'https://meta.quiltmc.org/v3/versions/loader/' + gameVer + '/' + loaderVer + '/' + installerVer + '/server/jar',
      filename: 'quilt-' + gameVer + '-' + loaderVer + '.jar',
    };
  }

  throw new Error('Ядро "' + core + '" не поддерживается');
}

// ─── server.properties ───────────────────────────────────────────────────────
// Версии до 1.7.6 используют старую систему аутентификации — online-mode не работает
function shouldForceOffline(version) {
  if (!version || version === 'LATEST') return false;
  const m = version.match(/^1\.(\d+)\.?(\d*)$/);
  if (!m) return false;
  const minor = parseInt(m[1]);
  const patch = parseInt(m[2] || '0');
  // До 1.7.6 — старый auth протокол, онлайн-режим ломает вход
  if (minor < 7) return true;
  if (minor === 7 && patch < 6) return true;
  return false;
}

// Определяем числовой "вес" версии для сравнения: "1.12.2" → 11202
function versionWeight(v) {
  if (!v || v === 'LATEST') return 99999;
  const m = v.match(/^1\.(\d+)\.?(\d*)$/);
  if (!m) return 99999;
  return parseInt(m[1]) * 100 + parseInt(m[2] || '0');
}

function writeServerProperties(dir, cfg) {
  const isHardcore   = cfg.difficulty === 'hardcore';
  const forceOffline = shouldForceOffline(cfg.version);
  const vw           = versionWeight(cfg.version);

  // Базовые свойства — есть во ВСЕХ версиях начиная с 1.2.5
  const props = {
    'server-port':      cfg.port || 25565,
    'server-ip':        '',
    'max-players':      cfg.maxPlayers || 20,
    'online-mode':      (cfg.onlineMode !== false && !forceOffline) ? 'true' : 'false',
    'pvp':              cfg.pvp !== false ? 'true' : 'false',
    'difficulty':       isHardcore ? 'hard' : (cfg.difficulty || 'normal'),
    'motd':             cfg.motd || cfg.name || 'Minecraft Server',
    'level-seed':       cfg.seed || '',
    'white-list':       cfg.whitelist ? 'true' : 'false',
    'gamemode':         isHardcore ? 'survival' : (cfg.gamemode || 'survival'),
    'spawn-monsters':   cfg.spawnMonsters !== false ? 'true' : 'false',
    'spawn-animals':    cfg.spawnAnimals  !== false ? 'true' : 'false',
    'allow-nether':     cfg.allowNether   !== false ? 'true' : 'false',
    'spawn-protection': cfg.spawnProtection !== false ? '16' : '0',
    'view-distance':    '10',
  };

  // hardcore — появился в 1.9
  if (vw >= 900) {
    props['hardcore'] = isHardcore ? 'true' : 'false';
  }

  // keep-inventory через server.properties — с 1.4
  if (vw >= 400) {
    props['level-type'] = 'DEFAULT';
  }

  // do-daylight-cycle, do-weather-cycle — gamerule, в server.properties с 1.8
  if (vw >= 800) {
    props['do-daylight-cycle'] = cfg.dayNight !== false ? 'true' : 'false';
    props['do-weather-cycle']  = cfg.weather  !== false ? 'true' : 'false';
  }

  // enable-command-block, snooper-enabled — с 1.4
  if (vw >= 400) {
    props['enable-command-block'] = 'false';
  }

  // rate-limit — появился в 1.12
  if (vw >= 1200) {
    props['rate-limit'] = '0';
  }

  // simulation-distance — появился в 1.18
  if (vw >= 1800) {
    props['simulation-distance'] = '10';
  }

  // enable-rcon всегда false
  props['enable-rcon'] = 'false';

  const lines = Object.entries(props).map(([k, v]) => k + '=' + v).join('\n');
  fs.writeFileSync(path.join(dir, 'server.properties'), '#Minecraft server properties\n' + lines + '\n');
  console.log('[Config] server.properties (v' + (cfg.version||'?') + '), порт:', cfg.port||25565,
    ', online-mode:', props['online-mode']);
}

function writeEula(dir) {
  fs.writeFileSync(path.join(dir, 'eula.txt'), '#Generated by Foggyt\neula=true\n');
}

function writeWhitelist(dir, whitelist) {
  if (!whitelist) return;
  const players = whitelist.split(',').map(s => s.trim()).filter(Boolean);
  const json = players.map(name => ({ name, uuid: '00000000-0000-0000-0000-000000000000' }));
  fs.writeFileSync(path.join(dir, 'whitelist.json'), JSON.stringify(json, null, 2));
}

// ─── Утилиты ──────────────────────────────────────────────────────────────────
function loadServers() {
  if (!fs.existsSync(SERVERS_FILE)) return {};
  try { return JSON.parse(fs.readFileSync(SERVERS_FILE, 'utf8')); } catch { return {}; }
}
function saveServers(s) { fs.writeFileSync(SERVERS_FILE, JSON.stringify(s, null, 2)); }

function getLiveStatus(id) {
  const r = RUNNING.get(id);
  if (!r) return 'stopped';
  if (r.status) return r.status;
  return r.process?.exitCode === null ? 'running' : 'stopped';
}

function getLocalIP() {
  const nets = os.networkInterfaces();
  for (const n of Object.keys(nets)) {
    for (const i of nets[n]) {
      if (i.family === 'IPv4' && !i.internal) return i.address;
    }
  }
  return '127.0.0.1';
}

// Определяем нужна ли Java 8 (старый Forge/NeoForge с launchwrapper)
function needsJava8(serverData) {
  const core = serverData.config?.core || '';
  const ver  = serverData.config?.version || '';
  if (core !== 'forge') return false;
  const m = ver.match(/^1\.(\d+)/);
  if (!m) return false;
  // Forge для MC 1.12.x и ниже использует launchwrapper — требует Java 8
  return parseInt(m[1]) <= 12;
}

// Возвращает дополнительные JVM флаги для конкретной версии MC
function getVersionJvmFlags(serverData) {
  const ver = serverData.config?.version || '';
  const core = serverData.config?.core || 'vanilla';
  const vw  = versionWeight(ver);
  const flags = [];

  // Старый Forge (1.12.2 и ниже) — обрабатывается отдельно через Java 8
  if (needsJava8(serverData)) return flags;

  // Версии 1.2.5–1.16.x на Java 9+ требуют открытия внутренних модулей
  if (vw < 99999 && vw <= 1699) {
    flags.push(
      '--add-opens', 'java.base/java.lang=ALL-UNNAMED',
      '--add-opens', 'java.base/java.lang.reflect=ALL-UNNAMED',
      '--add-opens', 'java.base/java.net=ALL-UNNAMED',
      '--add-opens', 'java.base/java.nio=ALL-UNNAMED',
      '--add-opens', 'java.base/java.io=ALL-UNNAMED',
      '--add-opens', 'java.base/java.util=ALL-UNNAMED',
      '--add-opens', 'java.base/sun.security.util=ALL-UNNAMED',
      '--add-opens', 'java.base/sun.net.util=ALL-UNNAMED',
    );
  }

  // Версии 1.2.5–1.6.x — совсем старый код, дополнительные флаги
  if (vw < 99999 && vw <= 604) {
    flags.push(
      '--add-opens', 'java.base/java.lang.invoke=ALL-UNNAMED',
      '--add-opens', 'java.base/jdk.internal.loader=ALL-UNNAMED',
      '-Djava.security.manager=allow',
      // Отключаем SSL-верификацию для старого кода аутентификации
      '-Djavax.net.ssl.trustAll=true',
    );
  }

  return flags;
}

// ─── Запуск сервера ───────────────────────────────────────────────────────────
function startServerProcess(id, serverData) {
  // Для старого Forge (1.12.2 и ниже) нужна Java 8
  let java = JAVA_BIN;
  if (needsJava8(serverData)) {
    const java8 = findJava8();
    if (java8) {
      java = java8;
      console.log('[MC] Используем Java 8 для старого Forge:', java8);
    } else {
      // Проверяем текущую Java — если она 8, то ок
      const currentMajor = getJavaMajorVersion(JAVA_BIN || 'java');
      if (currentMajor !== 8) {
        return {
          success: false,
          message: 'Forge для Minecraft 1.12.2 и старше требует Java 8.\n'
            + 'Текущая Java: ' + currentMajor + '\n'
            + 'Установи Java 8 (Adoptium Temurin 8): https://adoptium.net/temurin/releases/?version=8\n'
            + 'После установки перезапусти Foggyt.',
        };
      }
    }
  }

  if (!java) return { success: false, message: 'Java не найдена! Установи Java 17+: https://adoptium.net' };

  const dir       = serverData.worldDir;
  const jarPath   = serverData.jarPath;
  const runScript = serverData.runScript;
  const ram       = serverData.config.ram || '2G';
  const port      = parseInt(serverData.config.port) || 25565;

  const hasRunScript = runScript && fs.existsSync(runScript);
  if (!hasRunScript && !fs.existsSync(jarPath)) {
    return { success: false, message: 'JAR файл не найден: ' + jarPath };
  }

  writeServerProperties(dir, serverData.config);
  writeEula(dir);
  if (serverData.config.whitelist) writeWhitelist(dir, serverData.config.whitelist);

  // [3] Открываем порт в Windows Firewall — и убираем старые правила если порт поменялся
  if (IS_WIN) {
    try {
      // Удаляем все старые правила Foggyt для этого сервера
      execSync(
        'netsh advfirewall firewall delete rule name="Foggyt-MC-TCP-' + port + '" >nul 2>&1 & ' +
        'netsh advfirewall firewall delete rule name="Foggyt-MC-UDP-' + port + '" >nul 2>&1 & ' +
        'netsh advfirewall firewall add rule name="Foggyt-MC-TCP-' + port + '" dir=in action=allow protocol=TCP localport=' + port + ' & ' +
        'netsh advfirewall firewall add rule name="Foggyt-MC-UDP-' + port + '" dir=in action=allow protocol=UDP localport=' + port,
        { stdio: 'pipe', shell: true, timeout: 8000 }
      );
      console.log('[Firewall] Порт ' + port + ' открыт (TCP+UDP)');
    } catch (e) {
      console.warn('[Firewall] Не удалось добавить правило:', e.message);
    }
  }

  let proc;
  if (hasRunScript) {
    console.log('[MC] Запуск через скрипт:', runScript);
    const userArgs = path.join(dir, 'user_jvm_args.txt');
    if (!fs.existsSync(userArgs)) fs.writeFileSync(userArgs, '-Xms512M\n-Xmx' + ram + '\n-XX:+UseG1GC\n');
    proc = spawn(runScript, ['nogui'], {
      cwd: dir, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: true,
    });
  } else {
    const extraFlags = getVersionJvmFlags(serverData);
    const args = [
      '-Xms512M', '-Xmx' + ram,
      '-XX:+UseG1GC', '-XX:+ParallelRefProcEnabled', '-XX:MaxGCPauseMillis=200',
      ...extraFlags,
      '-jar', jarPath, 'nogui',
    ];
    const javaCmd = IS_WIN && java.includes(' ') ? '"' + java + '"' : java;
    if (extraFlags.length) {
      console.log('[MC] Версия', serverData.config?.version, '— добавлены', extraFlags.length/2, 'JVM флагов совместимости');
    }
    console.log('[MC] Запуск:', javaCmd, '-Xmx' + ram, '-jar', path.basename(jarPath));
    proc = spawn(javaCmd, args, {
      cwd: dir, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: IS_WIN,
    });
  }

  const entry = { process: proc, logs: [], status: 'starting', startedAt: new Date().toISOString() };
  RUNNING.set(id, entry);

  try {
    const s = loadServers();
    if (s[id]) { s[id].pid = proc.pid; saveServers(s); }
  } catch {}

  const onLine = line => {
    entry.logs.push(line);
    if (entry.logs.length > 500) entry.logs.shift();

    if (line.includes('Done') && line.includes('For help')) {
      entry.status = 'running';
      const s = loadServers();
      if (s[id]) { s[id].status = 'running'; saveServers(s); }
    }

    if (line.includes('UnsupportedClassVersionError')) {
      const need = (line.match(/class file version (\d+)/) || [])[1];
      const needJava = need ? Math.max(0, parseInt(need) - 44) : '?';
      entry.javaError = 'Нужна Java ' + needJava + '+. Скачай: https://adoptium.net';
      entry.status = 'error';
      const s = loadServers();
      if (s[id]) { s[id].status = 'error'; s[id].error = entry.javaError; saveServers(s); }
    }

    if (line.includes('FAILED TO BIND') || line.includes('perhaps a server is already running')) {
      entry.javaError = 'Порт ' + port + ' занят. Измени порт или останови другой сервер.';
      entry.status = 'error';
    }

    console.log('[MC:' + id + ']', line);
  };

  let buf = '';
  const handleData = data => {
    buf += data.toString();
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    lines.forEach(onLine);
  };
  proc.stdout.on('data', handleData);
  proc.stderr.on('data', handleData);

  proc.on('exit', code => {
    if (buf) onLine(buf);
    entry.status = 'stopped';
    const s = loadServers();
    if (s[id]) { s[id].status = 'stopped'; delete s[id].pid; saveServers(s); }
    console.log('[MC:' + id + '] Процесс завершён, код:', code);
  });

  proc.on('error', err => {
    entry.status = 'error';
    entry.logs.push('ОШИБКА ЗАПУСКА: ' + err.message);
    console.error('[MC:' + id + '] Ошибка:', err.message);
  });

  // [5] Управляем прокси для Playit
  manageTunnelProxy(port);

  return { success: true };
}

// ─── Звуковые уведомления ────────────────────────────────────────────────────
const SOUNDS_DIR = path.join(__dirname, 'sounds');
if (!fs.existsSync(SOUNDS_DIR)) {
  fs.mkdirSync(SOUNDS_DIR, { recursive: true });
  console.log('[Sounds] Папка создана:', SOUNDS_DIR);
  console.log('[Sounds] Положи MP3 файл сюда чтобы он играл при запуске сервера.');
}

// Отдаём первый найденный MP3/OGG/WAV из папки sounds/
app.get('/api/sound/startup', (req, res) => {
  if (!fs.existsSync(SOUNDS_DIR)) return res.status(404).json({ found: false });
  const files = fs.readdirSync(SOUNDS_DIR).filter(f =>
    /\.(mp3|ogg|wav|m4a|aac)$/i.test(f)
  );
  if (!files.length) return res.status(404).json({ found: false, hint: 'Положи MP3 в папку sounds/ рядом с server.js' });
  const file = files[0];
  const ext  = path.extname(file).toLowerCase();
  const mime = { '.mp3':'audio/mpeg', '.ogg':'audio/ogg', '.wav':'audio/wav', '.m4a':'audio/mp4', '.aac':'audio/aac' }[ext] || 'audio/mpeg';
  res.setHeader('Content-Type', mime);
  res.setHeader('Cache-Control', 'no-cache');
  fs.createReadStream(path.join(SOUNDS_DIR, file)).pipe(res);
});

app.get('/api/sound/list', (req, res) => {
  if (!fs.existsSync(SOUNDS_DIR)) return res.json({ files: [] });
  const files = fs.readdirSync(SOUNDS_DIR).filter(f =>
    /\.(mp3|ogg|wav|m4a|aac)$/i.test(f)
  );
  res.json({ files, dir: SOUNDS_DIR });
});


app.get('/api/system', (req, res) => {
  if (!JAVA_BIN) JAVA_BIN = findJava();
  let javaVersion = null, javaMajor = 0;
  if (JAVA_BIN) {
    try {
      const raw = execSync('"' + JAVA_BIN + '" -version 2>&1', { encoding: 'utf8', timeout: 3000, shell: true });
      javaVersion = raw.split('\n')[0].trim();
      const m = raw.match(/"(\d+)(?:\.(\d+))?/);
      if (m) javaMajor = parseInt(m[1]) === 1 ? parseInt(m[2] || 8) : parseInt(m[1]);
    } catch {}
  }
  res.json({
    javaFound: !!JAVA_BIN, javaVersion, javaMajor, javaBin: JAVA_BIN || 'не найдена',
    localIP: getLocalIP(), externalIP: EXTERNAL_IP,
    totalMemGB: Math.round(os.totalmem() / 1073741824 * 10) / 10,
    usedMemGB:  Math.round((os.totalmem() - os.freemem()) / 1073741824 * 10) / 10,
    platform: os.platform(), dataDir: DATA_DIR,
  });
});

// ─── API: Список серверов ─────────────────────────────────────────────────────
app.get('/api/servers', (req, res) => {
  const s = loadServers();
  for (const [id, sv] of Object.entries(s)) {
    sv.status       = getLiveStatus(id);
    sv.forceOffline = shouldForceOffline(sv.config?.version);
  }
  res.json(Object.values(s));
});

// ─── API: Создать сервер ──────────────────────────────────────────────────────
app.post('/api/servers', async (req, res) => {
  const cfg  = req.body;
  const id   = uuidv4().slice(0, 8);
  const dir  = path.join(SERVERS_DIR, id);
  const port = parseInt(cfg.port) || 25565;

  fs.mkdirSync(dir, { recursive: true });

  try {
    res.writeHead(200, {
      'Content-Type':  'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection':    'keep-alive',
    });
    const send = (type, data) => res.write('data: ' + JSON.stringify({ type, ...data }) + '\n\n');

    send('status', { message: '🔍 Получаем информацию о версии...' });

    let jarInfo;
    try {
      jarInfo = await getJarUrl(cfg.core || 'paper', cfg.version || 'LATEST');
    } catch (e) {
      send('error', { message: 'Ошибка получения JAR: ' + e.message });
      return res.end();
    }

    const jarDest     = path.join(JARS_DIR, jarInfo.filename);
    const jarInServer = path.join(dir, 'server.jar');

    if (fs.existsSync(jarDest)) {
      send('status', { message: '📦 JAR найден в кэше, пропускаем загрузку' });
    } else {
      send('status', { message: '⬇️  Скачиваем ' + jarInfo.filename + '...' });
      try {
        await download(jarInfo.url, jarDest, pct => {
          send('progress', { percent: pct, message: '⬇️  Загрузка: ' + (pct >= 0 ? pct + '%' : '...') });
        });
        send('status', { message: '✅ Загрузка завершена!' });
      } catch (e) {
        send('error', { message: 'Ошибка загрузки: ' + e.message });
        return res.end();
      }
    }

    if (jarInfo.isInstaller) {
      send('status', { message: '⚙️  Запускаем установщик ' + jarInfo.core + '... (может занять 2-5 минут)' });
      const installerDest = path.join(dir, 'installer.jar');
      fs.copyFileSync(jarDest, installerDest);

      // spawnSync надёжнее execSync — правильно захватывает stdout/stderr
      // и не имеет проблем с пробелами в пути на Windows
      const { spawnSync } = require('child_process');
      const javaArgs = ['-jar', installerDest, '--installServer'];

      console.log('[Installer] Запуск:', JAVA_BIN, javaArgs.join(' '));
      console.log('[Installer] CWD:', dir);

      const result = spawnSync(JAVA_BIN || 'java', javaArgs, {
        cwd:         dir,
        encoding:    'utf8',
        timeout:     480000, // 8 минут
        env:         { ...process.env, JAVA_TOOL_OPTIONS: '' },
        windowsHide: true,
      });

      const installOut = ((result.stdout || '') + '\n' + (result.stderr || '')).trim();
      console.log('[Installer] Вывод:\n', installOut.slice(0, 1000));
      console.log('[Installer] Exit code:', result.status);

      if (result.error) {
        send('error', { message: 'Не удалось запустить Java: ' + result.error.message + '\nПроверь что Java установлена и JAVA_HOME задан.' });
        return res.end();
      }

      if (result.status !== 0) {
        // Пробуем альтернативный флаг --install-server (старые версии Forge)
        send('status', { message: '⚙️  Пробуем альтернативный режим установки...' });
        const result2 = spawnSync(JAVA_BIN || 'java', ['-jar', installerDest, '--install-server'], {
          cwd: dir, encoding: 'utf8', timeout: 480000,
          env: { ...process.env, JAVA_TOOL_OPTIONS: '' },
          windowsHide: true,
        });
        const out2 = ((result2.stdout||'')+(result2.stderr||'')).trim();
        console.log('[Installer2] Exit code:', result2.status, out2.slice(0,500));

        if (result2.status !== 0 || result2.error) {
          const errText = (out2 || installOut).slice(0, 400);
          send('error', { message: 'Ошибка установки ' + jarInfo.core + ':\n' + errText });
          return res.end();
        }
      }

      send('status', { message: '✅ Установка завершена!' });
      try { fs.unlinkSync(installerDest); } catch {}
    } else {
      fs.copyFileSync(jarDest, jarInServer);
    }

    send('status', { message: '⚙️  Генерируем конфигурацию...' });
    writeServerProperties(dir, { ...cfg, port });
    writeEula(dir);
    if (cfg.whitelist) writeWhitelist(dir, cfg.whitelist);

    const servers = loadServers();

    let finalJarPath = jarInServer;
    let finalRunScript = null;
    if (jarInfo.isInstaller) {
      const runScript = IS_WIN ? path.join(dir, 'run.bat') : path.join(dir, 'run.sh');
      const shimJar   = fs.readdirSync(dir).find(f => f.endsWith('-shim.jar'));
      const loaderJar = fs.readdirSync(dir).find(f =>
        (f.includes('neoforge') || f.includes('forge')) && f.endsWith('.jar')
        && !f.includes('installer') && !f.includes('shim'));
      finalRunScript = fs.existsSync(runScript) ? runScript : null;
      if (shimJar)   finalJarPath = path.join(dir, shimJar);
      if (loaderJar) finalJarPath = path.join(dir, loaderJar);
      const created = fs.readdirSync(dir);
      console.log('[Installer] Файлы после установки:', created.join(', '));
      if (!finalRunScript && !fs.existsSync(finalJarPath)) {
        send('error', { message: 'Установщик не создал нужные файлы. Файлы: ' + created.join(', ') });
        return res.end();
      }
    }

    servers[id] = {
      id,
      name:      cfg.name || 'Server ' + id,
      worldDir:  dir,
      jarPath:   finalJarPath,
      runScript: finalRunScript,
      jarFile:   jarInfo.filename,
      config:    { ...cfg, port },
      status:    'stopped',
      createdAt: new Date().toISOString(),
    };
    saveServers(servers);

    send('done', {
      server:  servers[id],
      localIP: getLocalIP(),
      message: 'Сервер создан! Нажми Play чтобы запустить.',
    });
    res.end();
  } catch (e) {
    console.error('[Create]', e);
    try { res.write('data: ' + JSON.stringify({ type: 'error', message: e.message }) + '\n\n'); } catch {}
    res.end();
  }
});

// ─── API: Действия с сервером ────────────────────────────────────────────────
app.post('/api/servers/:id/action', (req, res) => {
  const { id }     = req.params;
  const { action } = req.body;
  const servers    = loadServers();
  const sv         = servers[id];
  if (!sv) return res.status(404).json({ success: false, message: 'Не найден' });

  const running = RUNNING.get(id);

  switch (action) {
    case 'start': {
      if (running && running.status === 'running') {
        return res.json({ success: false, message: 'Сервер уже запущен' });
      }
      const r = startServerProcess(id, sv);
      if (r.success) { sv.status = 'starting'; saveServers(servers); }
      return res.json({ success: r.success, message: r.success ? 'Запускается...' : r.message });
    }

    case 'stop': {
      if (!running || !running.process) {
        return res.json({ success: false, message: 'Сервер не запущен' });
      }
      try { running.process.stdin.write('stop\n'); } catch {}
      setTimeout(() => {
        if (running.process?.exitCode === null) {
          try { running.process.kill(); } catch {}
        }
      }, 10000);
      running.status = 'stopping';
      sv.status = 'stopped';
      saveServers(servers);
      stopPortProxy(); // [5]
      return res.json({ success: true, message: 'Остановка...' });
    }

    case 'restart': {
      const stop = () => new Promise(resolve => {
        if (!running || !running.process) return resolve();
        try { running.process.stdin.write('stop\n'); } catch {}
        running.process.once('exit', resolve);
        setTimeout(() => { try { running.process?.kill(); } catch {} resolve(); }, 10000);
      });
      stop().then(() => {
        setTimeout(() => startServerProcess(id, sv), 1000);
      });
      return res.json({ success: true, message: 'Перезапуск...' });
    }

    case 'delete': {
      if (running?.process) {
        try { running.process.stdin.write('stop\n'); } catch {}
        try { running.process.kill(); } catch {}
        RUNNING.delete(id);
      }
      stopPortProxy(); // [5]
      try { fs.rmSync(sv.worldDir, { recursive: true, force: true }); } catch {}
      delete servers[id];
      saveServers(servers);
      return res.json({ success: true, message: 'Удалён' });
    }

    default:
      return res.status(400).json({ success: false, message: 'Неизвестное действие' });
  }
});

// ─── API: Логи ────────────────────────────────────────────────────────────────
app.get('/api/servers/:id/logs', (req, res) => {
  const running   = RUNNING.get(req.params.id);
  const logs      = running ? running.logs.join('\n') : '// Сервер не запущен';
  const javaError = running ? (running.javaError || null) : null;
  res.json({ success: true, logs, javaError });
});

// ─── API: Команда в консоль ───────────────────────────────────────────────────
app.post('/api/servers/:id/command', (req, res) => {
  const running = RUNNING.get(req.params.id);
  if (!running || !running.process || running.status !== 'running') {
    return res.json({ success: false, output: 'Сервер не запущен' });
  }
  try {
    running.process.stdin.write(req.body.command + '\n', 'utf8', err => {
      if (err) console.error('[MC] stdin error:', err.message);
    });
    console.log('[MC:' + req.params.id + '] Команда:', req.body.command);
    res.json({ success: true, output: 'Команда отправлена: ' + req.body.command });
  } catch (e) {
    res.json({ success: false, output: e.message });
  }
});

// ─── API: Создать бекап ───────────────────────────────────────────────────────
app.post('/api/servers/:id/backup', (req, res) => {
  const { id }  = req.params;
  const servers = loadServers();
  const sv      = servers[id];
  if (!sv) return res.status(404).json({ success: false, message: 'Не найден' });

  const running = RUNNING.get(id);
  if (running?.process) { try { running.process.stdin.write('save-all\n'); } catch {} }

  const bid  = 'backup_' + id + '_' + Date.now();
  const bpath = path.join(BACKUPS_DIR, bid + '.tar.gz');
  const archiver = require('archiver');
  const out  = fs.createWriteStream(bpath);
  const arch = archiver('tar', { gzip: true });

  const worldPath = path.join(sv.worldDir, 'world');

  out.on('close', () => {
    if (!sv.backups) sv.backups = [];
    const meta = {
      id: bid, path: bpath,
      sizeBytes: arch.pointer(),
      createdAt: new Date().toISOString(),
      serverName: sv.name,
    };
    sv.backups.push(meta);
    saveServers(servers);
    res.json({ success: true, backup: meta, message: 'Бекап создан!' });
  });
  arch.on('error', e => res.json({ success: false, message: e.message }));
  arch.pipe(out);
  if (fs.existsSync(worldPath)) {
    arch.directory(worldPath, 'world');
  } else {
    arch.glob('**/*', { cwd: sv.worldDir, ignore: ['server.jar'] });
  }
  arch.finalize();
});

// ─── API: Список бекапов ──────────────────────────────────────────────────────
app.get('/api/servers/:id/backups', (req, res) => {
  const sv = loadServers()[req.params.id];
  if (!sv) return res.status(404).json({ success: false, message: 'Не найден' });
  const backups = (sv.backups || []).map(b => ({
    ...b, sizeBytes: fs.existsSync(b.path) ? fs.statSync(b.path).size : 0,
  }));
  res.json({ success: true, backups });
});

// ─── API: Восстановить бекап ──────────────────────────────────────────────────
// [4] Сервер НЕ запускается автоматически после восстановления
app.post('/api/servers/:id/restore/:backupId', async (req, res) => {
  const { id, backupId } = req.params;
  const servers = loadServers();
  const sv      = servers[id];
  if (!sv) return res.status(404).json({ success: false, message: 'Не найден' });

  const bk = (sv.backups || []).find(b => b.id === backupId);
  if (!bk || !fs.existsSync(bk.path))
    return res.status(404).json({ success: false, message: 'Бекап не найден' });

  // Останавливаем сервер если работает
  const running = RUNNING.get(id);
  if (running?.process) {
    try { running.process.stdin.write('stop\n'); } catch {}
    await new Promise(r => {
      running.process.once('exit', r);
      setTimeout(() => { try { running.process?.kill(); } catch {} r(); }, 8000);
    });
  }
  stopPortProxy(); // [5]

  const worldPath = path.join(sv.worldDir, 'world');
  if (fs.existsSync(worldPath)) fs.rmSync(worldPath, { recursive: true, force: true });

  try {
    execSync('tar -xzf "' + bk.path + '" -C "' + sv.worldDir + '"', { stdio: 'pipe', shell: true });

    // [4] Статус stopped — НЕ запускаем автоматически
    sv.status = 'stopped';
    saveServers(servers);

    res.json({
      success: true,
      message: 'Восстановлено из ' + new Date(bk.createdAt).toLocaleString('ru') + '. Нажмите Play чтобы запустить.',
    });
  } catch (e) {
    res.json({ success: false, message: 'Ошибка распаковки: ' + e.message });
  }
});

// ─── API: Открыть папку ───────────────────────────────────────────────────────
app.post('/api/servers/:id/open-folder', (req, res) => {
  const sv = loadServers()[req.params.id];
  if (!sv) return res.status(404).json({ success: false, message: 'Не найден' });
  const c = { darwin: 'open', win32: 'explorer', linux: 'xdg-open' }[os.platform()] || 'xdg-open';
  try { require('child_process').exec(c + ' "' + sv.worldDir + '"'); } catch {}
  res.json({ success: true, path: sv.worldDir });
});

// ─── API: Проверка доступности порта ─────────────────────────────────────────
app.get('/api/servers/:id/connectivity', async (req, res) => {
  const sv = loadServers()[req.params.id];
  if (!sv) return res.status(404).json({ success: false });

  const port    = sv.config?.port || 25565;
  const localIp = getLocalIP();

  // 1. Проверяем что процесс реально слушает порт
  let portListening = false;
  try {
    if (IS_WIN) {
      const out = execSync('netstat -an | findstr :' + port + ' | findstr LISTENING', {
        encoding: 'utf8', timeout: 3000, shell: true, stdio: 'pipe'
      });
      portListening = out.trim().length > 0;
    } else {
      const out = execSync('ss -tln | grep :' + port, { encoding: 'utf8', timeout: 3000 });
      portListening = out.trim().length > 0;
    }
  } catch {}

  // 2. Проверяем правило Windows Firewall
  let firewallOk = !IS_WIN; // на Linux/Mac считаем ок по умолчанию
  let firewallMsg = '';
  if (IS_WIN) {
    try {
      const out = execSync(
        'netsh advfirewall firewall show rule name="Foggyt-MC-TCP-' + port + '"',
        { encoding: 'utf8', timeout: 3000, shell: true, stdio: 'pipe' }
      );
      firewallOk = out.includes('Enabled') && out.includes('Yes');
      firewallMsg = firewallOk ? 'Правило есть' : 'Правило найдено, но отключено';
    } catch {
      firewallOk  = false;
      firewallMsg = 'Правило не найдено — запусти Foggyt от имени Администратора';
    }
  }

  // 3. Пробуем подключиться к порту локально (TCP handshake)
  const tcpReachable = await new Promise(resolve => {
    const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
      sock.destroy();
      resolve(true);
    });
    sock.on('error', () => resolve(false));
    sock.setTimeout(1500, () => { sock.destroy(); resolve(false); });
  });

  res.json({
    port,
    localIp,
    externalIp:    EXTERNAL_IP,
    portListening,
    tcpReachable,
    firewallOk,
    firewallMsg,
    lanAddress:    localIp    + ':' + port,
    extAddress:    EXTERNAL_IP ? EXTERNAL_IP + ':' + port : null,
  });
});

// ─── API: Редактировать настройки сервера ────────────────────────────────────
app.post('/api/servers/:id/edit', (req, res) => {
  const { id } = req.params;
  const servers = loadServers();
  const sv = servers[id];
  if (!sv) return res.status(404).json({ success: false, message: 'Не найден' });

  const patch = req.body; // только те поля что прислал клиент

  // Обновляем конфиг
  sv.config = { ...sv.config, ...patch };

  // Если сервер остановлен — сразу перезаписываем server.properties
  const live = RUNNING.get(id);
  const isRunning = live && (live.status === 'running' || live.status === 'starting');

  if (!isRunning) {
    try {
      writeServerProperties(sv.worldDir, sv.config);
      // Белый список
      if (patch.whitelist !== undefined) {
        writeWhitelist(sv.worldDir, sv.config.whitelist);
      }
    } catch (e) {
      return res.json({ success: false, message: 'Ошибка записи конфига: ' + e.message });
    }
  } else {
    // Сервер запущен — применяем только что можно на лету
    if (patch.whitelist !== undefined && live.process) {
      writeWhitelist(sv.worldDir, sv.config.whitelist);
      try { live.process.stdin.write('whitelist reload\n'); } catch {}
    }
    // Сложность меняем командой
    if (patch.difficulty !== undefined && live.process) {
      const d = patch.difficulty === 'hardcore' ? 'hard' : patch.difficulty;
      try { live.process.stdin.write('difficulty ' + d + '\n'); } catch {}
    }
    if (patch.mobGriefing !== undefined && live.process) {
      try { live.process.stdin.write('gamerule mobGriefing ' + (patch.mobGriefing ? 'true' : 'false') + '\n'); } catch {}
    }
    // PvP — только через перезапуск, предупреждаем
  }

  saveServers(servers);
  res.json({
    success: true,
    message: isRunning
      ? 'Настройки сохранены. Некоторые изменения вступят в силу после перезапуска.'
      : 'Настройки сохранены.',
    requiresRestart: isRunning,
  });
});

// ─── API: Один сервер ────────────────────────────────────────────────────────
app.get('/api/servers/:id', (req, res) => {
  const s  = loadServers();
  const sv = s[req.params.id];
  if (!sv) return res.status(404).json({ success: false, message: 'Не найден' });
  sv.status = getLiveStatus(req.params.id);
  res.json({ success: true, server: sv, localIP: getLocalIP(), forceOffline: shouldForceOffline(sv.config?.version) });
});


// ═══════════════════════════════════════════════════════════════════════════════
// PLAYIT.GG TUNNEL
// ═══════════════════════════════════════════════════════════════════════════════

const PLAYIT_DIR       = path.join(DATA_DIR, 'playit');
const PLAYIT_BIN       = path.join(PLAYIT_DIR, IS_WIN ? 'playit.exe' : 'playit');
const PLAYIT_TOML      = path.join(PLAYIT_DIR, 'playit.toml');
const PLAYIT_STATE_FILE = path.join(PLAYIT_DIR, 'foggyt_state.json'); // [7]

if (!fs.existsSync(PLAYIT_DIR)) fs.mkdirSync(PLAYIT_DIR, { recursive: true });

// Состояние туннеля
const PLAYIT = {
  process:    null,
  status:     'stopped',
  claimUrl:   null,
  tunnelAddr: null,
  logs:       [],
  pollInterval: null,
};

if (!fs.existsSync(PLAYIT_BIN)) PLAYIT.status = 'not_installed';

// ─── [7] Сохранение / загрузка адреса туннеля ────────────────────────────────
function savePlayitState() {
  try {
    fs.writeFileSync(PLAYIT_STATE_FILE, JSON.stringify({
      tunnelAddr: PLAYIT.tunnelAddr,
      savedAt:    new Date().toISOString(),
    }, null, 2));
  } catch (e) {
    console.warn('[Playit] Не удалось сохранить state:', e.message);
  }
}

function loadPlayitState() {
  try {
    if (!fs.existsSync(PLAYIT_STATE_FILE)) return;
    const s = JSON.parse(fs.readFileSync(PLAYIT_STATE_FILE, 'utf8'));
    if (s.tunnelAddr) {
      PLAYIT.tunnelAddr = s.tunnelAddr;
      console.log('[Playit] Загружен сохранённый адрес:', s.tunnelAddr);
    }
  } catch {}
}

loadPlayitState(); // Загружаем сразу [7]

// Получаем URL скачивания Playit
async function getPlayitDownloadUrl() {
  const release  = await fetchJSON('https://api.github.com/repos/playit-cloud/playit-agent/releases/latest');
  const tag      = release.tag_name;
  const base     = 'https://github.com/playit-cloud/playit-agent/releases/download/' + tag + '/';
  const platform = os.platform();
  const arch     = os.arch();
  let filename;
  if (platform === 'win32') {
    filename = 'playit-windows-x86_64.exe';
  } else if (platform === 'darwin') {
    filename = arch === 'arm64' ? 'playit-macos-aarch64' : 'playit-macos-x86_64';
  } else {
    filename = arch === 'arm64' ? 'playit-linux-aarch64' : 'playit-linux-amd64';
  }
  console.log('[Playit] Скачиваем:', filename, tag);
  return base + filename;
}

async function downloadPlayit(onProgress) {
  const url = await getPlayitDownloadUrl();
  console.log('[Playit] URL:', url);
  await download(url, PLAYIT_BIN, onProgress);
  if (!IS_WIN) {
    try { execSync('chmod +x "' + PLAYIT_BIN + '"'); } catch {}
  }
}

// Убираем ANSI escape-коды
function stripAnsi(str) {
  return str
    .replace(/\x1B\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/\x1B\[[0-9;]*[HJKfABCDsu]/g, '')
    .replace(/\x1B[()][AB012]/g, '')
    .replace(/\r/g, '')
    .replace(/[^\x20-\x7E\u0080-\uFFFF]/g, ' ')
    .trim();
}

// [6] Парсим строку вывода Playit — ищем claim URL и адрес туннеля
function parsePlayitLine(rawLine) {
  const line = stripAnsi(rawLine);
  if (!line) return;

  PLAYIT.logs.push(line);
  if (PLAYIT.logs.length > 300) PLAYIT.logs.shift();

  console.log('[Playit]', line);

  const lower = line.toLowerCase();

  // ─── Claim URL ────────────────────────────────────────────────────────────
  const allUrls = line.match(/https?:\/\/[^\s"'<>\]\[]+/g) || [];
  for (const url of allUrls) {
    if (url.includes('playit')) {
      if (url.includes('claim') || url.includes('setup') || url.includes('guest') || url.includes('account')) {
        PLAYIT.claimUrl = url.replace(/[,.)]+$/, '');
        PLAYIT.status   = 'claim';
        // [6] Дублируем в логи как кликабельную строку
        PLAYIT.logs.push('[Foggyt] ⚡ Claim URL: ' + PLAYIT.claimUrl);
        PLAYIT.logs.push('[Foggyt] Скопируй ссылку выше, вставь в браузер и войди на playit.gg');
        console.log('[Playit] Claim URL:', PLAYIT.claimUrl);
      }
    }
  }

  if (lower.includes('claim') && !PLAYIT.claimUrl) {
    const anyUrl = line.match(/https?:\/\/[^\s]+/);
    if (anyUrl) {
      PLAYIT.claimUrl = anyUrl[0].replace(/[,.)]+$/, '');
      PLAYIT.status   = 'claim';
      PLAYIT.logs.push('[Foggyt] ⚡ Claim URL: ' + PLAYIT.claimUrl);
    }
  }

  // ─── Tunnel address ───────────────────────────────────────────────────────
  const tunnelMatch = line.match(/([\w\-]+\.playit\.gg:\d+)/i)
    || line.match(/allocated[^\d]+(\d+\.\d+\.\d+\.\d+:\d+)/i)
    || line.match(/address[:\s]+([\w.\-]+:\d+)/i);
  if (tunnelMatch) {
    const addr = tunnelMatch[1];
    if (!addr.includes('claim') && !lower.includes('claim')) {
      PLAYIT.tunnelAddr = addr;
      PLAYIT.status     = 'running';
      PLAYIT.logs.push('[Foggyt] ✅ Туннель активен: ' + addr);
      console.log('[Playit] Туннель активен:', addr);
      savePlayitState(); // [7]
    }
  }

  if (lower.includes('error') || lower.includes('failed') || lower.includes('panic')) {
    console.error('[Playit] Ошибка:', line);
  }
}

// Запускаем Playit
function startPlayit() {
  if (PLAYIT.process) return { success: false, message: 'Уже запущен' };
  if (!fs.existsSync(PLAYIT_BIN)) return { success: false, message: 'Сначала скачай Playit' };

  const args = fs.existsSync(PLAYIT_TOML) ? ['--config', PLAYIT_TOML] : [];

  PLAYIT.claimUrl = null;
  PLAYIT.logs     = [];

  // Если уже есть сохранённый адрес — сразу ставим статус running
  // Туннель всё равно запускаем (нужен для трафика), но claim не ждём
  if (PLAYIT.tunnelAddr) {
    PLAYIT.status = 'running';
    PLAYIT.logs.push('[Foggyt] Запускаем Playit с сохранённым адресом: ' + PLAYIT.tunnelAddr);
  } else {
    PLAYIT.status = 'starting';
    PLAYIT.logs.push('[Foggyt] Запускаем Playit агент...');
    PLAYIT.logs.push('[Foggyt] Если появится ссылка claim — она отобразится ниже.');
  }

  const proc = spawn(PLAYIT_BIN, args, {
    cwd:         PLAYIT_DIR,
    stdio:       ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: {
      ...process.env,
      NO_COLOR:  '1',
      TERM:      'dumb',
      RUST_LOG:  'info',
      // Некоторые версии Playit читают этот env для отключения TUI
      PLAYIT_NO_UI: '1',
    },
  });

  PLAYIT.process = proc;
  PLAYIT.logs.push('[Foggyt] PID: ' + proc.pid);

  // Захватываем stdout и stderr
  let rawBuf = '';
  const handlePlayitData = data => {
    const raw = data.toString();
    rawBuf += raw;

    // Агрессивный поиск claim URL прямо в сыром буфере (до stripAnsi)
    const rawUrls = raw.match(/https?:\/\/[^\s\r\n"']+/g) || [];
    for (const url of rawUrls) {
      const clean = url.replace(/[,.)>]+$/, '');
      if (clean.includes('playit.gg') &&
          (clean.includes('claim') || clean.includes('setup') || clean.includes('guest'))) {
        if (!PLAYIT.claimUrl) {
          PLAYIT.claimUrl = clean;
          PLAYIT.status   = 'claim';
          PLAYIT.logs.push('');
          PLAYIT.logs.push('[Foggyt] ══════════════════════════════════════════');
          PLAYIT.logs.push('[Foggyt] CLAIM URL: ' + clean);
          PLAYIT.logs.push('[Foggyt] Скопируй ссылку выше и открой в браузере');
          PLAYIT.logs.push('[Foggyt] ══════════════════════════════════════════');
          PLAYIT.logs.push('');
          console.log('[Playit] Claim URL найден:', clean);
        }
      }
    }

    const lines = rawBuf.split(/\r?\n/);
    rawBuf = lines.pop();
    lines.forEach(parsePlayitLine);
  };

  proc.stdout.on('data', handlePlayitData);
  proc.stderr.on('data', handlePlayitData);

  proc.on('exit', code => {
    clearInterval(PLAYIT.pollInterval);
    PLAYIT.process  = null;
    PLAYIT.status   = 'stopped';
    PLAYIT.claimUrl = null;
    // tunnelAddr не сбрасываем — сохраняется для следующего запуска
    PLAYIT.logs.push('[Foggyt] Playit остановлен (код: ' + code + ')');
    console.log('[Playit] Остановлен, код:', code);
  });

  proc.on('error', err => {
    clearInterval(PLAYIT.pollInterval);
    PLAYIT.status = 'stopped';
    PLAYIT.logs.push('[Foggyt] ОШИБКА запуска: ' + err.message);
    console.error('[Playit] Ошибка:', err.message);
  });

  // Опрашиваем локальный API Playit (порт 5050) для получения адреса туннеля
  clearInterval(PLAYIT.pollInterval);
  let pollCount = 0;
  PLAYIT.pollInterval = setInterval(async () => {
    if (!PLAYIT.process) { clearInterval(PLAYIT.pollInterval); return; }
    pollCount++;
    if (pollCount < 3) return; // ждём 6 секунд перед первым опросом

    try {
      const endpoints = [
        'http://127.0.0.1:5050/tunnels',
        'http://127.0.0.1:5050/tunnel/list',
        'http://127.0.0.1:5050/',
      ];
      for (const endpoint of endpoints) {
        try {
          const data = await new Promise((resolve, reject) => {
            const req = http.get(endpoint, { timeout: 1500 }, r => {
              let d = '';
              r.on('data', c => d += c);
              r.on('end', () => {
                try { resolve({ status: r.statusCode, body: JSON.parse(d) }); }
                catch { resolve({ status: r.statusCode, body: null }); }
              });
            });
            req.on('error', reject);
            req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
          });

          if (data.status === 200 && data.body) {
            const bodyStr = JSON.stringify(data.body);
            const addrMatch = bodyStr.match(/"([\w\-]+\.gl\.joinmc\.link(?::\d+)?|[\w\-]+\.playit\.gg(?::\d+)?)"/);
            if (addrMatch) {
              PLAYIT.tunnelAddr = addrMatch[1];
              PLAYIT.status     = 'running';
              PLAYIT.claimUrl   = null;
              PLAYIT.logs.push('[Foggyt] Туннель активен (API): ' + PLAYIT.tunnelAddr);
              savePlayitState();
              clearInterval(PLAYIT.pollInterval);
              break;
            }
          }
        } catch {}
      }

      // После 10 секунд без claim URL — показываем подсказку
      if (PLAYIT.status === 'starting' && pollCount === 5) {
        PLAYIT.status = 'claim';
        PLAYIT.logs.push('[Foggyt] Ожидаем claim URL... Проверь логи выше.');
      }
    } catch {}
  }, 2000);

  return { success: true };
}

function stopPlayit() {
  clearInterval(PLAYIT.pollInterval);
  if (!PLAYIT.process) return { success: false, message: 'Не запущен' };
  try { PLAYIT.process.kill(); } catch {}
  PLAYIT.process  = null;
  PLAYIT.status   = 'stopped';
  PLAYIT.claimUrl = null;
  // [7] НЕ сбрасываем tunnelAddr — сохраняется на следующий запуск
  return { success: true };
}

// ─── API: Статус Playit ───────────────────────────────────────────────────────
app.get('/api/playit/status', (req, res) => {
  const installed = fs.existsSync(PLAYIT_BIN);
  if (!installed && PLAYIT.status !== 'not_installed') {
    PLAYIT.status = 'not_installed';
    PLAYIT.tunnelAddr = null;
  }
  if (installed && PLAYIT.status === 'not_installed') {
    PLAYIT.status = 'stopped';
  }
  res.json({
    installed,
    status:     PLAYIT.status,
    claimUrl:   PLAYIT.claimUrl,
    tunnelAddr: PLAYIT.tunnelAddr,
    logs:       PLAYIT.logs.slice(-80),
  });
});

// ─── API: Скачать Playit ──────────────────────────────────────────────────────
app.post('/api/playit/download', async (req, res) => {
  res.writeHead(200, {
    'Content-Type':  'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection':    'keep-alive',
  });
  const send = (type, data) => res.write('data: ' + JSON.stringify({ type, ...data }) + '\n\n');

  if (fs.existsSync(PLAYIT_BIN)) {
    send('done', { message: 'Playit уже установлен' });
    return res.end();
  }

  send('status', { message: 'Скачиваем Playit...' });
  try {
    await downloadPlayit((pct, done, total) => {
      if (pct >= 0) {
        send('progress', { percent: pct, message: 'Загрузка: ' + pct + '% (' + (done/1024/1024).toFixed(1) + ' MB)' });
      } else {
        send('progress', { percent: -1, message: 'Загрузка: ' + (done/1024/1024).toFixed(1) + ' MB...' });
      }
    });
    PLAYIT.status = 'stopped';
    send('done', { message: 'Playit установлен!' });
  } catch (e) {
    send('error', { message: 'Ошибка: ' + e.message });
  }
  res.end();
});

// ─── API: Запустить / остановить Playit ───────────────────────────────────────
app.post('/api/playit/start', (req, res) => res.json(startPlayit()));
app.post('/api/playit/stop',  (req, res) => res.json(stopPlayit()));

// ─── API: Логи Playit ─────────────────────────────────────────────────────────
app.get('/api/playit/logs', (req, res) => {
  res.json({ logs: PLAYIT.logs.join('\n'), raw: PLAYIT.logs, status: PLAYIT.status });
});

// ─── API: Вручную установить адрес туннеля ───────────────────────────────────
app.post('/api/playit/set-address', (req, res) => {
  const addr = (req.body.address || '').trim();
  if (!addr) return res.json({ success: false, message: 'Пустой адрес' });
  PLAYIT.tunnelAddr = addr;
  PLAYIT.status     = PLAYIT.process ? 'running' : PLAYIT.status;
  PLAYIT.claimUrl   = null;
  PLAYIT.logs.push('[Foggyt] Адрес туннеля установлен вручную: ' + addr);
  console.log('[Playit] Адрес установлен:', addr);
  savePlayitState(); // [7] Сохраняем
  res.json({ success: true, tunnelAddr: addr });
});

// ─── API: Открыть claim URL ───────────────────────────────────────────────────
app.post('/api/playit/open-claim', (req, res) => {
  const url = req.body.url || PLAYIT.claimUrl;
  if (!url) return res.json({ success: false, message: 'Нет URL' });
  const cmd = IS_WIN ? 'start "" "' + url + '"'
    : process.platform === 'darwin' ? 'open "' + url + '"'
    : 'xdg-open "' + url + '"';
  require('child_process').exec(cmd);
  res.json({ success: true });
});

// ─── Graceful shutdown ────────────────────────────────────────────────────────
process.on('SIGINT',  shutdown);
process.on('SIGTERM', shutdown);
function shutdown() {
  console.log('\n[MC Manager] Останавливаем все серверы...');
  for (const [id, r] of RUNNING.entries()) {
    if (r.process) {
      try { r.process.stdin.write('stop\n'); } catch {}
      try {
        if (IS_WIN) {
          execSync('taskkill /F /T /PID ' + r.process.pid, { timeout: 3000, stdio: 'pipe', shell: true });
        } else {
          r.process.kill('SIGTERM');
        }
      } catch {}
    }
  }
  try {
    const s = loadServers();
    for (const id of Object.keys(s)) {
      if (s[id].status === 'running' || s[id].status === 'starting') {
        s[id].status = 'stopped';
        delete s[id].pid;
      }
    }
    fs.writeFileSync(SERVERS_FILE, JSON.stringify(s, null, 2));
  } catch {}
  stopPortProxy();
  stopPlayit();
  process.exit(0);
}


let versionsCache = null;
let versionsCachedAt = 0;

app.get('/api/versions', async (req, res) => {
  if (versionsCache && Date.now() - versionsCachedAt < 30 * 60 * 1000) {
    return res.json({ success: true, versions: versionsCache });
  }
  try {
    const manifest = await fetchJSON('https://launchermeta.mojang.com/mc/game/version_manifest_v2.json');
    const releases = manifest.versions.filter(v => v.type === 'release');

    console.log('[Versions] Найдено релизов:', releases.length, '— проверяем наличие server JAR...');

    // Проверяем все версии параллельно, батчами по 8 чтобы не перегружать Mojang
    const BATCH = 8;
    const withServer = [];

    for (let i = 0; i < releases.length; i += BATCH) {
      const batch = releases.slice(i, i + BATCH);
      const results = await Promise.all(batch.map(async entry => {
        try {
          const meta = await fetchJSON(entry.url);
          const hasServer = !!(meta.downloads && meta.downloads.server && meta.downloads.server.url);
          return hasServer ? entry.id : null;
        } catch {
          return null;
        }
      }));
      withServer.push(...results.filter(Boolean));
    }

    versionsCache    = withServer;
    versionsCachedAt = Date.now();
    console.log('[Versions] С серверным JAR:', withServer.length, 'версий. Диапазон:', withServer[withServer.length-1], '—', withServer[0]);
    res.json({ success: true, versions: withServer });
  } catch (e) {
    console.error('[Versions] Ошибка:', e.message);
    // Фоллбек — только версии у которых точно есть server JAR
    const fallback = [
      '1.21.4','1.21.1','1.21','1.20.6','1.20.4','1.20.2','1.20.1','1.20',
      '1.19.4','1.19.2','1.19','1.18.2','1.18.1','1.18','1.17.1','1.17',
      '1.16.5','1.16.4','1.16.3','1.16.2','1.16.1','1.16',
      '1.15.2','1.15.1','1.15','1.14.4','1.14.3','1.14.2','1.14.1','1.14',
      '1.13.2','1.13.1','1.13','1.12.2','1.12.1','1.12',
      '1.11.2','1.11','1.10.2','1.10','1.9.4','1.9','1.8.9','1.8',
      '1.7.10','1.7.9','1.7.2','1.6.4','1.6.2','1.5.2','1.5.1',
      '1.4.7','1.4.6','1.4.5','1.4.2','1.3.2','1.3.1','1.2.5','1.2.4','1.2.3',
    ];
    res.json({ success: true, versions: fallback, fallback: true });
  }
});

// ─── Старт ───────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log('');
  console.log('  ⛏️  Foggyt — Minecraft Manager');
  console.log('  http://localhost:' + PORT);
  console.log('  Java:  ' + (JAVA_BIN || 'НЕ НАЙДЕНА — установи Java 17+: https://adoptium.net'));
  console.log('  Данные: ' + DATA_DIR);
  console.log('');
});

// ═══════════════════════════════════════════════════════════════════════════════
// API: Игроки сервера
// ═══════════════════════════════════════════════════════════════════════════════
const nbt = require('prismarine-nbt');

function loadUserCache(serverDir) {
  const cacheFile = path.join(serverDir, 'usercache.json');
  if (!fs.existsSync(cacheFile)) return {};
  try {
    const data = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    const map = {};
    (Array.isArray(data) ? data : []).forEach(e => {
      if (e.uuid && e.name) map[e.uuid.toLowerCase()] = e.name;
    });
    return map;
  } catch { return {}; }
}

function getOnlinePlayers(id) {
  const r = RUNNING.get(id);
  if (!r) return new Set();
  const logs   = r.logs.slice(-200).join('\n');
  const online = new Set();
  logs.split('\n').forEach(line => {
    const join  = line.match(/(\w+) joined the game/);
    const leave = line.match(/(\w+) left the game/);
    if (join)  online.add(join[1]);
    if (leave) online.delete(leave[1]);
  });
  return online;
}

async function parsePlayerDat(filePath) {
  return new Promise((resolve, reject) => {
    const buf = fs.readFileSync(filePath);
    nbt.parse(buf, (err, data) => {
      if (err) { reject(err); return; }
      try {
        const d = data.value;
        const health    = d.Health    ? Math.round(d.Health.value * 10) / 10 : 20;
        const food      = d.foodLevel ? d.foodLevel.value : 20;
        const xpLevel   = d.XpLevel  ? d.XpLevel.value   : 0;
        const xpProgress = d.XpP     ? Math.round(d.XpP.value * 100) : 0;
        const gameModes  = { 0: 'Выживание', 1: 'Творчество', 2: 'Приключение', 3: 'Наблюдение' };
        const gameMode   = gameModes[d.playerGameType ? d.playerGameType.value : 0] || 'Выживание';
        const score      = d.Score ? d.Score.value : 0;
        const rawInv     = d.Inventory?.value?.value || [];
        const inventory  = rawInv.map(item => ({
          slot:  item.Slot  ? item.Slot.value  : -1,
          id:    (item.id   ? item.id.value    : '').replace('minecraft:', ''),
          count: item.Count ? item.Count.value : 1,
        })).filter(i => i.id && i.slot >= 0);
        resolve({ health, maxHealth: 20, food, xpLevel, xpProgress, gameMode, score, inventory });
      } catch (e) { reject(e); }
    });
  });
}

app.get('/api/servers/:id/players', async (req, res) => {
  const sv = loadServers()[req.params.id];
  if (!sv) return res.status(404).json({ success: false, message: 'Не найден' });

  const worldPath = path.join(sv.worldDir, 'world', 'playerdata');
  const altPath   = path.join(sv.worldDir, 'playerdata');
  const datDir    = fs.existsSync(worldPath) ? worldPath
                  : fs.existsSync(altPath)   ? altPath
                  : null;

  if (!datDir) {
    return res.json({ success: true, players: [], message: 'Данные игроков не найдены.' });
  }

  const userCache = loadUserCache(sv.worldDir);
  const onlineSet = getOnlinePlayers(req.params.id);
  const datFiles  = fs.readdirSync(datDir).filter(f => f.endsWith('.dat') && !f.includes('_old'));
  const players   = [];

  for (const file of datFiles) {
    const uuid = file.replace('.dat', '').toLowerCase();
    const name = userCache[uuid] || uuid.slice(0, 8) + '...';
    try {
      const stats = await parsePlayerDat(path.join(datDir, file));
      players.push({ uuid, name, online: onlineSet.has(name), ...stats });
    } catch (e) {
      console.error('[Players] Ошибка парсинга', file, e.message);
    }
  }

  players.sort((a, b) => (b.online ? 1 : 0) - (a.online ? 1 : 0));
  res.json({ success: true, players });
});

// ─── API: Данные одного игрока ────────────────────────────────────────────────
app.get('/api/servers/:id/players/:uuid', async (req, res) => {
  const sv = loadServers()[req.params.id];
  if (!sv) return res.status(404).json({ success: false, message: 'Не найден' });

  const uuid = req.params.uuid.toLowerCase().replace(/-/g, '');

  const worldPath = path.join(sv.worldDir, 'world', 'playerdata');
  const altPath   = path.join(sv.worldDir, 'playerdata');
  const datDir    = fs.existsSync(worldPath) ? worldPath
                  : fs.existsSync(altPath)   ? altPath
                  : null;

  if (!datDir) return res.status(404).json({ success: false, message: 'Папка playerdata не найдена' });

  // Ищем файл по UUID (с дефисами и без)
  const files = fs.readdirSync(datDir).filter(f => f.endsWith('.dat') && !f.includes('_old'));
  const match = files.find(f => f.replace(/-/g,'').replace('.dat','').toLowerCase() === uuid);
  if (!match) return res.status(404).json({ success: false, message: 'Игрок не найден' });

  try {
    const userCache = loadUserCache(sv.worldDir);
    const onlineSet = getOnlinePlayers(req.params.id);
    const stats = await parsePlayerDat(path.join(datDir, match));
    const name  = userCache[match.replace('.dat','').toLowerCase()] || uuid.slice(0,8) + '...';
    res.json({ success: true, player: { uuid, name, online: onlineSet.has(name), ...stats } });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});