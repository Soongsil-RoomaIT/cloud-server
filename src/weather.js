const { AirQuality, outdoorReport } = require('./outdoor');
const HOUR = 3600000;
const MINUTE = 60000;
// KMA publishes the village forecast 8 times a day; a base is usable about 15 minutes after its hour.
const FORECAST_HOURS = [2,5,8,11,14,17,20,23];
const FORECAST_DELAY = 15 * MINUTE;
// Ultra-short-term observations for hour HH are published around HH:40.
const OBSERVATION_DELAY = 40 * MINUTE;
// A forecast is reused until the next release; after one missed release (3h + retries) it is stale.
const FORECAST_STALE = 3 * HOUR + 30 * MINUTE;
const hourOf = ms => Math.floor(ms / HOUR) * HOUR;

function kstParts(time) {
  const value = new Date(time + 9 * HOUR).toISOString();
  return { date: value.slice(0,10).replaceAll('-', ''), hour: value.slice(11,13) };
}
function forecastBase(now) {
  // Village forecast releases at 02/05/08/11/14/17/20/23 KST. Allow 15 min publication delay.
  const available = now - FORECAST_DELAY;
  for (let i = 0; i < 25; i++) {
    const p = kstParts(available - i * HOUR);
    if (FORECAST_HOURS.includes(Number(p.hour))) return { date: p.date, time: p.hour + '00' };
  }
}
const baseMs = base => Date.parse(`${base.date.slice(0,4)}-${base.date.slice(4,6)}-${base.date.slice(6,8)}T${base.time.slice(0,2)}:00:00+09:00`);
const baseKey = base => base.date + base.time;
// The release before `base`. Its forecast still covers the hours the newest release starts after.
function previousBase(base) {
  const p = kstParts(baseMs(base) - 3 * HOUR);
  return { date: p.date, time: p.hour + '00' };
}

