# 브라우저 라이브: 스트리밍 방식 전환 작업 지시서

구현자는 이 문서를 그대로 따른다. 여기 없는 기능을 추가하지 않는다. 전제가 틀린 것을 발견하면 우회하지 말고 멈추고 보고한다.

## 1. 목표

맥 앱의 라이브(브라우저·창·화면)를 유튜브 방송처럼 보낸다.

1. 방송하는 맥이 영상을 **2초 조각 파일로 디스크에 녹화**한다. 네트워크 상태는 녹화에 영향을 주지 않는다.
2. 조각을 **순서대로, 성공할 때까지** 서버에 올린다. 회선이 느리면 늦게 도착할 뿐 버리지 않는다.
3. 서버는 조각이 충분히 쌓이면 재생을 시작한다. **재생 위치는 서버가 정하고 방 전원이 같은 위치를 본다.**
4. 조각이 모자라면 방 전체가 함께 멈췄다가, 쌓이면 **멈춘 곳부터 이어서** 재생한다. 건너뛰지 않는다.
5. 화질 변경은 조각 단위로 한다. 인코더와 송출은 재시작하지 않는다.

카메라·마이크 통화는 지금처럼 LiveKit(WebRTC)을 쓴다. 건드리지 않는다.

### 사용자가 거부한 것 (다시 넣지 말 것)

- WebRTC로 먼저 보여주다가 버퍼 재생으로 바꾸기. 라이브 타일은 처음부터 끝까지 한 가지 재생기만 쓴다.
- 화질을 바꾸려고 ffmpeg 재시작하기.
- 낮은 화질을 일정 시간 고정하기.
- 라이브 본 영상을 WebRTC로 보내기 (0.1.36 방식, 화질 불량).

### 범위 밖

- Windows 앱과 OBS: 기존 RTMP ingress 경로를 그대로 둔다. 관련 코드를 지우거나 바꾸지 않는다.

## 2. 이미 확인한 사실

- 한 ffmpeg 프로세스(`h264_videotoolbox`)가 세 화질을 동시에 만들 수 있고, 조각이 세 화질 모두 정확히 2.000초로 맞는다 (합성 영상, 20초).
- 조각마다 다른 화질을 섞고 바뀌는 곳에 `#EXT-X-DISCONTINUITY`를 넣은 재생목록을 hls.js 1.7로 재생하면 `waiting` 0회, 오류 0회다. `hls.playingDate`도 연속이다.
- 데스크톱 Chrome은 `canPlayType('application/vnd.apple.mpegurl')`에 `maybe`를 준다. **반드시 `Hls.isSupported()`를 먼저** 검사한다.
- 맥 앱은 시스템에 설치된 `ffmpeg`(Homebrew)를 쓴다. 번들되어 있지 않다.
- 맥 앱은 웹 UI를 `.app`에 번들한다. 웹 배포만으로는 앱 화면이 바뀌지 않는다.

## 3. 전체 흐름

```
ghc-capture → FIFO → ffmpeg(3화질) → 디스크 조각 → SegmentUploader ──HTTPS PUT──▶ API
                                                                               │ 디스크 보관 + 재생 위치 결정
방 참가자 ◀── hls.js: 재생목록/조각 GET ─────────────────────────────────────────┤
          ◀── socket `live:playout`: 지금 재생할 위치 ───────────────────────────┘
```

화질(variant):

| 이름 | 해상도 | 영상 비트레이트 |
|---|---|---|
| `high` | 1080p (캡처 원본) | 4000k |
| `mid` | 1080p (캡처 원본) | 2500k |
| `low` | 720p | 1200k |

오디오는 모두 AAC 128k 48kHz.

용어: **미디어 시각**(ms)은 라이브 시작을 0으로 하고 조각 길이를 더해 가는 값이다. 벽시계가 아니다.

## 4. 데스크탑 (`ghc_desktop`)

### 4.1 `src/main/live/segmentEncoder.ts` (신규)

