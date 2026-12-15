CLUSTER_NAME := erd
KIND_CONFIG  := deploy/kind/cluster.yaml
CONTEXT      := kind-$(CLUSTER_NAME)
SERVER_IMAGE := crdt-server:dev
CLIENT_IMAGE := crdt-client:dev
WORKER_IMAGE := crdt-worker:dev
KEDA_VERSION := 2.21.1
# kubectl이 붙는 API 서버 주소. 다른 PC에서 접속하려면 이 PC의 IP를 줌: make up API_ADDRESS=192.168.0.10
API_ADDRESS  := 127.0.0.1
# 다른 PC로 옮길 kubectl 접속 파일 (인증서가 들어 있으므로 git에 올리지 않음, .gitignore)
KUBECONFIG_OUT := erd-kubeconfig.yaml
# 실험 3 편집 서버 파드 수 (make exp-a PODS=4)
PODS         ?= 2

.PHONY: up down status server deploy reset grafana client worker keda hpa hpa-off kubeconfig exp-a exp-b exp-b2

up:
	@kind get clusters 2>/dev/null | grep -qx $(CLUSTER_NAME) || \
		sed 's/apiServerAddress: 127.0.0.1/apiServerAddress: $(API_ADDRESS)/' $(KIND_CONFIG) | kind create cluster --config=-
	kubectl --context $(CONTEXT) wait --for=condition=Ready nodes --all --timeout=180s
	kubectl --context $(CONTEXT) get nodes

# 다른 PC(부하 생성 PC)에서 쓸 kubectl 접속 파일. make up API_ADDRESS=<IP>로 만든 클러스터에서만 다른 PC가 쓸 수 있음
kubeconfig:
	kind get kubeconfig --name $(CLUSTER_NAME) > $(KUBECONFIG_OUT)
	@grep -m1 'server:' $(KUBECONFIG_OUT)
	@echo "$(KUBECONFIG_OUT)을 부하 생성 PC로 옮겨 KUBECONFIG로 지정 (위 server가 127.0.0.1이면 다른 PC에서는 접속 안 됨)"

down:
	kind delete cluster --name $(CLUSTER_NAME)

status:
	kubectl --context $(CONTEXT) get nodes -o wide
	kubectl --context $(CONTEXT) get pods -A

server:
	docker build -t $(SERVER_IMAGE) ./server
	kind load docker-image $(SERVER_IMAGE) --name $(CLUSTER_NAME)
	@kubectl --context $(CONTEXT) get deployment editor >/dev/null 2>&1 && kubectl --context $(CONTEXT) rollout restart deployment/editor || true

deploy:
	kubectl --context $(CONTEXT) apply -k deploy/k8s

grafana:
	@echo "대시보드: http://localhost:3000/d/erd-editor (Ctrl+C로 종료)"
	kubectl --context $(CONTEXT) port-forward svc/grafana 3000:3000

reset:
	@kubectl --context $(CONTEXT) delete scaledobject editor --ignore-not-found 2>/dev/null || true
	kubectl --context $(CONTEXT) delete -k deploy/k8s --ignore-not-found
	kubectl --context $(CONTEXT) delete pvc data-redis-0 data-minio-0 data-prometheus-0 --ignore-not-found

client:
	docker build -t $(CLIENT_IMAGE) ./client
	kind load docker-image $(CLIENT_IMAGE) --name $(CLUSTER_NAME)
	@kubectl --context $(CONTEXT) get deployment client >/dev/null 2>&1 && kubectl --context $(CONTEXT) rollout restart deployment/client || true

worker:
	docker build -t $(WORKER_IMAGE) ./worker
	kind load docker-image $(WORKER_IMAGE) --name $(CLUSTER_NAME)
	@kubectl --context $(CONTEXT) get deployment snapshot-worker >/dev/null 2>&1 && kubectl --context $(CONTEXT) rollout restart deployment/snapshot-worker || true

keda:
	kubectl --context $(CONTEXT) apply --server-side -f https://github.com/kedacore/keda/releases/download/v$(KEDA_VERSION)/keda-$(KEDA_VERSION).yaml
	kubectl --context $(CONTEXT) -n keda wait --for=condition=Available deployment --all --timeout=180s

hpa:
	kubectl --context $(CONTEXT) apply -f deploy/hpa/scaledobject.yaml

# KEDA를 설치하지 않은 클러스터에는 ScaledObject 종류가 없어 delete가 오류로 끝나므로 넘어감 (HPA는 원래 꺼져 있음)
hpa-off:
	@kubectl --context $(CONTEXT) delete scaledobject editor --ignore-not-found 2>/dev/null || true
	kubectl --context $(CONTEXT) scale deployment/editor --replicas=2

# 실험 3: 방식 전환 + 편집 서버 파드 수 고정
# exp-a: 임의 분산 + 전체 전파, exp-b: 제안 방식 (make deploy와 같음), exp-b2: 제안 방식에서 HAProxy 상한만 2배
exp-a:  EXP_DIR := deploy/exp3-a
exp-b:  EXP_DIR := deploy/k8s
exp-b2: EXP_DIR := deploy/exp3-b2
exp-a exp-b exp-b2:
	@kubectl --context $(CONTEXT) delete scaledobject editor --ignore-not-found 2>/dev/null || true
	kubectl --context $(CONTEXT) apply -k $(EXP_DIR)
	kubectl --context $(CONTEXT) scale deployment/editor --replicas=$(PODS)
	kubectl --context $(CONTEXT) rollout status deployment/haproxy --timeout=300s
	kubectl --context $(CONTEXT) rollout status deployment/editor --timeout=300s
	@echo "HAProxy 갱신 대기 10초"
	@sleep 10
