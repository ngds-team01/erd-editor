# erd-editor
CRDT 기반 고가용성 실시간 협업 ERD 편집기 (차세대분산시스템 Team 01)


## 폴더 구조

- `client/` : ERD 편집기
- `server/` : 편집 서버
- `worker/` : 스냅샷 워커
- `loadtest/` : 부하 봇, 수렴 검증
- `deploy/` : kustomize, kind, HPA
- `monitoring/` : Prometheus, Grafana
- `docs/` : contracts.md, ADR



## 작업 규칙
- main에 직접 push 불가
- `feat/기능명`, `fix/버그명` 브랜치에서 작업 후 PR
- 1명 승인 후 squash merge


## 실행 방법

### 로컬 클러스터 (kind)

**1. 설치** (Docker, kind v0.33.0, kubectl, make, 부하 테스트에는 Node 20.19 이상)

**Linux · WSL2 · VM (Ubuntu)**
```bash
sudo apt-get update && sudo apt-get install -y curl git make
# kind 설치
curl -Lo kind https://github.com/kubernetes-sigs/kind/releases/download/v0.33.0/kind-linux-amd64
sudo install kind /usr/local/bin/kind && rm kind
# kubectl 설치
curl -LO "https://dl.k8s.io/release/$(curl -Ls https://dl.k8s.io/release/stable.txt)/bin/linux/amd64/kubectl"
sudo install kubectl /usr/local/bin/kubectl && rm kubectl
```

**macOS**
- Docker Desktop 설치 후 실행, make가 없으면 `xcode-select --install`
  ```bash
  brew install kind kubectl
  ```
- 접속: 브라우저에서 `localhost:8088`

**WSL2 (Windows)**
- Docker Desktop 설치 → Settings → Resources → WSL integration에서 Ubuntu 켜기
- cgroup v2 설정: `C:\Users\사용자이름\.wslconfig`에 아래 두 줄 추가 → PowerShell에서 `wsl --shutdown` → Docker Desktop 다시 실행
  ```
  [wsl2]
  kernelCommandLine = cgroup_no_v1=all systemd.unified_cgroup_hierarchy=1
  ```
- 접속: 브라우저에서 `localhost:8088`

**VM (Ubuntu 22.04 이상)**
- CPU 4코어, 메모리 8GB 이상, 네트워크 브리지 모드
- Docker 설치: `curl -fsSL https://get.docker.com | sh && sudo usermod -aG docker $USER` 후 재로그인
- 접속: PC 브라우저에서 `<VM IP>:8088`
- 대시보드: `make grafana` 대신 아래 명령 실행 → PC 브라우저에서 `<VM IP>:3000/d/erd-editor`
  ```
  kubectl --context kind-erd port-forward --address 0.0.0.0 svc/grafana 3000:3000
  ```

**2. 실행** (저장소 최상위 폴더에서)
```bash
git clone https://github.com/ngds-team01/erd-editor.git && cd erd-editor
make up      # 클러스터 생성 (노드 4개, Kubernetes v1.37.0)
make server  # 서버 이미지 빌드 → 클러스터에 넣기
make client  # 클라이언트 이미지 빌드 → 클러스터에 넣기
make worker  # 워커 이미지 빌드 → 클러스터에 넣기
make deploy  # Redis, MinIO, 편집 서버, 클라이언트, 스냅샷 워커, HAProxy, Prometheus, Grafana 배포
make status  # 상태 확인 (파드가 모두 Running·Completed면 완료, 처음엔 1~2분 걸림)
             # minio-create-bucket이 MinIO가 뜨기 전에 실행되어 한 번 재시작(RESTARTS 1)하는 것은 정상
curl -i localhost:8088/readyz   # 첫 줄이 200 OK면 접속 성공
make grafana # 대시보드 → http://localhost:3000/d/erd-editor (Ctrl+C로 종료)
make reset   # 배포 삭제 + 데이터 초기화
make down    # 클러스터 삭제
```

**3. 자동 확장 (HPA)** (기본은 꺼짐)
- WebSocket 연결 수에 따라 편집 서버 파드 2~8개 (파드당 30개 기준, HPA 허용 오차 10% 때문에 파드당 평균 33개를 넘으면 늘고 27개 아래로 내려가면 줄어듦)
```bash
make keda     # KEDA 설치 (클러스터마다 한 번)
make hpa      # 켜기
make hpa-off  # 끄기 → 파드 2개로 복귀
kubectl --context kind-erd get hpa   # TARGETS = 파드당 평균 연결 수 / 30
```
- 실험 중 파드 수를 고정하려면 `make hpa-off`
- 늘릴 때: 기존 연결은 옮기지 않음 (새 파드는 새 연결만 받음)
- 줄일 때: 연결이 줄고 5분 뒤. 없어지는 파드의 연결은 자동 재접속
- 켜 둔 채 `make deploy` 하면 파드 수가 잠깐 2개로 돌아감
