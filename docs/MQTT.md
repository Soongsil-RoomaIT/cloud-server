# MQTT 연결 계약

## 현재 팀 Edge와 연결

`.env`: `DEMO_MODE=false`, `MQTT_PROTOCOL=edge-agent`, `MQTT_TOPIC_PREFIX=roomcare/room-001`. 실제 브로커와 PostgreSQL 주소도 설정합니다. 디바이스 ID를 바꾸면 prefix를 함께 맞춥니다.

| 토픽 suffix | 방향 | 처리 |
|---|---|---|
| telemetry | Edge→Cloud | Unix 초 measuredAt을 UTC ISO로 변환, 측정 항목별 숫자 범위 검증·저장·브로드캐스트 |
| status | Edge→Cloud | 문자열 online/offline, retained online은 생존 증거로 사용하지 않음 |
| events | Edge→Cloud | occurredAt/type/detail, 모드·복구·현관문·제어 수락·오류 처리 |
| command | Cloud→Edge | actuator/on + commandId/expiresAt, QoS0, retain=false |

측정값은 각각 null이거나 생략될 수 있습니다. 최신값과 sensor.update는 누락 항목을 null로 전달합니다. 이력은 항목별로 측정된 값만 평균 내며, 구간 전체가 누락된 항목은 null입니다. 다른 필드가 잘못된 메시지도 거부합니다. 마지막 수신 시간이 10초 경과하면 offline으로 판단합니다. 이 서버의 offline 판정은 라즈베리파이 자체 모드 전환을 보장하지 않습니다.

프론트 기기 ID ↔ 엣지 actuator: window-1 ↔ window, purifier-1 ↔ air_purifier, door-1 ↔ door, dehumidifier-1 ↔ dehumidifier(현재 Edge 미등록). 현관문은 CLOSE만 허용합니다.

`remote_command`는 수락 시각을 기록하며 기기 상태와 명령 성공을 바꾸지 않습니다. `door_closed`의 실제 센서 이벤트는 대응되는 닫기 명령을 완료시킬 수 있습니다. 기존 Edge에는 창문·가전 완료 피드백이 없어 해당 명령은 미확인 타임아웃이 될 수 있습니다. 장비 상태를 확인하기 전 재명령하지 마세요.

## 팀 v1.4 계약

`MQTT_PROTOCOL=roomait-v1`로 선택합니다. 토픽 prefix는 설정값을 그대로 사용합니다. 메시지는 UTF-8 JSON이고 숫자 필드는 숫자입니다. 센서·기기·명령 시각은 UTC ISO 형식이며 이벤트의 `occurredAt`은 Unix 초입니다.

| suffix | 방향 | payload |
|---|---|---|
| sensors | Edge→Cloud | `{measuredAt, temperature, humidity, co2, pm25, pm10, gasDetected}` |
| devices | Edge→Cloud | `{id, state, updatedAt, stateSource?, autoCloseAt?}` |
| status | Edge→Cloud | `{online, offlineMode}` |
| recovery | Edge→Cloud | `{offlineSince, recoveredAt, localActions:[{executedAt,deviceId,state,reason}]}` |
| ack | Edge→Cloud | `{commandId,status:"EXECUTED"\|"FAILED",reason,executedAt,stateSource?}` |
| events | Edge→Cloud | 확장 계약에서는 `door_auto_close_scheduled`, `door_auto_close_due`, `gas_detected`, `gas_cleared` 처리 |
| commands | Cloud→Edge | `{commandId,deviceId,action,reason,issuedAt,expiresAt}` |

두 MQTT 모드에서 현관문 예약 이벤트는 `{occurredAt, type:"door_auto_close_scheduled", detail:{autoCloseAt}}` 형식입니다. `occurredAt`은 Unix 초이고 `detail.autoCloseAt`은 Unix 초 또는 ISO 시각입니다. 예약을 취소하면 `null`을 보냅니다. 문이 열린 채 예정 시각이 지나면 엣지가 `{occurredAt, type:"door_auto_close_due", detail:{autoCloseAt}}`(닫기 신호)를 한 번 보내고, 클라우드는 문이 아직 열려 있으면 "현관문 닫기 신호를 보냈습니다" 알림(`door.close_signal`)을 만듭니다. 문 서보가 없어 실제 닫힘은 확인하지 않습니다(SAD v1.12 2.3). `devices`에서 현관문만 선택 필드 `autoCloseAt`에 ISO 시각 또는 `null`을 보낼 수 있습니다. 조회와 WebSocket은 UTC ISO 시각을 반환합니다.

팀 v1.4는 `MQTT_PROTOCOL=roomait-v1`를 사용합니다. `gasDetected`는 `true`, `false` 또는 `null`입니다. 가스 이벤트는 `events`의 `{occurredAt, type, detail:{}}` 형식으로 오며 `occurredAt`은 Unix 초입니다. 클라우드는 가스 이벤트를 알리고 감지 중 창문 닫기를 막습니다.

확장 명령은 QoS1·retain=false입니다. Edge가 commandId를 영속 중복 차단하고 expiresAt을 검사해야 합니다. 연결 시작 시 상태/기기 스냅샷을 non-retained로 재발행하고 센서 또는 상태 신호를 5초 이내 주기로 보내세요. LWT status는 `{online:false,offlineMode:true}`를 retained로 지정할 수 있습니다. retained 과거 데이터는 실시간 생존으로 처리하지 않습니다.

단절 후에는 recovery를 status보다 먼저 또는 2초 이내 보내세요. 상세 리포트가 없으면 서버가 빈 localActions 복구 이벤트를 한 번 보냅니다. 늦게 온 상세 리포트는 중복 복구 팝업 없이 상태/알림 기록에 반영합니다. localActions는 실제 완료한 동작만 넣습니다.

명령 5초 타임아웃은 기본 설정이며 모터의 완전 도달 시간과 NFR-02의 동작 시작 시간은 별개입니다. 테스트 후 시작/완료 ACK를 분리하고 COMMAND_TIMEOUT_MS와 프론트 대기시간(현재 20초)을 함께 조정해야 합니다.

브로커 운영 구성은 기기별 인증·topic ACL·TLS가 필요합니다. 제공된 compose는 외부 Pi가 직접 접근할 수 없는 localhost 개발용입니다.