`FfmpegPusher`와 같은 외형(`start()`, `kill()`, `'exit'`, `'log'`)에 `'segment'` 이벤트를 더한다: `{ index, durationMs, files: { high, mid, low } }`.

- 입력 인자(FIFO, `-use_wallclock_as_timestamps 1`, 비디오→오디오 순서)와 `aresample=async=1`, `-max_interleave_delta 1000000`, `-fps_mode cfr`는 `rtmp/pusher.ts`와 똑같이 둔다. 순서를 바꾸면 FIFO가 교착된다.
- `filter_complex`: crop(`cropTop`이 있을 때) → `split=3` → `low`만 `scale=-2:720`. 원본 높이가 720 이하면 `low`도 원본 크기로 둔다.
- 화질별 `-b:v`, `-maxrate` = 같은 값, `-bufsize` = 값의 2배. `-profile:v high -pix_fmt yuv420p -g 60 -force_key_frames "expr:gte(t,n_forced*2)"`.
- 출력: `-f hls -hls_time 2 -hls_list_size 30 -hls_flags independent_segments+temp_file -var_stream_map "v:0,a:0 v:1,a:1 v:2,a:2"`. 오디오가 없으면 `a:`와 오디오 map을 뺀다.
- 출력 폴더: `os.tmpdir()` 아래 `ghc-live-seg-<uuid>/<유닛 번호>/`. 라이브가 끝나면 지운다. 앱 시작 시 남아 있는 `ghc-live-seg-*`도 지운다.
- 세 화질의 재생목록을 250ms마다 읽어, **세 곳 모두에 나타난** 조각만 순서대로 `'segment'`로 알린다. 길이는 `EXTINF` 값을 쓴다.

### 4.2 `src/main/live/segmentUploader.ts` (신규)

라이브 한 번에 하나. 캡처·인코더가 재시작해도 계속 살아 있고, `seq`는 0부터 이어진다. 인코더가 재시작한 뒤 첫 조각은 `disc=1`로 보낸다.

- `liveId`(uuid)는 LIVE를 누를 때마다 새로 만든다.
- 요청: `PUT {apiBase}/live/{slug}/{liveId}/{seq}/{variant}?dur=<ms>&disc=<0|1>&title=<제목>`, `Authorization: Bearer <uploadToken>`, 본문은 `.ts` 바이트. Node `https` + keep-alive 에이전트 1개, 동시 전송 1개.
- 실패 시(네트워크 오류, 5xx, 429, **8초 동안 한 바이트도 못 보냄**) 0.5→1→2→3초 간격으로 무한 재시도. 재시도할 때 화질을 다시 고른다. 401/403은 재시도하지 않고 오류로 끝낸다.
- 업로드가 끝난 조각의 파일은 세 화질 모두 지운다.
- 대기열이 10분을 넘으면 가장 오래된 것부터 버리고 다음 조각을 `disc=1`로 보낸다. 디스크 보호용 상한이다.
- 시청자용 `low`: 서버 응답이 `{ needLow: true }`이고 본 화질이 `low`가 아니고 대기열이 1개 이하일 때만, 그 `seq`의 `low`를 **본 화질보다 먼저** 올린다. 실패해도 재시도하지 않고 본 화질로 넘어간다.

화질 선택 (조각마다):

- 시작은 `high`.
- 대기열이 3개 이상이면 한 단계, 6개 이상이면 바로 `low`로 내린다. 한 단계 내린 뒤에는 조각 2개를 보낼 때까지 다시 내리지 않는다.
- 대기열이 1개 이하인 상태로 연속 10개를 보냈고, 최근 5개의 실측 속도 평균이 윗 단계 비트레이트의 1.2배 이상이면 한 단계 올린다. 올린 뒤 5개 안에 다시 내려가면 다음 상향까지 필요한 연속 개수를 2배로 늘린다(최대 60). 상향에 성공하면 10으로 되돌린다.
- 전송 속도는 대기열이 1개 이하일 때 `max(현재 화질 비트레이트 × 1.6, 윗 단계 비트레이트 × 1.5)`로 제한해서 (상향 조건을 측정할 수 있어야 한다)(16KB씩 나눠 쓰기) 같은 회선을 쓰는 통화 음성을 밀어내지 않는다. 2개 이상이면 제한하지 않는다.

