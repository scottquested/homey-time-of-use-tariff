'use strict';

// Time-of-Use Tariff: keeps Homey Energy's single fixed electricity price at the rate that applies now.
//
// Homey Energy takes one fixed price, and its dynamic prices don't cover the UK, so Economy 7, EV and other
// time-of-use tariffs show the wrong costs. This app sets the fixed price from either
//   - a meter device that reports the current tariff (e.g. the Glowmarkt app's `tariff`, in p/kWh), or
//   - a daily schedule of rates entered in the settings,
// with the schedule as the fallback when the meter's value hasn't been updated for a while.
//
// Homey Energy costs the whole current day at whatever price is set now and locks each day at the price in force
// when it ends (checked 11-12 Dec 2026), so with a night rate at midnight every day would be costed at the night
// rate. To get the day's total right, the app sets the day's real average price (each hour's kWh from Homey's own
// day report, at the rate that applied in that hour) from a few minutes before midnight to a few minutes after.
// The split between hours within a day stays wrong; daily, monthly and yearly totals come out right.
//
// Intelligent Octopus Go and similar EV tariffs also give the off-peak rate for the whole home during the car's
// smart-charging slots outside the off-peak window. The meter's tariff doesn't show those (the supplier re-rates the
// half-hours afterwards), so the app can watch an EV charger: a half-hour in which it charges (other than in boost
// mode) counts as an extra off-peak slot, for the live price and the day's average.
//
// Homey doesn't let apps (nor HomeyScript) change energy settings ("Missing Scopes"), and its API key form has no
// energy permission, so the user gives the app a full-access Homey API key. Every Homey call goes through that key
// to the Homey's own local address; the app itself needs no permissions.

const Homey = require('homey');

const CHECK_MS = 60 * 1000;
const PRICE_PATH = '/api/manager/energy/option/electricityPriceFixed';
const TYPE_PATH = '/api/manager/energy/price/electricity/type';
const LOG_LINES = 50;
const DAY_END_LEAD_MIN = 3; // set the day's average this long before midnight...
const DAY_END_HOLD_MIN = 5; // ...and keep it this long after
const TIMELINE_KEY = 'rateTimeline';
const SLOTS_KEY = 'extraSlots'; // [half-hour start ms] marked off-peak because the charger charged in them
const CHARGER_LOG_KEY = 'chargerLog'; // [{ t, charging, mode, power }] state changes, for checking against the bill
const SLOT_MS = 30 * 60 * 1000;
// Any charging seen in a half-hour makes it an extra slot: Octopus counts the whole planned half-hour (checked on
// 13 Dec 2026: the car stopped at 06:31 and 06:30-07:00 was still off-peak on the bill).
const SLOT_GRACE_MS = 0;
const DAY_END_KEY = 'dayEndLast'; // saved so a restart around midnight keeps the average for the hold
const TIMELINE_KEEP_MS = 50 * 3600 * 1000;

