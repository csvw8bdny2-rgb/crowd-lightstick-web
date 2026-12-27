# crowd-lightstick

휴대폰 화면을 원격으로 동기화해 응원봉처럼 색상 연출을 하는 단독 웹 서비스입니다.
Go 백엔드 + 바닐라 HTML/CSS/JS 프런트엔드(바이너리에 `//go:embed`로 내장), 외부 CDN·폰트·QR API 없음.

## 화면
- 연출자 콘솔: `/` — 방 만들기(4자리 코드 + 운영자 토큰), 운영자 재입장, 자체 생성 QR(SVG), 참여 주소 복사, 접속 관객 수(전체/A/B/C/D/미지정),
  단색·그라데이션·펄스·스트로브(최대 3.0Hz)·구역별 색상·웨이브·암전(Space), 큐 프리셋(숫자키 1~9, 사용자 큐 저장/삭제)
- 관객 참여: `/join/<방코드>` 또는 `/join` — 구역 선택, 전체화면(가능한 경우), 화면 켜짐 유지(Wake Lock), 화면 탭 시 HUD 3초 표시, 자동 재접속

## 빌드 / 실행
```bash
cd /workspace/crowd-lightstick
go test -race ./...
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o bin/crowd-lightstick ./cmd/server
PORT=8090 ./bin/crowd-lightstick
```

## 환경 변수
| 변수 | 기본값 | 설명 |
| --- | --- | --- |
| PORT | 8090 | 수신 포트 |
| HOST | 0.0.0.0 | 수신 주소 (리버스 프록시 뒤에서는 127.0.0.1 권장) |
| BASE_URL | (요청 Host) | QR·참여 주소에 쓸 공개 주소, 예: https://lights.example.com |
| ALLOWED_ORIGINS | (동일 출처만) | 추가로 허용할 WebSocket Origin, 쉼표 구분 |
| TRUST_PROXY | 0 | 1이면 X-Forwarded-For / X-Forwarded-Proto 신뢰 (신뢰 프록시 뒤에서만) |
| MAX_ROOMS | 500 | 동시 활성 방 최대 수 |
| MAX_CLIENTS_PER_ROOM | 3000 | 방당 최대 연결 수 |
| ROOM_IDLE_TTL_MIN | 180 | 접속자 없는 방 자동 삭제까지의 유휴 시간(분) |

상태(방·큐)는 메모리에만 저장되며 재시작하면 초기화됩니다.

## Linux 서버 배포
```bash
# 개발 머신에서 linux/amd64 빌드 (ARM 서버면 GOARCH=arm64)
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o bin/crowd-lightstick ./cmd/server
sudo mkdir -p /opt/crowd-lightstick
sudo cp bin/crowd-lightstick /opt/crowd-lightstick/
sudo cp deploy/crowd-lightstick.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now crowd-lightstick
curl -s http://127.0.0.1:8090/healthz
# 리버스 프록시: deploy/Caddyfile.example 또는 deploy/nginx.conf.example 참고
```
