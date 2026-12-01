const {test}=require('node:test');
const assert=require('node:assert/strict');
const {WeatherService,forecastBase,previousBase}=require('../src/weather');
const HOUR=3600000;
const {config}=require('../src/config');
test('KMA base time uses KST and publication delay across midnight',()=>{
  assert.deepEqual(forecastBase(Date.parse('2026-10-21T00:05:00+09:00')),{date:'20261020',time:'2300'});
  assert.deepEqual(forecastBase(Date.parse('2026-10-21T02:10:00+09:00')),{date:'20261020',time:'2300'});
  assert.deepEqual(forecastBase(Date.parse('2026-10-21T02:20:00+09:00')),{date:'20261021',time:'0200'});
  assert.deepEqual(previousBase({date:'20261021',time:'0200'}),{date:'20261020',time:'2300'});
});
test('KMA maps typed weather, missing air quality stays null, outage becomes stale',async()=>{
  const now=Date.parse('2026-10-21T11:30:00+09:00');const urls=[];
  const w=new WeatherService({...config({KMA_SERVICE_KEY:'decoded+/='}),demo:false},async url=>{
    urls.push(url);const items=url.pathname.endsWith('getVilageFcst')?['TMP','REH','POP'].map((category,i)=>({category,fcstDate:'20261021',fcstTime:'1200',fcstValue:['20','55','80'][i]})):[{category:'T1H',obsrValue:'19'},{category:'REH',obsrValue:'60'},{category:'RN1',obsrValue:'0'}];
    return {ok:true,json:async()=>({response:{header:{resultCode:'00'},body:{items:{item:items}}}})};
  });
  await w.refresh(now);assert.equal(w.data.source,'kma');assert.equal(w.data.weather[0].precipitationProb,80);assert.equal(w.data.weather[0].pm25,null);assert.equal(w.data.observations.length,2);
  assert.equal(urls[0].searchParams.get('serviceKey'),'decoded+/=');
  assert.ok(urls.some(url=>url.pathname.endsWith('getVilageFcst')));
  assert.ok(urls.some(url=>url.pathname.endsWith('getUltraSrtNcst')));
  for (const url of urls) {
    assert.equal(url.searchParams.get('nx'),'59');
    assert.equal(url.searchParams.get('ny'),'125');
  }
  assert.equal(w.current(now).stale,false);
  // One missed release (3h) plus 30 minutes of retries makes the forecast stale for automation rules.
  assert.equal(w.current(now+3*HOUR+31*60000).stale,true);assert.equal(w.current(now+3*HOUR+31*60000).weather.length,0);
});

// Fake KMA: forecasts per release (base_time → {fcstTime: [temp, humidity, pop]}) and observations per hour.
function kma(forecasts, observations, calls) {
  return async url => {
    const base=url.searchParams.get('base_time');
    calls.push(`${url.pathname.split('/').at(-1)} ${base}`);
    let items;
    if (url.pathname.endsWith('getVilageFcst')) {
      items=Object.entries(forecasts[base]||{}).flatMap(([fcstTime,values])=>['TMP','REH','POP'].map((category,i)=>({category,fcstDate:'20261118',fcstTime,fcstValue:String(values[i])})));
    } else {
      const o=observations[base];
      if (!o) return {ok:true,json:async()=>({response:{header:{resultCode:'03'}}})};
      items=[{category:'T1H',obsrValue:String(o[0])},{category:'REH',obsrValue:String(o[1])}];
    }
    return {ok:true,json:async()=>({response:{header:{resultCode:'00'},body:{items:{item:items}}}})};
  };
}

test('past hours use observations, the current hour falls back to the previous release, future hours use the forecast',async()=>{
  const calls=[];
  const at=t=>Date.parse(`2026-11-18T${t}:00+09:00`);
  const w=new WeatherService({kmaKey:'k',kmaNx:'60',kmaNy:'127'},kma({
    '1100':{'1300':[20,50,30],'1400':[21,50,30],'1500':[22,50,30]},
    '1400':{'1500':[10,40,0],'1600':[11,40,10]},
  },{'1200':[12,45],'1300':[13,46],'1400':[14,47]},calls));
  // 14:20: the 14:00 release has no 14:00 row and the 14:00 observation is not published yet (HH:40).
  await w.refresh(at('14:20'));
  let d=w.outdoor(at('14:20'));
  const slot=(r,t)=>r.hourly.find(s=>s.time===new Date(at(t)).toISOString());
  assert.deepEqual([d.temp,d.humidity,d.precipitationProb],[21,50,30]);
  assert.deepEqual([slot(d,'14:00').temp,slot(d,'14:00').precipitationProb],[21,30]);
  assert.deepEqual([slot(d,'13:00').temp,slot(d,'13:00').humidity,slot(d,'13:00').precipitationProb],[13,46,null]);
  assert.deepEqual([slot(d,'15:00').temp,slot(d,'15:00').precipitationProb],[10,0]);
  assert.equal(d.publishedAt,new Date(at('14:00')).toISOString());
  assert.deepEqual(calls.sort(),['getUltraSrtNcst 1200','getUltraSrtNcst 1300','getVilageFcst 1100','getVilageFcst 1400']);
  // Nothing new is due five minutes later: no API calls.
  calls.length=0;await w.refresh(at('14:25'));assert.deepEqual(calls,[]);
  // 14:45: only the current hour's observation is new; it replaces the forecast temperature, rain probability stays.
  await w.refresh(at('14:45'));assert.deepEqual(calls,['getUltraSrtNcst 1400']);
  d=w.outdoor(at('14:45'));
  assert.deepEqual([d.temp,d.humidity,d.precipitationProb],[14,47,30]);
  // 17:20: the 17:00 release is due; previous release 14:00 fills 17:00 if needed; 15:00 and 16:00 observations are fetched.
  calls.length=0;await w.refresh(at('17:20'));
  assert.deepEqual(calls.sort(),['getUltraSrtNcst 1500','getUltraSrtNcst 1600','getVilageFcst 1400','getVilageFcst 1700']);
});

test('a failed forecast is retried on the next refresh instead of waiting for the next release',async()=>{
  const calls=[];let down=true;
  const fake=kma({'1400':{'1500':[10,40,0]},'1100':{'1400':[21,50,30]}},{},calls);
  const w=new WeatherService({kmaKey:'k'},async url=>{if(down&&url.pathname.endsWith('getVilageFcst'))throw Error();return fake(url);});
  const now=Date.parse('2026-11-18T14:20:00+09:00');
  await w.refresh(now);assert.equal(w.current(now).stale,true);assert.match(w.outdoor(now).message,/기상청/);
  down=false;await w.refresh(now+5*60000);
  assert.equal(w.current(now+5*60000).stale,false);assert.doesNotMatch(w.outdoor(now+5*60000).message??'',/기상청/);
});
