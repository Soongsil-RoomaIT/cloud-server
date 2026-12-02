const { createHash } = require('node:crypto');
const v = require('./validation');
const ids = { window: 'window-1', air_purifier: 'purifier-1', door: 'door-1', dehumidifier: 'dehumidifier-1' };
const names = Object.fromEntries(Object.entries(ids).map(([a,id])=>[id,a]));

function unix(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value * 1000 > Date.now()+30000) throw new v.ApiError(400,'잘못된 Unix 시각입니다.');
  return new Date(value * 1000).toISOString();
}

const doorScheduleType = 'door_auto_close_scheduled';
// Edge counted the open-door timer to the end: the closing signal (SAD v1.12 2.3, ADR-010).
const doorDueType = 'door_auto_close_due';
const gasEventTypes = new Set(['gas_detected', 'gas_cleared']);

function scheduledClose(detail, occurredAt) {
  const value = Object.hasOwn(detail, 'autoCloseAt') ? detail.autoCloseAt : detail.auto_close_at;
  if (value === null) return null;
  const ms = typeof value === 'number' ? value * 1000 : Date.parse(v.timestamp.parse(value));
  if (!Number.isFinite(ms) || ms < Date.parse(occurredAt) || ms > 8.64e15) {
    throw new v.ApiError(400, '현관문 자동 닫기 예약 시각이 올바르지 않습니다.');
  }
  return new Date(ms).toISOString();
}

function commandForEdge(command) {
  if (!names[command.deviceId]) throw new Error('Unsupported actuator');
  // New fields are ignored by today's edge. It must implement expiration and
  // persistent commandId deduplication before real unattended control is enabled.
  return { actuator: names[command.deviceId], on: ['OPEN','ON'].includes(command.action), commandId: command.commandId, expiresAt: command.expiresAt };
}

function handleLegacy(service, kind, payload, packet = {}) {
  return service.run(async () => {
    const now=Date.now(), state=service.state;
    if (kind==='status') {
      if (!['online','offline'].includes(payload)) throw new v.ApiError(400,'잘못된 엣지 상태');
      if (payload==='offline') service.offline(now);
      else if (!packet.retain) service.touch(false,now);
      return;
    }
    if (packet.retain) return;
    if (kind==='telemetry') {
      const measuredAt=unix(payload?.measuredAt);
      if (Date.parse(measuredAt)<now-8*86400000) return;
      const r=v.reading.parse({...payload,measuredAt});
      await service.store.insert(r); service.touch(undefined,now); state.sensorIssue=null;
      service.updateLatest(r);
      service.evaluate(now);return;
    }
    if (kind!=='events') throw new v.ApiError(400,'알 수 없는 엣지 토픽');
    const event=v.z.object({occurredAt:v.z.number(),type:v.z.string().min(1).max(80),detail:v.z.record(v.z.string(),v.z.unknown())}).strict().parse(payload);
    const at=unix(event.occurredAt), detail=event.detail;
    const key=createHash('sha256').update(JSON.stringify(event)).digest('hex');
    if (state.legacy.seen.includes(key)) return;
    state.legacy.seen.push(key);
    const fresh=now-Date.parse(at)<15000;
    if (fresh) service.touch(undefined,now);
    if (event.type==='mode_changed') {
      if (!['online','offline'].includes(detail.mode)) throw new v.ApiError(400,'잘못된 엣지 모드');
      if (detail.mode==='offline') state.legacy.offlineSince=at;
      if (fresh) { state.edge.offlineMode=detail.mode==='offline';service.event('edge.status',state.edge); }
    } else if (event.type==='reconnected') {
      const duration=detail.offline_seconds;
      if (duration != null && (typeof duration!=='number'||!Number.isFinite(duration)||duration<0)) throw new v.ApiError(400,'잘못된 복구 시간');
      const offlineSince=state.legacy.offlineSince || (typeof duration==='number'?new Date(Date.parse(at)-duration*1000).toISOString():null);
      if (offlineSince && offlineSince<=at) {
        service.reportRecovery({ offlineSince, recoveredAt: at, localActions: [] },
          '엣지 연결이 복구되었습니다. 로컬 제어의 실행 완료 내역은 아직 확인되지 않았습니다.');
        state.offlineSince = null;
      }
      state.legacy.offlineSince=null;
    } else if (gasEventTypes.has(event.type)) {
      service.reportGasEvent(event.type === 'gas_detected', at);
    } else if (event.type === doorScheduleType) {
      service.reportDoorSchedule(at, scheduledClose(detail, at));
    } else if (event.type === doorDueType) {
      service.reportDoorCloseSignal(at);
    } else if (['door_opened','door_closed'].includes(event.type)) {
      const target=event.type==='door_opened'?'OPEN':'CLOSED';service.applyDevice(service.device('door-1'),target,at);
      const c=state.commands.find(c=>c.deviceId==='door-1'&&c.status==='PENDING'&&c.action==='CLOSE'&&at>=c.createdAt&&at<=c.expiresAt);
      if(target==='CLOSED'&&c)service.finish(c,'EXECUTED','현관문 센서에서 닫힘 확인',at);
    } else if (['remote_command','auto_control','actuator_error'].includes(event.type)) {
      const id=ids[detail.actuator];
      if(!id||typeof detail.on!=='boolean')throw new v.ApiError(400,'잘못된 액추에이터 이벤트');
      const action=['window','door'].includes(detail.actuator)?(detail.on?'OPEN':'CLOSE'):(detail.on?'ON':'OFF');
      const c=state.commands.find(c=>c.deviceId===id&&c.action===action&&c.status==='PENDING'&&at>=c.createdAt&&at<=c.expiresAt);
      if(event.type==='actuator_error'&&c)service.finish(c,'FAILED','엣지가 액추에이터 오류를 보고했습니다.',at);
      else if(event.type==='remote_command'&&c){c.acceptedAt=at;c.reason='엣지가 명령을 수락했습니다. 실제 완료 확인 대기 중입니다.';}
      else if (event.type === 'auto_control') service.notify(`${service.device(id).name}: 엣지 로컬 제어 요청 접수 (실제 완료 미확인)`, {
        title: '엣지 로컬 제어 요청', type: 'device.command.requested', data: { deviceId: id, action },
      });
    } else if(event.type==='sensor_error')state.sensorIssue='엣지가 센서 오류를 보고했습니다.';
    else if(event.type==='sensor_recovered')state.sensorIssue=null;
    service.evaluate(now);
  });
}

module.exports = { handleLegacy, commandForEdge, doorScheduleType, doorDueType, gasEventTypes };