class WeatherService {
  constructor(config, fetcher = fetch) {
    this.config = config; this.fetcher = fetcher; this.air = new AirQuality(config, fetcher);
    this.publishedAt = null; this.forecastBase = null; this.forecastAt = null;
    this.observationCache = new Map();
    this.data = { source: 'unavailable', updatedAt: null, weather: [], observations: [], message: '기상청 API 키를 설정하면 예보를 조회합니다.' };
  }
  current(now = Date.now()) {
    if (this.forecastAt == null || now - this.forecastAt > FORECAST_STALE) return { ...this.data, stale: true, weather: [] };
    return { ...this.data, stale: false };
  }
  async request(endpoint, base) {
    const url = new URL(`https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0/${endpoint}`);
    url.search = new URLSearchParams({ serviceKey: this.config.kmaKey, pageNo: '1', numOfRows: '1000', dataType: 'JSON', base_date: base.date, base_time: base.time, nx: this.config.kmaNx, ny: this.config.kmaNy });
    const response = await this.fetcher(url, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error('기상청 HTTP 요청 실패');
    const json = await response.json();
    if (json.response?.header?.resultCode !== '00') throw new Error('기상청 응답 오류 또는 자료 준비 중');
    const items = json.response.body?.items?.item;
    if (!Array.isArray(items)) throw new Error('기상청 데이터 형식 오류');
    return items;
  }
  airQuality(now) {
    if (this.config.demo) return { pm25: this.data.weather[0]?.pm25, pm10: 28 };
    const sample = this.air.rows.at(-1);
    if (!sample || sample.ms > now || now - sample.ms > 3 * HOUR) return null;
    return sample;
  }
  outdoor(now = Date.now()) { return outdoorReport(this.data, this.publishedAt, this.air, now); }
  // Called at start-up and every few minutes: each source is requested only when new data should exist.
  async refresh(now = Date.now()) {
    await Promise.all([this.refreshWeather(now), this.air.refreshIfDue(now)]);
  }
  async refreshWeather(now) {
    if (this.config.demo) {
      this.publishedAt = new Date(Math.floor(now/HOUR)*HOUR).toISOString();
      this.forecastAt = now;
      this.data = { source: 'demo', updatedAt: new Date(now).toISOString(), observations: [-2,-1].map(n => ({ time: new Date(now+n*HOUR).toISOString(), temp: 21, humidity: 55, precipitation: 0 })),
        weather: [0,1,2].map(n => ({ time: new Date(now+n*HOUR).toISOString(), temp: 22+n, humidity: 55, precipitationProb: 20, pm25: 14 })) };
      return;
    }
    if (!this.config.kmaKey) return;
    const [forecast, observed] = await Promise.all([this.refreshForecast(now), this.refreshObservations(now)]);
    if (forecast === 'failed') this.data = { ...this.data, message: '기상청 조회에 실패했습니다. 마지막 수신 시각과 stale을 확인하세요.' };
    else if (forecast === 'updated') this.data = { ...this.data, message: null };
    if (forecast === 'updated' || observed) this.data = { ...this.data, source: 'kma', updatedAt: new Date(now).toISOString() };
  }
  forecastRows(items, into, now) {
    for (const item of items) {
      const time = new Date(`${item.fcstDate.slice(0,4)}-${item.fcstDate.slice(4,6)}-${item.fcstDate.slice(6,8)}T${item.fcstTime.slice(0,2)}:${item.fcstTime.slice(2,4)}:00+09:00`).toISOString();
      // Keep the whole window this release will be used for (until the next one) plus the 2-hour view.
      if (Date.parse(time) < hourOf(now) - HOUR || Date.parse(time) > now + 6 * HOUR) continue;
      const field = { TMP: 'temp', REH: 'humidity', POP: 'precipitationProb' }[item.category];
      if (!field || item.fcstValue == null || String(item.fcstValue).trim() === '' || !Number.isFinite(Number(item.fcstValue))) continue;
      const row = into.get(time) || { time, pm25: null };
      row[field] = Number(item.fcstValue);
      into.set(time, row);
    }
  }
  // Returns 'unchanged' when this release was already fetched, otherwise 'updated' or 'failed'.
  async refreshForecast(now) {
    const base = forecastBase(now);
    if (this.forecastBase === baseKey(base)) return 'unchanged';
    try {
      const latest = new Map();
      this.forecastRows(await this.request('getVilageFcst', base), latest, now);
      // The newest release starts at the next hour; fill the current hour from the previous release.
      const merged = new Map();
      try { this.forecastRows(await this.request('getVilageFcst', previousBase(base)), merged, now); } catch { /* Current hour stays observation-only. */ }
      for (const [time, row] of latest) merged.set(time, { ...merged.get(time), ...row });
      const weather = [...merged.values()].filter(r => ['temp','humidity','precipitationProb'].every(k => Number.isFinite(r[k]))).sort((a,b) => a.time.localeCompare(b.time));
      if (!weather.length) throw new Error('기상청 예보가 비어 있습니다');
      this.forecastBase = baseKey(base); this.forecastAt = now;
      this.publishedAt = new Date(baseMs(base)).toISOString();
      this.data = { ...this.data, weather };
      return 'updated';
    } catch {
      return 'failed';
    }
  }
  // Past hours and, once published (HH:40), the current hour. Hours already fetched are not requested again.
  async refreshObservations(now) {
    let fetched = false;
    for (const n of [2,1,0]) {
      const at = hourOf(now) - n * HOUR;
      if (this.observationCache.has(at) || at + OBSERVATION_DELAY > now) continue;
      const p = kstParts(at);
      try {
        const rows = await this.request('getUltraSrtNcst', { date: p.date, time: p.hour + '00' });
        const values = Object.fromEntries(rows.map(r => [r.category, r.obsrValue == null || String(r.obsrValue).trim() === '' ? NaN : Number(r.obsrValue)]));
        if (Number.isFinite(values.T1H) && Number.isFinite(values.REH)) {
          this.observationCache.set(at, { time: new Date(at).toISOString(), temp: values.T1H, humidity: values.REH, precipitation: Number.isFinite(values.RN1) ? values.RN1 : null });
          fetched = true;
        }
      } catch { /* Retried on the next refresh; the forecast remains usable. */ }
    }
    for (const at of this.observationCache.keys()) if (at < hourOf(now) - 2 * HOUR) this.observationCache.delete(at);
    this.data = { ...this.data, observations: [...this.observationCache.values()].sort((a,b) => a.time.localeCompare(b.time)) };
    return fetched;
  }
}
module.exports = { WeatherService, forecastBase, previousBase };
