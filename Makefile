CLUSTER_NAME := erd
KIND_CONFIG  := deploy/kind/cluster.yaml
CONTEXT      := kind-$(CLUSTER_NAME)
SERVER_IMAGE := crdt-server:dev
CLIENT_IMAGE := crdt-client:dev
WORKER_IMAGE := crdt-worker:dev
KEDA_VERSION := 2.21.1

.PHONY: up down status server deploy reset grafana client worker keda hpa hpa-off

up:
	@kind get clusters 2>/dev/null | grep -qx $(CLUSTER_NAME) || kind create cluster --config $(KIND_CONFIG)
	kubectl --context $(CONTEXT) wait --for=condition=Ready nodes --all --timeout=180s
	kubectl --context $(CONTEXT) get nodes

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

hpa-off:
	kubectl --context $(CONTEXT) delete -f deploy/hpa/scaledobject.yaml --ignore-not-found
	kubectl --context $(CONTEXT) scale deployment/editor --replicas=2