로그: 화질이 바뀔 때와 30초마다 `[live-seg] seq= variant= queue= mbps= retries=` 한 줄.

### 4.3 `controller.ts`, `types.ts`, `preload.ts`, `main.ts`

- `LiveDestination`에 `segment?: { apiBase, slug, uploadToken }`를 추가하고, 이것이 있으면 `SegmentEncoder` + `SegmentUploader`를 쓴다. `rtmpUrl` 경로는 그대로 둔다.
- 캡처·인코더 재시작 로직은 지금 것을 쓴다. 업로드 실패는 재시작 사유가 **아니다**.
- 라이브 중지: 인코더를 멈추고 업로더를 버린 뒤 `POST {apiBase}/live/{slug}/{liveId}/end`(5초 제한). 남은 대기열은 올리지 않는다.
- preload의 darwin 전용 `onPublish`를 지우고 `segmentLive: true`를 넣는다.
- 삭제: `webrtcSender.ts`, `LiveRoom`, `LivePublishJob`, `live:publish`/`live:unpublish`.
- LIVE 버튼 두 번 눌러 끄기와 중지 로그는 유지한다.

## 5. 서버 (`ghc_service/backend`)

### 5.1 `src/services/liveStream.ts` (신규)

메모리에 방별 상태, 디스크(`LIVE_SEGMENT_DIR`, 기본 `/tmp/ghc-live`)에 조각을 둔다. 서버 시작 시 폴더를 비운다. 트랜스코딩은 하지 않는다.

```ts
interface Live {
  slug: string; liveId: string; title: string;
  segments: { seq: number; startMs: number; durMs: number; disc: boolean; main: Variant; hasLow: boolean }[];
  endMs: number;                 // 받은 미디어의 끝
  state: 'buffering' | 'playing';
  posMs: number; posAt: number;  // posAt(서버 Date.now())에 재생 위치가 posMs
  needLowUntil: number; lastPutAt: number;
}
```

재생 위치 규칙 (500ms 타이머, 상수는 환경변수로 덮을 수 있게):

- 시작: `endMs >= LIVE_START_BUFFER_MS`(기본 16000)이면 위치 0에서 `playing`.
- 재생 중 남은 양(`endMs - 현재 위치`)이 2000 미만이면 그 위치에서 `buffering`.
- `buffering`에서 남은 양이 `LIVE_REFILL_MS`(기본 8000) 이상이면 **그 위치부터** `playing`.
- 5분 동안 조각이 안 오면 라이브를 끝낸다.
- 현재 위치보다 30초 넘게 지난 조각은 지운다.

상태가 바뀔 때마다, 그리고 5초마다 방에 `live:playout`을 보낸다. 방에 들어온 소켓에는 즉시 한 번 보낸다.

```ts
{ liveId, title, state, posMs, posAt, serverNow, masterUrl } | { liveId: null }  // null = 라이브 없음
```

`live:resync`(방장의 "싱크" 버튼): 위치를 `max(현재 위치, endMs - LIVE_START_BUFFER_MS)`로 옮기고 `live:playout`을 보낸다. OBS ingress용 기존 `live:resync` 방송도 유지한다.

### 5.2 `src/routes/live.ts` (신규)

