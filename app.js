'use strict';

// Time-of-Use Tariff: keeps Homey Energy's single fixed electricity price at the rate that applies now.
//
// Homey Energy takes one fixed price, and its dynamic prices don't cover the UK, so Economy 7, EV and other
// time-of-use tariffs show the wrong costs. This app sets the fixed price from either
//   - a meter device that reports the current tariff (e.g. the Glowmarkt app's `tariff`, in p/kWh), or
//   - a daily schedule of rates entered in the settings,
// with the schedule as the fallback when the meter's value hasn't been updated for a while.
//
// Homey doesn't let apps (nor HomeyScript) change energy settings ("Missing Scopes"), and its API key form has no
// energy permission, so the user gives the app a full-access Homey API key. Every Homey call goes through that key
// to the Homey's own local address; the app itself needs no permissions.

const Homey = require('homey');

const CHECK_MS = 60 * 1000;
const PRICE_PATH = '/api/manager/energy/option/electricityPriceFixed';
const TYPE_PATH = '/api/manager/energy/price/electricity/type';
const LOG_LINES = 50;

const DEFAULTS = {
  apiKey: '',
  deviceId: '', // meter device; empty = schedule only
  capabilityId: 'tariff',
  unit: 'auto', // 'auto' | 'pence' | 'pounds': what the meter reports
  staleMinutes: 90, // meter value older than this -> schedule
  lateMinutes: 5, // meter still on its old price this long after a schedule switch -> schedule
  schedule: [], // [{ from: 'HH:MM', price: pence }]
  clock: 'local', // 'local' (Homey's time zone) | 'gmt' (GMT all year, as some Economy 7 meters switch)
};

