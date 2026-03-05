const express = require('express');
const path = require('path');
const https = require('https');
const http = require('http');
const { HttpsProxyAgent } = require('https-proxy-agent');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

let proxies = [];
let isRunning = false;
let stats = { completed: 0, failed: 0, total: 0 };
let logs = [];

function addLog(msg) {
  const time = new Date().toLocaleTimeString('ar-EG');
  logs.push(`[${time}] ${msg}`);
  if (logs.length > 200) logs.shift();
  console.log(msg);
}

async function loadProxies(url) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        const lines = data.trim().split('\n').filter(l => l.trim());
        const list = lines.map(line => {
          const parts = line.trim().split(':');
          if (parts.length >= 4) {
            return `http://${parts[2]}:${parts[3]}@${parts[0]}:${parts[1]}`;
          }
          if (line.startsWith('http')) return line.trim();
          return null;
        }).filter(Boolean);
        resolve(list);
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => { req.destroy(); reject(new Error('Proxy load timeout')); });
  });
}

async function doVote(voteId, answerId, proxyUrl) {
  const agent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;

  const { token, cookieStr } = await new Promise((resolve, reject) => {
    const options = {
      hostname: 'www.radionrjfm.com',
      path: `/vote/${voteId}`,
      method: 'GET',
      agent,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'ar,en-US;q=0.7,en;q=0.3',
        'Connection': 'keep-alive',
      }
    };

    const req = https.request(options, (res) => {
      let body = '';
      const rawCookies = res.headers['set-cookie'] || [];
      const cookieStr = rawCookies.map(c => c.split(';')[0]).join('; ');
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        const tokenMatch = body.match(/name="_token"[^>]*value="([^"]+)"/);
        if (!tokenMatch) return reject(new Error('No CSRF token'));
        resolve({ token: tokenMatch[1], cookieStr });
      });
    });
    req.on('error', reject);
    req.setTimeout(20000, () => { req.destroy(); reject(new Error('GET timeout')); });
    req.end();
  });

  const postData = `_token=${encodeURIComponent(token)}&gidvnrj=${voteId}&answers%5B${answerId}%5D=1`;

  return new Promise((resolve, reject) => {
    const options = {
      hostname: 'www.radionrjfm.com',
      path: '/pvote',
      method: 'POST',
      agent,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(postData),
        'Referer': `https://www.radionrjfm.com/vote/${voteId}`,
        'Origin': 'https://www.radionrjfm.com',
        'Cookie': cookieStr,
        'Connection': 'keep-alive',
      }
    };

    const req = https.request(options, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        if (body.toLowerCase().includes('you have been blocked')) {
          reject(new Error('BLOCKED'));
        } else {
          resolve(res.statusCode);
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(20000, () => { req.destroy(); reject(new Error('POST timeout')); });
    req.write(postData);
    req.end();
  });
}

async function runWorker(workerId, voteId, answerId, proxies, delayMs) {
  let proxyIndex = workerId % Math.max(proxies.length, 1);

  while (isRunning && (stats.completed + stats.failed) < stats.total) {
    const proxy = proxies.length > 0 ? proxies[proxyIndex % proxies.length] : null;
    proxyIndex++;

    try {
      const status = await doVote(voteId, answerId, proxy);
      stats.completed++;
      const proxyHost = proxy ? proxy.split('@')[1] : 'direct';
      addLog(`Worker ${workerId} | Vote #${stats.completed} OK (${status}) | ${proxyHost}`);
    } catch (err) {
      stats.failed++;
      addLog(`Worker ${workerId} | FAIL: ${err.message}`);
    }

    if (delayMs > 0) {
      await new Promise(r => setTimeout(r, delayMs + Math.random() * 500));
    }
  }
}

app.get('/api/status', (req, res) => {
  res.json({ running: isRunning, ...stats, proxies: proxies.length, logs: logs.slice(-50) });
});

app.post('/api/start', async (req, res) => {
  if (isRunning) return res.json({ error: 'Already running' });

  const {
    votes = 1000,
    concurrency = 50,
    delayMs = 500,
    proxyUrl = '',
    voteId = '19',
    answerId = '413'
  } = req.body;

  stats = { completed: 0, failed: 0, total: parseInt(votes) };
  logs = [];
  isRunning = true;

  if (proxyUrl) {
    try {
      addLog('Loading proxies...');
      proxies = await loadProxies(proxyUrl);
      addLog(`Loaded ${proxies.length} proxies`);
    } catch (e) {
      addLog(`Proxy load failed: ${e.message}`);
      proxies = [];
    }
  }

  const workers = [];
  for (let i = 0; i < parseInt(concurrency); i++) {
    workers.push(runWorker(i, voteId, answerId, proxies, parseInt(delayMs)));
  }

  Promise.all(workers).then(() => {
    isRunning = false;
    addLog(`DONE! ${stats.completed}/${stats.total} votes completed, ${stats.failed} failed`);
  });

  res.json({ started: true, workers: concurrency, total: votes, proxies: proxies.length });
});

app.post('/api/stop', (req, res) => {
  isRunning = false;
  addLog('Stopped by user');
  res.json({ stopped: true });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`[Server] Running on port ${PORT}`));