- `POST /rooms/:slug/live-session` (로그인, 방장만): `{ uploadToken }`. JWT에 `{ kind: 'live-upload', slug }`, 12시간. 동시 라이브 한도 검사 포함. 일반 로그인 토큰과 서로 바꿔 쓸 수 없게 `kind`를 양쪽에서 검사한다.
- `PUT /live/:slug/:liveId/:seq/:variant`: 토큰의 slug와 일치해야 한다. `liveId`는 uuid, `variant`는 enum, `seq`는 정수, `dur`는 1~10000으로 검증한다. 경로에 넣기 전에 반드시 검증한다. 본문은 최대 4MB를 임시 파일로 받아 이름을 바꾼다. 길이가 `Content-Length`와 다르면 버린다. 이미 받은 `seq`면 200. 처음 보는 `liveId`면 그 방의 이전 라이브를 끝내고 새로 만든다(API 재시작 후 복구도 이 경로). `low`를 본 화질보다 먼저 올리는 경우에는 파일만 저장하고 `hasLow`로 표시하며, 재생목록에는 **본 화질이 도착했을 때** 넣는다. 응답 `{ needLow }`.
- `POST /live/:slug/:liveId/end`
- `GET /live/:slug/:liveId/master.m3u8`: `main.m3u8`(BANDWIDTH 4400000, RESOLUTION 1920x1080 — 없으면 hls.js가 최저 화질로 정렬한다)과 `low.m3u8`(BANDWIDTH 1400000, RESOLUTION 1280x720).
- `GET /live/:slug/:liveId/{main,low}.m3u8`: `EXT-X-VERSION:6`, `TARGETDURATION` 3, `MEDIA-SEQUENCE`, `DISCONTINUITY-SEQUENCE`(잘려 나간 불연속 수를 센다), `INDEPENDENT-SEGMENTS`. `PROGRAM-DATE-TIME`은 `1970-01-01T00:00:00Z + startMs`로 적는다. **화질이 앞 조각과 다르거나 `disc`면** `EXT-X-DISCONTINUITY`를 넣는다. `low` 목록은 `low`가 없는 조각에 본 화질을 쓴다. 한 번 실린 내용은 바뀌면 안 된다. `low.m3u8` 요청이 오면 `needLowUntil = now + 30000`.
- `GET /live/:slug/:liveId/:seq/:variant.ts`: `Cache-Control: public, max-age=300, immutable`. 재생목록은 `no-store`.
- GET은 추측할 수 없는 `liveId`가 권한 역할을 한다. 로그에 전체 `liveId`를 남기지 않는다.
- `countOtherLives`에 이 방식의 라이브 수를 더한다.
- `/rooms/:slug/live-token`은 0.1.36 사용자를 위해 이번에는 남겨 둔다.

### 5.3 nginx (`deploy/nginx/ghc.conf`)

`ghc-api` 서버 블록에 `location /live/`를 추가한다. `http://172.17.0.1:3000`으로 넘기고 `client_max_body_size 5m`, `proxy_request_buffering off`, `limit_req zone=ghmate_req burst=200 nodelay`. 백엔드 라우터의 실제 접두사(`/api` 여부)를 확인해 경로를 맞춘다. CORS 헤더는 Express 한 곳에서만 붙인다. 앱의 origin은 `file://`(`null`)이다.

## 6. 웹 (`ghc_service/frontend`)

- `lib/livePlayout.ts` (신규): `live:playout`을 받아 store에 둔다. 서버 시계와의 차이는 `serverNow - Date.now()`의 최근 5개 중 최댓값을 쓴다(지연이 가장 적은 표본). `targetMs()`는 `playing`이면 `posMs + (서버 현재 시각 - posAt)`, 아니면 `posMs`.
- `components/room/LivePlayer.tsx` (신규): `FeedCard`가 `<video>`를 직접 다루지 않고 이 훅/컴포넌트에 맡긴다.
  - `Hls.isSupported()`면 hls.js, 아니면 네이티브 HLS(iPhone, `getStartDate()`로 위치 계산).
  - hls.js: `lowLatencyMode: false`, `maxLiveSyncPlaybackRate: 1`, `liveMaxLatencyDurationCount: Infinity`, `maxBufferLength: 60`, `backBufferLength: 30`, `capLevelToPlayerSize: true`, 재시도 횟수는 넉넉히. **hls.js의 자체 라이브 위치 맞춤이 끼어들면 안 된다.**
  - 재생 위치는 `hls.playingDate.getTime()`(= 미디어 시각)이다. 1초마다 목표와 비교: 0.15초 미만이면 배속 1, 1.5초 미만이면 0.95/1.05배속, 그 이상이면 목표로 이동. 개인 회선 때문에 버퍼링 중일 때는 이동을 반복하지 말고 5초에 한 번만 한다.
  - 서버 상태가 `buffering`이면 마지막 화면을 둔 채 일시정지하고 작은 "불러오는 중" 표시를 얹는다. 처음 시작이면 "라이브 준비 중"을 보여준다.
  - 치명적 오류: `NETWORK_ERROR`는 `startLoad()`, `MEDIA_ERROR`는 `recoverMediaError()`, 그래도 안 되면 재생기를 새로 만든다. WebRTC로 넘어가지 않는다.
