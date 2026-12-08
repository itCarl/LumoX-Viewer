/**
 * Monitor — passive listener for DMX-over-IP traffic on the local network.
 *
 * Binds the Art-Net (6454) and sACN/E1.31 (5568) UDP ports, parses every
 * datagram, and tracks one "source" per (protocol, sender IP, universe).
 *
 * Engine only — no I/O to the user. Subscribe to events to render:
 *   'packet' (info)          every parsed packet
 *   'source' (source)        first time a new source is seen
 *   'tick'   (sources[])     once per second, after FPS + timing recompute
 *   'error'  (err)           socket error
 *
 * This separation lets the console view (or a future GUI) attach as a
 * pure subscriber without touching the network code.
 */

import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import * as artnet from './protocols/artnet.js';
import * as sacn   from './protocols/sacn.js';

/** Rolling window for the timing / loss statistics. */
export const STATS_WINDOW_MS = 5000;
/** Inter-packet gaps above this are a stream pause, not jitter — not sampled. */
export const PAUSE_GAP_MS = 1000;
/** A source is flagged when loss or jitter in the window exceeds these. */
export const WARN_LOSS_PCT = 1;
export const WARN_JITTER_MS = 10;

export class Monitor extends EventEmitter {
  /**
   * @param {object} [opts]
   * @param {number} [opts.sacnUniverses=16] join multicast groups 1..N for sACN discovery
   * @param {number} [opts.staleMs=5000]      drop a source after this much silence
   */
  constructor({ sacnUniverses = 16, staleMs = 5000 } = {}) {
    super();
    this.sacnUniverses = sacnUniverses;
    this.staleMs = staleMs;
    /** @type {Map<string, object>} key = `${proto}|${ip}|${universe}` */
    this.sources = new Map();
    this._sockets = [];
    this._tickTimer = null;
  }

  start() {
    this._bindArtNet();
    this._bindSacn();
    this._lastTick = this._now();
    this._tickTimer = setInterval(() => this._tick(), 1000);
    this._tickTimer.unref?.();
    return this;
  }

  stop() {
    clearInterval(this._tickTimer);
    for (const s of this._sockets) { try { s.close(); } catch {} }
    this._sockets = [];
  }

  // --- sockets -----------------------------------------------------------

  _bindArtNet() {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.on('error', (e) => this.emit('error', e));
    sock.on('message', (msg, rinfo) => this._onMessage(artnet.parse(msg), rinfo));
    sock.bind(artnet.ARTNET_PORT, () => {
      try { sock.setBroadcast(true); } catch {}
    });
    this._sockets.push(sock);
  }

  _bindSacn() {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.on('error', (e) => this.emit('error', e));
    sock.on('message', (msg, rinfo) => this._onMessage(sacn.parse(msg), rinfo));
    sock.bind(sacn.SACN_PORT, () => {
      // Join multicast groups so we receive universes we never asked for.
      for (let u = 1; u <= this.sacnUniverses; u++) {
        try { sock.addMembership(sacn.multicastGroup(u)); } catch {}
      }
    });
    this._sockets.push(sock);
  }

  // --- ingest ------------------------------------------------------------

  _onMessage(info, rinfo) {
    if (!info) return; // not a packet we understand
    info.ip = rinfo.address;
    info.at = this._now();
    this.emit('packet', info);

    // Only DMX-bearing packets become tracked sources.
    if (info.universe == null || !info.data) return;

    const key = `${info.proto}|${info.ip}|${info.universe}`;
    let src = this.sources.get(key);
    if (!src) {
      src = {
        key, proto: info.proto, ip: info.ip, universe: info.universe,
        sourceName: info.sourceName || '',
        priority: info.priority ?? null,
        firstSeen: info.at, lastSeen: info.at,
        packets: 0, _count: 0, fps: 0,
        lastSeq: info.sequence ?? null, dropped: 0,
        _hzEma: null, hz: 0,
        _samples: [], timing: null, warn: false,
        data: info.data,
      };
      this.sources.set(key, src);
      this.emit('source', src);
    }

    // Sequence-gap detection (both protocols use a rolling 0-255 counter).
    let lost = 0;
    if (info.sequence != null && src.lastSeq != null) {
      const gap = (info.sequence - src.lastSeq + 256) & 0xff;
      if (gap > 1 && gap < 200) lost = gap - 1;
      src.dropped += lost;
    }

    // Timing sample: gap since the previous packet (null after a pause / first packet).
    if (src.packets > 0) {
      const gapMs = info.at - src.lastSeen;
      src._samples.push({ at: info.at, gapMs: gapMs <= PAUSE_GAP_MS ? gapMs : null, lost });
    }

    src.lastSeq    = info.sequence ?? src.lastSeq;
    src.sourceName = info.sourceName || src.sourceName;
    src.priority   = info.priority ?? src.priority;
    src.lastSeen   = info.at;
    src.data       = info.data;
    src.packets++;
    src._count++;
  }

  // --- bookkeeping -------------------------------------------------------

  _tick() {
    const now = this._now();
    // Refresh-rate (Hz) = packets received over the real elapsed window, lightly
    // smoothed. Counting (not inter-arrival timing) is immune to the bursty way
    // the OS hands batched UDP datagrams to the event loop.
    const elapsedSec = Math.max(0.001, (now - this._lastTick) / 1000);
    this._lastTick = now;
    for (const [key, src] of this.sources) {
      if (now - src.lastSeen > this.staleMs) { this.sources.delete(key); continue; }
      const inst = src._count / elapsedSec;
      src._hzEma = src._hzEma == null ? inst : src._hzEma * 0.6 + inst * 0.4;
      src.hz = src._count === 0 ? 0 : src._hzEma;
      src.fps = src._count;
      src._count = 0;
      this._updateTiming(src, now);
    }
    this.emit('tick', this.list());
  }

  /** Window statistics: inter-packet gap min/avg/max, jitter (std. dev. of the
   *  gap) and loss %. With fewer than 2 gaps in the window (paused or too slow
   *  a stream) the last values are kept rather than reporting a spike. */
  _updateTiming(src, now) {
    const cutoff = now - STATS_WINDOW_MS;
    while (src._samples.length && src._samples[0].at < cutoff) src._samples.shift();
    const gaps = src._samples.filter((s) => s.gapMs != null).map((s) => s.gapMs);
    if (gaps.length < 2) return;
    const avg = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    const jitter = Math.sqrt(gaps.reduce((a, g) => a + (g - avg) ** 2, 0) / gaps.length);
    const lost = src._samples.reduce((a, s) => a + s.lost, 0);
    const received = src._samples.length;
    const lossPct = (lost / (received + lost)) * 100;
    src.timing = {
      minMs: Math.min(...gaps), avgMs: avg, maxMs: Math.max(...gaps), jitterMs: jitter, lossPct,
      badJitter: jitter > WARN_JITTER_MS, badLoss: lossPct > WARN_LOSS_PCT,
    };
    src.warn = src.timing.badJitter || src.timing.badLoss;
  }

  /** Active sources, sorted protocol → universe → ip. */
  list() {
    return [...this.sources.values()].sort((a, b) =>
      a.proto.localeCompare(b.proto) || a.universe - b.universe || a.ip.localeCompare(b.ip));
  }

  _now() { return Number(process.hrtime.bigint() / 1000000n); }
}