function minutes(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

const round4 = (x) => Math.round(x * 10000) / 10000; // pounds, to 0.01p
const pence = (pounds) => (pounds == null ? null : Math.round(pounds * 10000) / 100);

class TariffApp extends Homey.App {

  async onInit() {
    this.lines = [];
    this.state = { price: null, source: null, lastCheck: null, lastChange: null, error: null, meter: null, note: null };
    this.override = null; // { price (pounds), baseline: the price the source wanted when it was set }

    this.priceChanged = this.homey.flow.getTriggerCard('price_changed');
    this.homey.flow.getConditionCard('price_below')
      .registerRunListener(async ({ price }) => this.state.price != null && pence(this.state.price) < price);
    this.homey.flow.getActionCard('set_price').registerRunListener(async ({ price }) => {
      const want = await this.wanted(this.config()).catch(() => null);
      this.override = { price: price / 100, baseline: want ? want.price : null };
      this.note(`manual price ${price}p until the ${want ? want.source : 'source'} price changes`);
      await this.check();
    });
    this.homey.flow.getActionCard('resume').registerRunListener(async () => {
      this.override = null;
      await this.check();
    });

    this.homey.settings.on('set', () => {
      clearTimeout(this.settleTimer); // the settings page saves several keys in a row
      this.settleTimer = this.homey.setTimeout(() => this.check(), 1000);
    });
    this.homey.setInterval(() => this.check(), CHECK_MS);
    await this.check();
  }

  config() {
    const c = {};
    for (const [k, v] of Object.entries(DEFAULTS)) {
      const s = this.homey.settings.get(k);
      c[k] = s === null || s === undefined || s === '' ? v : s;
    }
    c.apiKey = String(c.apiKey).trim();
    c.staleMinutes = Number(c.staleMinutes) || DEFAULTS.staleMinutes;
    c.lateMinutes = Number.isFinite(Number(c.lateMinutes)) ? Number(c.lateMinutes) : DEFAULTS.lateMinutes;
    c.schedule = (Array.isArray(c.schedule) ? c.schedule : [])
      .map((r) => ({ from: r.from, at: minutes(r.from), price: Number(r.price) }))
      .filter((r) => r.at !== null && Number.isFinite(r.price) && r.price >= 0)
      .sort((a, b) => a.at - b.at);
    return c;
  }

  // A call to the Homey's local API with the user's key.
  async api(method, path, body, key = this.config().apiKey) {
    if (!key) throw new Error('No Homey API key yet: add one in the app settings');
    if (!this.address) this.address = await this.homey.cloud.getLocalAddress();
    const res = await fetch(`http://${this.address}${path}`, {
      method,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = text.slice(0, 200);
      try { msg = JSON.parse(text).error || msg; } catch (e) { /* not JSON */ }
      if (res.status === 401 || res.status === 403 || /scope/i.test(msg)) {
        msg = `the API key was refused (${msg}); it needs the full "Homey" permission`;
      }
      throw new Error(`HTTP ${res.status}: ${msg}`);
    }
    return text ? JSON.parse(text) : null;
  }

  timeZone(c) {
    return c.clock === 'gmt' ? 'UTC' : this.homey.clock.getTimezone();
  }

  // Seconds since midnight in the schedule's time zone.
  nowSeconds(c) {
    const [h, m, s] = new Intl.DateTimeFormat('en-GB', {
      timeZone: this.timeZone(c), hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).format(new Date()).split(':').map(Number);
    return h * 3600 + m * 60 + s;
  }

  // The schedule's rate now: the last one that started at or before now, else the day's last (it runs past midnight).
  // `since` = seconds since that rate started.
  scheduleNow(c) {
    if (!c.schedule.length) return null;
    const now = this.nowSeconds(c);
    let r = c.schedule[c.schedule.length - 1];
    for (const x of c.schedule) if (x.at * 60 <= now) r = x;
    const since = (now - r.at * 60 + 86400) % 86400;
    return { price: r.price / 100, source: 'schedule', detail: `from ${r.from}`, since };
  }

  toPounds(value, unit) {
    if (unit === 'pounds') return value;
    if (unit === 'pence') return value / 100;
    return value >= 1 ? value / 100 : value; // auto: no one pays £1+/kWh, nor under 1p
  }

  // The price the meter (if fresh) or the schedule wants now, in pounds; null if neither has one.
  async wanted(c) {
    this.state.meter = null;
    this.state.note = null;
    const sched = this.scheduleNow(c);
    if (c.deviceId) {
      try {
        const dev = await this.api('GET', `/api/manager/devices/device/${encodeURIComponent(c.deviceId)}`);
        const cap = dev.capabilitiesObj && dev.capabilitiesObj[c.capabilityId];
        if (!cap) throw new Error(`"${dev.name}" has no ${c.capabilityId} value`);
        // Homey only stamps a value when it changes, and a tariff can stay the same all day, so the meter counts as
        // live while any of the device's values (e.g. its power reading) has been updated recently.
        const updated = Math.max(0, ...Object.values(dev.capabilitiesObj)
          .map((x) => (x && x.lastUpdated ? new Date(x.lastUpdated).getTime() : 0)));
        const ageMin = Math.round((Date.now() - updated) / 60000);
        this.state.meter = { name: dev.name, value: cap.value, updated: updated ? new Date(updated).toISOString() : null, ageMin };
        if (typeof cap.value === 'number' && Number.isFinite(cap.value) && ageMin <= c.staleMinutes) {
          const meterPrice = this.toPounds(cap.value, c.unit);
          // A late meter: the schedule has switched rate, the meter's price differs and hasn't changed since the
          // switch, and the grace time is up. Use the schedule until the meter changes (after which the meter wins,
          // so a meter whose rates differ from the schedule, e.g. after a price rise, still has the final say).
          if (sched && round4(meterPrice) !== round4(sched.price)) {
            const switchedAt = Date.now() - sched.since * 1000;
            const tariffChanged = cap.lastUpdated ? new Date(cap.lastUpdated).getTime() : 0;
            if (tariffChanged < switchedAt && sched.since >= c.lateMinutes * 60) {
              this.state.note = `meter still on ${pence(meterPrice)}p since the ${sched.detail.replace('from ', '')} switch`;
              return { ...sched, detail: `${sched.detail}, meter late` };
            }
          }
          return { price: meterPrice, source: 'meter', detail: dev.name };
        }
        this.state.note = typeof cap.value !== 'number'
          ? `meter has no price value (${cap.value})`
          : `meter value is ${ageMin} min old (limit ${c.staleMinutes})`;
      } catch (err) {
        this.state.note = `meter: ${err.message}`;
      }
    }
    return sched;
  }

  async check() {
    if (this.checking) return;
    this.checking = true;
    try {
      const c = this.config();
      let want = await this.wanted(c);
      if (this.override) {
        if (want && this.override.baseline !== null && round4(want.price) !== round4(this.override.baseline)) {
          this.note(`${want.source} price changed, manual price ended`);
          this.override = null;
        } else {
          want = { price: this.override.price, source: 'manual', detail: 'set by a flow' };
        }
      }
      if (!want) {
        throw new Error(this.state.note || (c.apiKey ? 'pick a meter device or add a schedule in the app settings'
          : 'No Homey API key yet: add one in the app settings'));
      }
      const price = round4(want.price);

      if ((await this.api('GET', TYPE_PATH)) !== 'fixed') {
        await this.api('PUT', '/api/manager/energy/price/electricity/fixed', {});
        this.note('Homey Energy price type set to fixed');
      }
      const cur = await this.api('GET', PRICE_PATH);
      const set = cur && cur.value && cur.value.costs && cur.value.costs.user_fixed_base
        ? cur.value.costs.user_fixed_base.value : null;
      if (set !== price) {
        await this.api('PUT', PRICE_PATH, { value: { costs: { user_fixed_base: { value: price } } } });
        this.note(`price ${pence(price)}p (${want.source}: ${want.detail}; was ${set === null ? 'unset' : `${pence(set)}p`})`);
      }
      if (this.state.price !== price) {
        const previous = this.state.price;
        this.state.lastChange = new Date().toISOString();
        if (previous !== null) {
          this.priceChanged.trigger({ price: pence(price), previous: pence(previous), source: want.source })
            .catch((err) => this.note(`trigger failed: ${err.message}`));
        }
      }
      Object.assign(this.state, { price, source: want.source, detail: want.detail, error: null });
    } catch (err) {
      if (this.state.error !== err.message) this.note(`failed: ${err.message}`);
      this.state.error = err.message;
    } finally {
      this.state.lastCheck = new Date().toISOString();
      this.checking = false;
    }
  }

  // Devices with a numeric value that looks like a price, for the settings page.
  async priceDevices() {
    const devices = await this.api('GET', '/api/manager/devices/device');
    const out = [];
    for (const d of Object.values(devices)) {
      const caps = Object.entries(d.capabilitiesObj || {})
        .filter(([id, cap]) => cap && cap.type === 'number' && /tariff|price|rate|cost_per|unit_rate/i.test(`${id} ${cap.title || ''}`)
          && !/standing|yesterday|today|total/i.test(`${id} ${cap.title || ''}`))
        .map(([id, cap]) => ({ id, title: cap.title || id, value: cap.value, units: cap.units || '' }));
      if (caps.length) out.push({ id: d.id, name: d.name, caps });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  note(text) {
    this.log(text);
    this.lines.push(`${new Date().toISOString()} ${text}`);
    if (this.lines.length > LOG_LINES) this.lines.shift();
  }

  status() {
    const c = this.config();
    return {
      price: pence(this.state.price),
      source: this.state.source,
      detail: this.state.detail,
      error: this.state.error,
      note: this.state.note,
      meter: this.state.meter,
      manual: this.override ? pence(this.override.price) : null,
      schedule: c.schedule.map(({ from, price }) => ({ from, price })),
      scheduleNow: (() => { const s = this.scheduleNow(c); return s ? pence(s.price) : null; })(),
      timeZone: this.timeZone(c),
      hasKey: !!c.apiKey,
      lastCheck: this.state.lastCheck,
      lastChange: this.state.lastChange,
      log: this.lines.slice(-20),
    };
  }

}

module.exports = TariffApp;
