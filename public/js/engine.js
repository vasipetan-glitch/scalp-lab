// Paper-trading engine. Deterministic: it only reacts to completed bars, so the live demo and the
// backtest run exactly the same code. Live feeds 1-minute bars, the backtest feeds 5-minute bars.
(function (SL) {
  'use strict';

  const WARMUP = 250;   // 5-min bars of history needed before any trade (EMA200 etc.)
  const KEEP = 3000;    // 5-min bars kept in memory per symbol

  // maxHoldMin 0 = no time limit (trades run until TP/SL; everything is closed at 16:55 New York)
  // pausedCharts: charts that open no new trades (open trades there still run to SL/TP)
  SL.defaultSettings = () => ({ riskPct: 1, mode: 'auto', paused: false, pausedCharts: [], dailyLossPct: 5, maxTradesPerDay: 12, custom: {}, maxHoldMin: 0, newsFilter: true });

  // ---------- news filter ----------
  // High-impact events that move each market; no new trades from 30 min before to 15 min after.
  SL.NEWS_CCY = { EURUSD: ['USD', 'EUR'], GBPUSD: ['USD', 'GBP'], USDJPY: ['USD', 'JPY'], GBPJPY: ['GBP', 'JPY'], XAUUSD: ['USD'], NAS100: ['USD'] };
  SL.NEWS_BEFORE = 1800; SL.NEWS_AFTER = 900;
  SL.parseNews = (arr) => (Array.isArray(arr) ? arr : [])
    .filter((e) => e.impact === 'High' && ['USD', 'EUR', 'GBP', 'JPY'].includes(e.country))
    .map((e) => ({ t: Math.floor(Date.parse(e.date) / 1000), c: e.country, title: String(e.title || '') }))
    .filter((e) => isFinite(e.t));
  SL.mergeNews = (old, add, now) => {
    const m = new Map();
    for (const e of (old || []).concat(add || [])) m.set(e.t + '|' + e.title, e);
    return [...m.values()].filter((e) => e.t > now - 200 * 86400).sort((a, b) => a.t - b.t);
  };
  SL.newsBlock = (news, sym, t) => {
    if (!news || !news.length) return null;
    const cc = SL.NEWS_CCY[sym];
    for (const e of news) if (t >= e.t - SL.NEWS_BEFORE && t <= e.t + SL.NEWS_AFTER && cc.includes(e.c)) return e;
    return null;
  };

  SL.newAccount = (start = 100) => ({
    version: 1, createdAt: SL.nowSec(), startBalance: start, balance: start,
    open: [], closed: [], log: [], nextId: 1, settings: SL.defaultSettings(),
    lastT: {}, pending: {}, cooldown: {},
  });

  class Engine {
    // opts: { state, baseSec, active(sym) -> [{ strat, p (settings), label, pr (priority) }], onEvent(evt), live }
    constructor(opts) {
      this.st = opts.state;
      this.baseSec = opts.baseSec;
      this.active = opts.active || (() => []);
      this.onEvent = opts.onEvent || (() => {});
      this.live = !!opts.live;
      this.lateAfter = opts.lateAfter || 1200; // seconds after which a processed trade counts as "late"
      this.S = {};
      for (const sym of SL.SYMBOLS) this.S[sym] = { bars: [], ind: new SL.IndicatorSet(), cur: null };
      for (const k of ['pending', 'cooldown', 'lastT']) if (!this.st[k]) this.st[k] = {};
    }

    // Feed historical 5-min bars to warm up indicators (never trades)
    warmup(sym, bars5m) { for (const b of bars5m) this._push5m(sym, b); }

    // Rebuild the forming 5-min candle from 1-min bars that were already processed before a restart
    aggregateOnly(sym, bar) { this._agg(sym, bar, Math.floor(bar.t / 300) * 300); }

    processBar(sym, bar) {
      const S = this.S[sym], st = this.st;
      const bucket = Math.floor(bar.t / 300) * 300;
      if (S.cur && S.cur.t !== bucket) { this._close5m(sym, S.cur); S.cur = null; }
      const pend = st.pending[sym];
      if (pend) { delete st.pending[sym]; if (!this._blocked(sym)) this._open(sym, pend, bar.o, bar.t); }
      this._manage(sym, bar);
      this._agg(sym, bar, bucket);
      if (bar.t + this.baseSec >= bucket + 300) { this._close5m(sym, S.cur); S.cur = null; }
      st.lastT[sym] = bar.t;
    }

    _agg(sym, bar, bucket) {
      const S = this.S[sym];
      if (!S.cur || S.cur.t !== bucket) S.cur = { t: bucket, o: bar.o, h: bar.h, l: bar.l, c: bar.c };
      else { S.cur.h = Math.max(S.cur.h, bar.h); S.cur.l = Math.min(S.cur.l, bar.l); S.cur.c = bar.c; }
    }

    _push5m(sym, bar) {
      const S = this.S[sym];
      S.bars.push(bar); S.ind.push(bar);
      if (S.bars.length > KEEP + 500) { S.bars.splice(0, 500); S.ind.trim(500); }
    }

    _close5m(sym, b) {
      this._push5m(sym, b);
      const S = this.S[sym];
      if (S.bars.length < WARMUP || !this._canTrade(sym, b.t + 300)) return;
      const ctx = {
        sym, inst: SL.INSTRUMENTS[sym], bars: S.bars, ind: S.ind, i: S.bars.length - 1,
        tradedToday: (id, date, tz) => this._tradedToday(sym, id, date, tz),
      };
      let best = null, bestPr = -Infinity;
      for (const a of this.active(sym)) {
        const strat = SL.STRAT[a.strat];
        if (!strat || !strat.symbols.includes(sym)) continue;
        ctx.p = a.p || {}; // this chart's tuned settings for the strategy
        let sig = null;
        try { sig = strat.evaluate(ctx); } catch (e) { console.error(strat.id, e); }
        if (!sig || !(sig.slDist > 0) || !(sig.tpDist > 0)) continue;
        const pr = a.pr || 0;
        if (pr > bestPr) { bestPr = pr; best = { ...sig, strat: strat.id, variant: a.label || '', be: (a.p && a.p.be) || 0, lock: (a.p && a.p.lock) || 0, halfTP: (a.p && a.p.halfTP) || 0, maxHoldMin: strat.maxHoldMin || 0, sigT: b.t + 300 }; }
      }
      if (best) this.st.pending[sym] = best;
    }

    // Day statistics for the user's local day containing t
    dayStats(t) {
      const day = SL.localDate(t);
      let pnl = 0, n = 0;
      for (let k = this.st.closed.length - 1; k >= 0; k--) {
        const tr = this.st.closed[k];
        if (tr.closeT < t - 3 * 86400) break;
        if (SL.localDate(tr.closeT) === day) pnl += tr.pnl;
        if (SL.localDate(tr.openT) === day) n++;
      }
      for (const p of this.st.open) if (SL.localDate(p.openT) === day) n++;
      return { pnl, n };
    }

    // Trading paused for everything, or for this chart only
    _blocked(sym) {
      const set = this.st.settings;
      return !!set.paused || (set.pausedCharts || []).includes(sym);
    }

    _canTrade(sym, t) {
      const st = this.st, set = st.settings;
      if (this._blocked(sym) || st.pending[sym] || st.open.some((p) => p.sym === sym)) return false;
      if (set.maxOpen > 0 && st.open.length + Object.keys(st.pending).length >= set.maxOpen) return false; // optional cap on open trades
      if (st.cooldown[sym] && t < st.cooldown[sym]) return false;
      const z = SL.zoned(t, SL.NY);
      // Weekend, Friday close, and 15:55-18:15 New York: with a 60-min limit every trade is closed
      // before the 17:00 session end / rollover (wide spreads, settlement prints, futures halt)
      if (z.dow === 6 || (z.dow === 0 && z.min < 1095) || (z.dow === 5 && z.min >= 945)) return false;
      if (z.min >= 955 && z.min < 1095) return false;
      if (set.newsFilter !== false && SL.newsBlock(st.news, sym, t)) return false;
      const d = this.dayStats(t);
      if (d.pnl <= -(set.dailyLossPct / 100) * (st.balance - d.pnl)) return false;
      if (d.n >= set.maxTradesPerDay) return false;
      return true;
    }

    _tradedToday(sym, id, date, tz) {
      const st = this.st;
      if (st.open.some((p) => p.sym === sym && p.strat === id && SL.zoned(p.openT, tz).date === date)) return true;
      for (let k = st.closed.length - 1; k >= 0 && k >= st.closed.length - 60; k--) { // recent trades only
        const tr = st.closed[k];
        if (tr.sym === sym && tr.strat === id && SL.zoned(tr.openT, tz).date === date) return true;
      }
      return false;
    }

    _open(sym, sig, mid, t) {
      const st = this.st, inst = SL.INSTRUMENTS[sym], side = sig.side;
      const entry = mid + side * inst.spread / 2;
      const risk = st.balance * st.settings.riskPct / 100;
      if (!(risk > 0)) return;
      const qUsd = this._qUsd(sym, entry); // dollars per 1.0 price move per unit (1 for dollar-quoted markets)
      const units = risk / (sig.slDist * qUsd);
      const margin = units * entry * qUsd / inst.leverage;
      const used = st.open.reduce((a, p) => a + p.margin, 0);
      const label = `${inst.label} ${side > 0 ? 'BUY' : 'SELL'} (${SL.STRAT[sig.strat].short})`;
      if (margin > st.balance - used) {
        this._event({ type: 'skip', t, sym, msg: `Skipped ${label}: not enough free margin (needs $${margin.toFixed(2)})` });
        return;
      }
      const lots = units / inst.lotUnits;
      const caps = [sig.maxHoldMin, st.settings.maxHoldMin].filter((x) => x > 0);
      const hold = caps.length ? Math.min(...caps) : 0; // 0 = no time limit
      const pos = {
        id: st.nextId++, sym, strat: sig.strat, variant: sig.variant || '', side, openT: t, entry, qUsd,
        sl: entry - side * sig.slDist, sl0: entry - side * sig.slDist, tp: entry + side * sig.tpDist,
        be: sig.be || 0, beMoved: false, // break-even stop: after be x R in profit, the stop moves to +0.1R
        lock: sig.lock || 0, lockMoved: false, // lock: after +1.5R the stop moves to +0.5R
        halfTP: sig.halfTP || 0, partDone: false, realized: 0, // half at 1R: close half at +1R, the rest runs
        slDist: sig.slDist, tpDist: sig.tpDist, rr: sig.tpDist / sig.slDist,
        units, lots, belowMinLot: lots < inst.minLot, risk, margin,
        maxHoldMin: hold, note: sig.note,
        late: this.live && SL.nowSec() - t > this.lateAfter,
      };
      st.open.push(pos);
      this._event({ type: 'open', t, sym, pos });
    }

    _manage(sym, bar) {
      const inst = SL.INSTRUMENTS[sym], half = inst.spread / 2, base = this.baseSec;
      for (const p of this.st.open.filter((x) => x.sym === sym)) {
        if (bar.t < p.openT) continue;
        const gapOk = bar.t > p.openT;
        // End of the trading day (16:55 New York): close at that candle's open, so nothing is held
        // overnight / over the weekend and the odd settlement print at 17:00 is never used
        if (gapOk) {
          const z = SL.zoned(bar.t, SL.NY);
          if (z.min >= 1015 && z.min < 1080) { this._close(p, bar.o - p.side * half, bar.t, 'EOD'); continue; }
        }
        let exit = null, reason = null, ct = bar.t + base / 2;
        // Longs exit on the bid (mid - half spread), shorts on the ask (mid + half spread).
        // If SL and TP are both touched inside one bar we assume the SL came first (conservative).
        const o = bar.o - p.side * half, lo = bar.l - p.side * half, hi = bar.h - p.side * half;
        if (p.side > 0) {
          if (gapOk && o <= p.sl) { exit = o; reason = 'SL'; ct = bar.t; }
          else if (gapOk && o >= p.tp) { exit = o; reason = 'TP'; ct = bar.t; }
          else if (lo <= p.sl) { exit = p.sl; reason = 'SL'; }
          else if (hi >= p.tp) { exit = p.tp; reason = 'TP'; }
        } else {
          if (gapOk && o >= p.sl) { exit = o; reason = 'SL'; ct = bar.t; }
          else if (gapOk && o <= p.tp) { exit = o; reason = 'TP'; ct = bar.t; }
          else if (hi >= p.sl) { exit = p.sl; reason = 'SL'; }
          else if (lo <= p.tp) { exit = p.tp; reason = 'TP'; }
        }
        if (exit == null && p.maxHoldMin > 0 && bar.t + base - p.openT >= p.maxHoldMin * 60) {
          exit = bar.c - p.side * half; reason = 'TIME'; ct = bar.t + base;
        }
        if (exit != null) {
          // Reaching TP means +1R was passed on the way: the half-at-1R version banked half there first
          if (reason === 'TP' && p.halfTP && !p.partDone) this._partial(p, p.entry + p.side * p.slDist, ct);
          if (reason === 'SL' && p.beMoved) reason = 'BE';
          this._close(p, exit, ct, reason);
          continue;
        }
        // Everything below is checked after the exits above, so within one candle the original stop counts first
        const fav = (r) => (p.side > 0 ? hi >= p.entry + r * p.slDist : lo <= p.entry - r * p.slDist);
        // Half at 1R: close half (like a limit order at +1R); the rest keeps running with its stop at +0.1R
        if (p.halfTP && !p.partDone && fav(1)) {
          this._partial(p, p.entry + p.side * p.slDist, bar.t + base / 2);
          p.sl = p.entry + p.side * 0.1 * p.slDist; p.beMoved = true;
        }
        // Lock / break-even stops, active from the next candle on
        if (p.lock && !p.lockMoved && fav(1.5)) { p.sl = p.entry + p.side * 0.5 * p.slDist; p.lockMoved = true; p.beMoved = true; }
        else if (p.be > 0 && !p.beMoved && fav(p.be)) { p.sl = p.entry + p.side * 0.1 * p.slDist; p.beMoved = true; }
      }
    }

    _close(p, exit, t, reason) {
      const st = this.st;
      const closeT = Math.max(t, p.openT);
      const rest = (exit - p.entry) * p.side * p.units * (p.qUsd || 1); // what is left of the position, in dollars
      st.balance += rest;
      const pnl = rest + (p.realized || 0); // plus the half already banked (half-at-1R version)
      st.open = st.open.filter((x) => x.id !== p.id);
      const tr = { ...p, exit, closeT, reason, pnl, r: pnl / p.risk, balanceAfter: st.balance, holdMin: (closeT - p.openT) / 60 };
      st.closed.push(tr);
      st.cooldown[p.sym] = closeT + 600;
      this._event({ type: 'close', t: closeT, sym: p.sym, trade: tr });
    }

    // Dollars per 1.0 price move per unit: 1 for dollar-quoted markets; yen pairs are converted at the USD/JPY rate
    _qUsd(sym, price) {
      if (SL.INSTRUMENTS[sym].quote !== 'JPY') return 1;
      const S = this.S.USDJPY, uj = sym === 'USDJPY' ? price : S && S.bars.length ? S.bars[S.bars.length - 1].c : null;
      return 1 / (uj || 155); // fallback only when USD/JPY prices are not loaded (single-chart tests)
    }

    // Close half of a position at `price` (an exit-side price) and keep the rest running
    _partial(p, price, t) {
      const u = p.units / 2, pnl = (price - p.entry) * p.side * u * (p.qUsd || 1);
      p.units -= u; p.margin /= 2; p.realized = (p.realized || 0) + pnl; p.partDone = true;
      this.st.balance += pnl;
      this._event({ type: 'partial', t: Math.max(t, p.openT), sym: p.sym, id: p.id, pnl });
    }

    forceClose(id, mid, t, reason) {
      const p = this.st.open.find((x) => x.id === id);
      if (p) this._close(p, mid - p.side * SL.INSTRUMENTS[p.sym].spread / 2, t, reason);
    }

    _event(e) {
      if (this.live) {
        this.st.log.push(e.type === 'close' ? { type: e.type, t: e.t, sym: e.sym, id: e.trade.id } :
          e.type === 'open' ? { type: e.type, t: e.t, sym: e.sym, id: e.pos.id } : e);
        if (this.st.log.length > 400) this.st.log.splice(0, this.st.log.length - 400);
      }
      this.onEvent(e);
    }
  }
  SL.Engine = Engine;

  // ---------- statistics ----------
  SL.computeStats = function (trades, start) {
    let wins = 0, losses = 0, gp = 0, gl = 0, sumR = 0, sumRR = 0, hold = 0, best = null, worst = null;
    let bal = start, peak = start, maxDD = 0, maxDDpct = 0, rCum = 0, rPeak = 0, maxDDR = 0;
    let streak = 0, maxW = 0, maxL = 0;
    for (const t of trades) {
      if (t.pnl > 0) { wins++; gp += t.pnl; streak = streak > 0 ? streak + 1 : 1; maxW = Math.max(maxW, streak); }
      else { losses++; gl -= t.pnl; streak = streak < 0 ? streak - 1 : -1; maxL = Math.max(maxL, -streak); }
      sumR += t.r; sumRR += t.rr; hold += t.holdMin;
      bal += t.pnl; peak = Math.max(peak, bal);
      if (peak - bal > maxDD) { maxDD = peak - bal; maxDDpct = (maxDD / peak) * 100; }
      rCum += t.r; rPeak = Math.max(rPeak, rCum); maxDDR = Math.max(maxDDR, rPeak - rCum);
      if (!best || t.pnl > best.pnl) best = t;
      if (!worst || t.pnl < worst.pnl) worst = t;
    }
    const n = trades.length;
    return {
      n, wins, losses, winRate: n ? (wins / n) * 100 : 0, gp, gl, net: gp - gl,
      pf: gl > 0 ? gp / gl : gp > 0 ? Infinity : 0,
      avgWin: wins ? gp / wins : 0, avgLoss: losses ? gl / losses : 0,
      avgR: n ? sumR / n : 0, totalR: sumR, avgRR: n ? sumRR / n : 0, avgHold: n ? hold / n : 0,
      maxDD, maxDDpct, maxDDR, best, worst, streak, maxW, maxL, endBalance: bal,
    };
  };

  SL.groupBy = (items, keyFn) => {
    const m = {};
    for (const x of items) (m[keyFn(x)] = m[keyFn(x)] || []).push(x);
    return m;
  };

  // ---------- backtest ----------
  // barsBySym: { SYM: [5-min bars] }. Runs the same Engine over history (entries at next bar open).
  // active(sym) -> the strategies (with settings) to run on that chart
  SL.runBacktest = function (barsBySym, active, opts = {}) {
    const st = SL.newAccount(opts.start || 100);
    Object.assign(st.settings, { riskPct: 1, dailyLossPct: 100, maxTradesPerDay: 99 }, opts.settings || {});
    st.news = opts.news || [];
    const eng = new SL.Engine({ state: st, baseSec: 300, active, live: false });
    const syms = Object.keys(barsBySym);
    const idx = Object.fromEntries(syms.map((s) => [s, 0]));
    for (;;) {
      let tMin = Infinity;
      for (const s of syms) { const b = barsBySym[s][idx[s]]; if (b && b.t < tMin) tMin = b.t; }
      if (tMin === Infinity) break;
      for (const s of syms) { const b = barsBySym[s][idx[s]]; if (b && b.t === tMin) { eng.processBar(s, b); idx[s]++; } }
    }
    for (const p of [...st.open]) {
      const bars = barsBySym[p.sym], last = bars[bars.length - 1];
      eng.forceClose(p.id, last.c, last.t + 300, 'END');
    }
    return st;
  };
})(window.SL = window.SL || {});