const DEFAULTS = {
  apiKey: '',
  deviceId: '', // meter device; empty = schedule only
  capabilityId: 'tariff',
  unit: 'auto', // 'auto' | 'pence' | 'pounds': what the meter reports
  staleMinutes: 90, // meter value older than this -> schedule
  lateMinutes: 5, // meter still on its old price this long after a schedule switch -> schedule
  schedule: [], // [{ from: 'HH:MM', price: pence }]
  clock: 'local', // 'local' (Homey's time zone) | 'gmt' (GMT all year, as some Economy 7 meters switch)
  dayEnd: true, // correct Homey's daily cost total with the day's average price around midnight
  chargerId: '', // EV charger whose smart charging makes a half-hour off-peak; empty = off
  chargerModeCap: 'charge_mode', // its charge mode capability, if any
  boostMode: 'max_charge', // the mode that is a boost (charged at the normal rate)
  slotPrice: '', // p/kWh for extra slots; empty = the schedule's lowest rate
  standingCharge: '', // p/day; empty = the meter device's standing_charge, if it has one
  meterVatTwice: false, // the meter's prices (and standing charge) are 5% too high: VAT added to VAT-inclusive prices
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
    this.slots = (this.homey.settings.get(SLOTS_KEY) || []).filter(Number.isFinite);
    this.chargerLog = this.homey.settings.get(CHARGER_LOG_KEY) || [];
    this.dayEnd = this.homey.settings.get(DAY_END_KEY) || null; // { date, price, kwh, cost }: the last day-end average
    // [{ t: ms, price: pounds }]: the tariff rate from each time on, for costing each hour at its own rate
    this.timeline = (this.homey.settings.get(TIMELINE_KEY) || []).filter((x) => x && Number.isFinite(x.t));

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

    this.homey.settings.on('set', (key) => {
      if ([TIMELINE_KEY, DAY_END_KEY, SLOTS_KEY, CHARGER_LOG_KEY].includes(key)) return;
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
    c.dayEnd = c.dayEnd !== false;
    c.meterVatTwice = c.meterVatTwice === true;
    c.slotPrice = c.slotPrice === '' || c.slotPrice === null ? null : Number(c.slotPrice);
    if (!Number.isFinite(c.slotPrice)) c.slotPrice = null;
    c.standingCharge = c.standingCharge === '' || c.standingCharge === null ? null : Number(c.standingCharge);
    if (!Number.isFinite(c.standingCharge)) c.standingCharge = null;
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

  // Seconds since midnight in a time zone (default: the schedule's).
  nowSeconds(c, date = new Date(), timeZone = this.timeZone(c)) {
    const [h, m, s] = new Intl.DateTimeFormat('en-GB', {
      timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).format(date).split(':').map(Number);
    return h * 3600 + m * 60 + s;
  }

  // Homey's local date (YYYY-MM-DD), as its energy reports use.
  homeyDate(date = new Date()) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: this.homey.clock.getTimezone() }).format(date);
  }

  // The schedule's rate now: the last one that started at or before now, else the day's last (it runs past midnight).
  // `since` = seconds since that rate started.
  scheduleNow(c, date = new Date()) {
    if (!c.schedule.length) return null;
    const now = this.nowSeconds(c, date);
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
        const sc = dev.capabilitiesObj && dev.capabilitiesObj.standing_charge;
        if (sc && typeof sc.value === 'number') this.state.meterStanding = c.meterVatTwice ? sc.value / 1.05 : sc.value; // p/day
        if (!cap) throw new Error(`"${dev.name}" has no ${c.capabilityId} value`);
        // Homey only stamps a value when it changes, and a tariff can stay the same all day, so the meter counts as
        // live while any of the device's values (e.g. its power reading) has been updated recently.
        const updated = Math.max(0, ...Object.values(dev.capabilitiesObj)
          .map((x) => (x && x.lastUpdated ? new Date(x.lastUpdated).getTime() : 0)));
        const ageMin = Math.round((Date.now() - updated) / 60000);
        this.state.meter = { name: dev.name, value: cap.value, updated: updated ? new Date(updated).toISOString() : null, ageMin };
        if (typeof cap.value === 'number' && Number.isFinite(cap.value) && ageMin <= c.staleMinutes) {
          const meterPrice = this.toPounds(cap.value, c.unit) / (c.meterVatTwice ? 1.05 : 1);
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
      this.recordRate(round4(want.price)); // the tariff without extra slots, for costing past hours

      // An extra off-peak slot (the EV charger charging) lowers the rate for this half-hour.
      if (want.source !== 'manual') {
        await this.watchCharger(c);
        const sp = this.slotPrice(c);
        if (sp !== null && this.inSlot(Date.now()) && sp < want.price) {
          want = { price: sp, source: 'extra slot', detail: this.state.charger ? this.state.charger.name : 'charger' };
        }
      }
      const price = round4(want.price); // the rate now

      // Around midnight, write the day's average instead, so Homey locks the day with the right total.
      let write = price;
      let why = `${want.source}: ${want.detail}`;
      const avg = c.dayEnd ? await this.dayEndPrice(c) : null;
      if (avg) {
        write = round4(avg.price);
        why = `day average for ${avg.date}: ${avg.kwh.toFixed(2)} kWh, £${avg.cost.toFixed(2)}`;
      }

      if ((await this.api('GET', TYPE_PATH)) !== 'fixed') {
        await this.api('PUT', '/api/manager/energy/price/electricity/fixed', {});
        this.note('Homey Energy price type set to fixed');
      }
      const cur = await this.api('GET', PRICE_PATH);
      const set = cur && cur.value && cur.value.costs && cur.value.costs.user_fixed_base
        ? cur.value.costs.user_fixed_base.value : null;
      if (set !== write) {
        await this.api('PUT', PRICE_PATH, { value: { costs: { user_fixed_base: { value: write } } } });
        this.note(`price ${pence(write)}p (${why}; was ${set === null ? 'unset' : `${pence(set)}p`})`);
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

  // Remember the tariff rate from now on (kept ~2 days, saved so a restart keeps the day's history).
  recordRate(price) {
    const last = this.timeline[this.timeline.length - 1];
    if (last && last.price === price) return;
    const now = Date.now();
    this.timeline.push({ t: now, price });
    // keep the last entry before the cut-off too: it covers the start of the kept period
    while (this.timeline.length > 1 && this.timeline[1].t < now - TIMELINE_KEEP_MS) this.timeline.shift();
    this.homey.settings.set(TIMELINE_KEY, this.timeline);
  }

  // The time-weighted tariff rate between two times (ms). Before the first recorded rate (e.g. just after
  // installing), the schedule's rate for that time is used, else the first recorded rate.
  rateOver(c, start, end) {
    const base = this.baseRateOver(c, start, end);
    const sp = this.slotPrice(c);
    if (base === null || sp === null) return base;
    // within extra slots, the slot price if lower (the base rate is near enough constant within a half-hour)
    let sum = base * (end - start);
    for (const s of this.slots) {
      const a = Math.max(start, s);
      const b = Math.min(end, s + SLOT_MS);
      if (b <= a) continue;
      const r = this.baseRateOver(c, a, b);
      if (sp < r) sum -= (r - sp) * (b - a);
    }
    return sum / (end - start);
  }

  baseRateOver(c, start, end) {
    const tl = this.timeline;
    if (!tl.length) return null;
    let sum = 0;
    const STEP = 60 * 1000;
    if (start < tl[0].t) { // unknown period: sample the schedule minute by minute
      const until = Math.min(end, tl[0].t);
      for (let t = start; t < until; t += STEP) {
        const s = this.scheduleNow(c, new Date(t));
        sum += (s ? s.price : tl[0].price) * (Math.min(t + STEP, until) - t);
      }
    }
    for (let i = 0; i < tl.length; i++) {
      const a = Math.max(start, tl[i].t);
      const b = Math.min(end, i + 1 < tl.length ? tl[i + 1].t : end);
      if (b > a) sum += tl[i].price * (b - a);
    }
    return sum / (end - start);
  }

  // The price for extra slots (pounds): the setting, else the schedule's lowest rate.
  slotPrice(c) {
    if (!c.chargerId) return null;
    if (c.slotPrice !== null) return c.slotPrice / 100;
    if (!c.schedule.length) return null;
    return Math.min(...c.schedule.map((r) => r.price)) / 100;
  }

  inSlot(t) {
    const s = Math.floor(t / SLOT_MS) * SLOT_MS;
    return this.slots.includes(s);
  }

  // Read the charger; if it's charging (not in boost mode), mark this half-hour as an extra slot. Logs changes.
  async watchCharger(c) {
    this.state.charger = null;
    if (!c.chargerId) return;
    try {
      const dev = await this.api('GET', `/api/manager/devices/device/${encodeURIComponent(c.chargerId)}`);
      const caps = dev.capabilitiesObj || {};
      const charging = !!(caps.evcharger_charging && caps.evcharger_charging.value);
      const mode = caps[c.chargerModeCap] ? caps[c.chargerModeCap].value : null;
      const power = caps.measure_power ? caps.measure_power.value : null;
      const status = caps.charger_status ? caps.charger_status.value : null;
      this.state.charger = { name: dev.name, charging, mode, status, power };

      const last = this.chargerLog[this.chargerLog.length - 1];
      if (!last || last.charging !== charging || last.mode !== mode || last.status !== status) {
        this.chargerLog.push({ t: new Date().toISOString(), charging, mode, status, power });
        while (this.chargerLog.length > 300) this.chargerLog.shift();
        this.homey.settings.set(CHARGER_LOG_KEY, this.chargerLog);
        this.note(`charger: ${charging ? 'charging' : 'not charging'}, mode ${mode}, status ${status}`);
      }

      const now = Date.now();
      const s = Math.floor(now / SLOT_MS) * SLOT_MS;
      if (charging && mode !== c.boostMode && now - s >= SLOT_GRACE_MS) {
        if (!this.slots.includes(s)) {
          this.slots.push(s);
          this.slots = this.slots.filter((x) => x > now - TIMELINE_KEEP_MS);
          this.homey.settings.set(SLOTS_KEY, this.slots);
          this.note(`extra off-peak slot ${new Date(s).toISOString().slice(11, 16)} (UTC) marked`);
        }
      }
    } catch (err) {
      this.state.charger = { error: err.message };
    }
  }

  // EV chargers (devices with evcharger_charging), with their enum values, for the settings page.
  async chargers() {
    const devices = await this.api('GET', '/api/manager/devices/device');
    return Object.values(devices)
      .filter((d) => d.capabilitiesObj && d.capabilitiesObj.evcharger_charging)
      .map((d) => ({
        id: d.id,
        name: d.name,
        modes: Object.entries(d.capabilitiesObj)
          .filter(([, cap]) => cap && cap.type === 'enum')
          .map(([id, cap]) => ({ id, title: cap.title || id, values: (cap.values || []).map((v) => v.id) })),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  // A day's real cost so far: each hour's kWh from Homey's day report at the rate that applied in that hour.
  async dayCost(c, date) {
    const rep = await this.api('GET', `/api/manager/energy/report/day?date=${date}`);
    let kwh = 0;
    let cost = 0;
    for (const [t, sub] of Object.entries((rep && rep.subReports) || {})) {
      const e = (sub && sub.electricity) || {};
      const k = e.importedPeriod != null ? e.importedPeriod : e.consumedPeriod;
      if (!k) continue;
      const start = Date.parse(t);
      const end = Math.min(start + 3600 * 1000, Date.now());
      if (!(end > start)) continue;
      const rate = this.rateOver(c, start, end);
      if (rate === null) continue;
      // The EV charger's share (when Homey knows it) only charges in cheap slots, so it's costed at the hour's
      // cheapest half-hour rate; the rest of the home at the hour's average (Homey's report is hourly).
      const ev = Math.min(k, e.evChargerChargedPeriod || 0);
      let low = rate;
      for (let h = start; h < end; h += SLOT_MS) {
        const r = this.rateOver(c, h, Math.min(h + SLOT_MS, end));
        if (r !== null && r < low) low = r;
      }
      kwh += k;
      cost += ev * low + (k - ev) * rate;
    }
    return kwh > 0 ? { date, kwh, cost, price: cost / kwh } : null;
  }

  // The price to write around midnight, or null outside that window (Homey's time zone, as its reports use).
  // Before midnight: today's average, recomputed every minute. Just after: the average that ended yesterday.
  async dayEndPrice(c) {
    const now = new Date();
    const sec = this.nowSeconds(c, now, this.homey.clock.getTimezone());
    if (sec >= 86400 - DAY_END_LEAD_MIN * 60) {
      try {
        const d = await this.dayCost(c, this.homeyDate(now));
        if (d) {
          this.dayEnd = d;
          this.homey.settings.set(DAY_END_KEY, d);
        }
      } catch (err) {
        this.note(`day average failed: ${err.message}`);
      }
      return this.dayEnd && this.dayEnd.date === this.homeyDate(now) ? this.dayEnd : null;
    }
    if (sec < DAY_END_HOLD_MIN * 60) {
      const yesterday = this.homeyDate(new Date(now.getTime() - 12 * 3600 * 1000));
      return this.dayEnd && this.dayEnd.date === yesterday ? this.dayEnd : null;
    }
    return null;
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

  async status() {
    const c = this.config();
    let today = null;
    try {
      const d = await this.dayCost(c, this.homeyDate());
      if (d) today = { kwh: Math.round(d.kwh * 1000) / 1000, cost: Math.round(d.cost * 100) / 100, average: pence(d.price) };
    } catch (err) { /* no key yet, or no report */ }
    return {
      price: pence(this.state.price),
      source: this.state.source,
      detail: this.state.detail,
      error: this.state.error,
      note: this.state.note,
      meter: this.state.meter,
      manual: this.override ? pence(this.override.price) : null,
      today, // real cost so far, at each hour's own rate
      dayEnd: this.dayEnd ? { date: this.dayEnd.date, average: pence(this.dayEnd.price), kwh: Math.round(this.dayEnd.kwh * 1000) / 1000, cost: Math.round(this.dayEnd.cost * 100) / 100 } : null,
      dayEndEnabled: c.dayEnd,
      charger: this.state.charger || null,
      slotPrice: pence(this.slotPrice(c)),
      standingCharge: c.standingCharge !== null ? c.standingCharge : (this.state.meterStanding ?? null), // p/day
      extraSlots: this.slots.slice(), // half-hour start times (ms), last ~2 days
      extraSlotsToday: this.slots.filter((x) => x >= Date.now() - 24 * 3600 * 1000)
        .map((x) => new Date(x).toISOString().slice(0, 16)),
      chargerLog: this.chargerLog.slice(-30),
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