- `RoomPage.tsx`: 라이브가 있으면 `id: 'live:<slug>'` 타일을 하나 넣는다. 소리·음량·전체화면·스포트라이트는 기존 타일과 같게 동작해야 한다. 자동 재생 차단은 `registerAudioEl`/`playTracked`를 쓴다. 제목은 `title`.
- PiP: `DocumentPipPortal`에는 `forceMuted` 재생기를 하나 더 띄운다. 캔버스 합성 PiP는 `track`이 없으므로 `enterVideoPip(video)`를 쓴다.
- 방송하는 사람도 같은 타일을 같은 위치로 본다. 원본 창은 지금처럼 기본 음소거다.
- `lib/liveDestination.ts`: `segmentLive`면 `live-session`을 호출해 `segment`를 넘긴다. 아니면 기존 ingress.
- 삭제: `livePublisher.ts`, `liveFeed.worker.ts`, `api.createLiveToken`, `main.tsx`의 `installLivePublisher()`. 기존 `obs:` LiveKit 타일은 OBS·Windows용으로 유지한다.
- `diagnostics.ts`의 보고에 라이브 항목을 더한다: 목표와의 차이, 버퍼 길이, `waiting` 횟수, 현재 높이.

## 7. 작업 순서와 확인

사용자가 직접 QA 하므로 나쁜 회선 시험은 하지 않는다. 아래만 확인한다.

1. 서버 → 웹 → 데스크탑 순서로 구현한다.
2. 웹·백엔드·데스크탑 타입 검사와 빌드를 통과시킨다.
3. 로컬에서 한 번 끝까지 돌려 본다: 실제 `SegmentEncoder`+`SegmentUploader` → 로컬 API → 브라우저 재생. 1분 동안 1080p로 재생되고 소리가 나오는지, 멈춤이 없는지, 끄고 다시 켰을 때 이전 영상이 섞이지 않는지 확인한다. 잘못된 토큰의 PUT이 거부되는지도 확인한다.
4. 변경을 커밋한다(push와 배포는 하지 않는다). 확인한 것과 못 한 것을 나눠 보고한다.

배포와 맥 앱 0.1.37 발행은 지시서를 쓴 쪽이 변경을 검토한 뒤 진행한다. 사용자 승인은 받았다.

## 8. 규칙

- 커밋에 에이전트·모델 이름이나 서명을 넣지 않는다. `.env*`는 커밋하지 않는다. 시크릿을 명령줄에 쓰거나 출력하지 않는다.
- 서버 작업 전 `/Users/whrksp126/other/commons/GHMATE_SERVER_GUIDE.md`를 읽는다. `docker compose`는 `ghc_service/`에서 `-p ghc_prod`로 실행한다.
- API 컨테이너의 `network_mode: host`를 유지한다.
- 오래 걸리는 빌드는 보이는 CodingPT 탭(`cpt terminal`)에서 돌린다.
- 사용자에게 보이는 글은 한국어, 로그는 영어. 주석은 이유가 필요한 곳에만 짧게.
