const fs = require('fs');
const path = require('path');

const BOT_TOKEN = process.env.BOT_TOKEN;
const CHAT_ID = process.env.CHAT_ID;

const START_HOUR_IST = 6;  // 6:00 AM IST
const END_HOUR_IST = 22;   // 10:00 PM IST
const KLINE_INTERVAL = '30m';
const KLINE_LIMIT = 260;
const BATCH_CONCURRENCY = 8;
const SEEN_FILE = path.join(__dirname, 'seen_signals.json');

const FAPI_ENDPOINTS = [
  'https://fapi.binance.com',
  'https://fapi1.binance.com',
  'https://fapi2.binance.com',
  'https://fapi3.binance.com',
];

let activeEndpoint = FAPI_ENDPOINTS[0];

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function getIstTimeParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);

  return {
    hour: Number(parts.find(p => p.type === 'hour')?.value ?? 0),
    minute: Number(parts.find(p => p.type === 'minute')?.value ?? 0),
  };
}

function isWithinAlertWindowIST(date = new Date()) {
  const { hour, minute } = getIstTimeParts(date);
  const mins = hour * 60 + minute;
  return mins >= START_HOUR_IST * 60 && mins <= END_HOUR_IST * 60;
}

function loadSeen() {
  try {
    if (!fs.existsSync(SEEN_FILE)) return new Set();
    const raw = fs.readFileSync(SEEN_FILE, 'utf8').trim();
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return new Set(Array.isArray(arr) ? arr : []);
  } catch (_) {
    return new Set();
  }
}

function saveSeen(set) {
  try {
    fs.writeFileSync(SEEN_FILE, JSON.stringify(Array.from(set).slice(-5000), null, 2));
  } catch (err) {
    console.error('Save error:', err.message);
  }
}

async function fetchBinance(urlPath, timeoutMs = 10000, retries = 2) {
  const bases = [activeEndpoint, ...FAPI_ENDPOINTS.filter(b => b !== activeEndpoint)];
  let lastErr = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    for (const base of bases) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetch(`${base}${urlPath}`, {
          signal: ctrl.signal,
          headers: { 'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0' },
        });
        clearTimeout(timer);
        const text = await res.text();
        console.log(`[DEBUG] ${base}${urlPath} -> HTTP ${res.status}, len=${text.length}, body=${JSON.stringify(text.slice(0, 150))}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (!text || !text.trim()) throw new Error('Empty response body');
        const data = JSON.parse(text);
        activeEndpoint = base;
        return data;
      } catch (err) {
        clearTimeout(timer);
        console.log(`[DEBUG ERR] ${base}${urlPath} -> ${err.message}`);
        lastErr = err;
      }
    }
    if (attempt < retries) {
      await sleep(800 * (attempt + 1));
    }
  }
  throw lastErr || new Error('Binance FAPI unreachable');
}

async function getSymbols() {
  const info = await fetchBinance('/fapi/v1/exchangeInfo', 12000, 2);
  if (!info || !Array.isArray(info.symbols)) {
    throw new Error('Invalid exchangeInfo payload');
  }
  return Array.from(
    new Set(
      info.symbols
        .filter(s => s.contractType === 'PERPETUAL' && s.quoteAsset === 'USDT' && s.status === 'TRADING')
        .map(s => s.symbol)
    )
  ).sort();
}

async function getKlines(symbol) {
  const raw = await fetchBinance(
    `/fapi/v1/klines?symbol=${encodeURIComponent(symbol)}&interval=${KLINE_INTERVAL}&limit=${KLINE_LIMIT}`,
    10000,
    2
  );
  if (!Array.isArray(raw)) return [];
  return raw.map(k => ({
    openTime: Number(k[0]),
    open: parseFloat(k[1]),
    close: parseFloat(k[4]),
  }));
}

function calcEMA(values, period) {
  const ema = new Array(values.length).fill(NaN);
  if (values.length < period) return ema;
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  ema[period - 1] = sum / period;
  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i++) {
    ema[i] = values[i] * k + ema[i - 1] * (1 - k);
  }
  return ema;
}

function computeMacdAndDots(candles) {
  const closes = candles.map(c => c.close);
  const emaFast = calcEMA(closes, 12);
  const emaSlow = calcEMA(closes, 26);

  const macdLine = closes.map((_, i) =>
    Number.isFinite(emaFast[i]) && Number.isFinite(emaSlow[i]) ? emaFast[i] - emaSlow[i] : NaN
  );

  const signalLine = new Array(closes.length).fill(NaN);
  for (let i = 33; i < closes.length; i++) {
    let s = 0;
    for (let j = 0; j < 9; j++) s += macdLine[i - j];
    signalLine[i] = s / 9;
  }

  const closedCount = Math.max(0, candles.length - 1);
  const points = [];
  for (let i = 0; i < closedCount; i++) {
    const c = candles[i];
    const ok = Number.isFinite(macdLine[i]) && Number.isFinite(signalLine[i]);
    points.push({
      index: i,
      time: c.openTime,
      macd: ok ? macdLine[i] : 0,
      wave: ok ? signalLine[i] : 0,
      isValid: ok,
      aboveZero: ok ? signalLine[i] > 0 : false,
      candleColor: c.close >= c.open ? 'green' : 'red',
    });
  }

  const dots = [];
  for (let i = 34; i < points.length; i++) {
    const curr = points[i];
    const prev = points[i - 1];
    if (!curr.isValid || !prev.isValid) continue;

    const bullCross = prev.macd <= prev.wave && curr.macd > curr.wave;
    const bearCross = prev.macd >= prev.wave && curr.macd < curr.wave;

    if (bullCross || bearCross) {
      dots.push({
        pointIndex: i,
        color: curr.macd >= curr.wave ? 'green' : 'red',
        aboveZero: curr.wave > 0,
        time: curr.time,
        candleColor: curr.candleColor,
      });
    }
  }

  return { points, dots };
}

function findSignals(symbol, candles) {
  const matches = [];
  if (!candles || candles.length < 60) return matches;

  const { points, dots } = computeMacdAndDots(candles);
  if (dots.length < 5) return matches;

  const lastPrice = candles[candles.length - 1].close;

  for (let i = 0; i <= dots.length - 5; i++) {
    const d0 = dots[i];
    const d1 = dots[i + 1];
    const d2 = dots[i + 2];
    const d3 = dots[i + 3];
    const d4 = dots[i + 4];

    const idx1 = d1.pointIndex;
    const idx3 = d3.pointIndex;
    const idx4 = d4.pointIndex;
    if (idx1 + 1 >= points.length || idx3 + 1 >= points.length || idx4 + 1 >= points.length) {
      continue;
    }

    const buyValid =
      d0.color === 'green' && !d0.aboveZero && d0.candleColor === 'green' &&
      d1.color === 'red' && d1.aboveZero && d1.candleColor === 'red' && points[idx1 + 1].candleColor === 'green' &&
      d2.color === 'green' && d2.aboveZero && d2.candleColor === 'green' &&
      d3.color === 'red' && d3.aboveZero && d3.candleColor === 'red' && points[idx3 + 1].candleColor === 'red' &&
      d4.color === 'green' && !d4.aboveZero && d4.candleColor === 'green' && points[idx4 + 1].candleColor === 'red';

    if (buyValid) {
      const sigTime = points[idx4 + 1].time;
      matches.push({
        id: `${symbol}_BUY_${sigTime}`,
        symbol,
        side: 'BUY SIDE',
        signalTime: sigTime,
        price: lastPrice,
        seq: 'G<0 -> R>0[+G] -> G>0 -> R>0[+R] -> G<0[+R]',
      });
    }

    const sellValid =
      d0.color === 'red' && d0.aboveZero && d0.candleColor === 'red' &&
      d1.color === 'green' && !d1.aboveZero && d1.candleColor === 'green' && points[idx1 + 1].candleColor === 'red' &&
      d2.color === 'red' && !d2.aboveZero && d2.candleColor === 'red' &&
      d3.color === 'green' && !d3.aboveZero && d3.candleColor === 'green' && points[idx3 + 1].candleColor === 'green' &&
      d4.color === 'red' && d4.aboveZero && d4.candleColor === 'red' && points[idx4 + 1].candleColor === 'green';

    if (sellValid) {
      const sigTime = points[idx4 + 1].time;
      matches.push({
        id: `${symbol}_SELL_${sigTime}`,
        symbol,
        side: 'SELL SIDE',
        signalTime: sigTime,
        price: lastPrice,
        seq: 'R>0 -> G<0[+R] -> R<0 -> G<0[+G] -> R>0[+G]',
      });
    }
  }

  return matches;
}

async function sendTelegram(text) {
  if (!BOT_TOKEN || !CHAT_ID) {
    throw new Error('BOT_TOKEN or CHAT_ID missing');
  }
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: CHAT_ID,
      text,
      disable_web_page_preview: true,
    }),
  });
  if (!res.ok) {
    throw new Error(`Telegram HTTP ${res.status}: ${await res.text()}`);
  }
}

async function main() {
  if (!isWithinAlertWindowIST()) {
    console.log('Outside 6:00 AM – 10:00 PM IST window. Exiting cleanly.');
    return;
  }

  const seen = loadSeen();
  const symbols = await getSymbols();
  const allFound = [];

  for (let i = 0; i < symbols.length; i += BATCH_CONCURRENCY) {
    const batch = symbols.slice(i, i + BATCH_CONCURRENCY);
    await Promise.all(
      batch.map(async sym => {
        try {
          const candles = await getKlines(sym);
          allFound.push(...findSignals(sym, candles));
        } catch (_) {}
      })
    );
    await sleep(150);
  }

  const recentCutoff = Date.now() - 2 * 60 * 60 * 1000;
  const fresh = allFound
    .filter(s => !seen.has(s.id))
    .sort((a, b) => a.signalTime - b.signalTime);

  let sent = 0;
  for (const sig of fresh) {
    seen.add(sig.id);
    if (sig.signalTime >= recentCutoff && isWithinAlertWindowIST(new Date(sig.signalTime))) {
      const istTime = new Date(sig.signalTime).toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        month: 'short',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
      await sendTelegram(
        `🚨 CM_MacD_Ult_MTF 30m (${sig.side})\nCoin: ${sig.symbol}\nPrice: ${sig.price}\nTime (IST): ${istTime}\nPattern: ${sig.seq}`
      );
      sent += 1;
      await sleep(250);
    }
  }

  saveSeen(seen);
  console.log(`Checked ${symbols.length} perpetuals. New alerts sent: ${sent}`);
}

main().catch(err => {
  console.error('Fatal error:', err.message);
  process.exit(1);
});
