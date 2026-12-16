# Run this in the Instance folder, after npm install. It makes one ConfigMap for each dashboard, in the
# namespace of Grafana, with the label that the Grafana sidecar loads. Run it again after each change
# of the Kit version.
for file in node_modules/@jr2/orchestrator/dashboards/*.json; do
  kubectl -n monitoring create configmap "$(basename "$file" .json)" --from-file="$file" \
    --dry-run=client -o yaml \
    | kubectl label --local -f - grafana_dashboard=1 -o yaml \
    | kubectl apply --server-side -f -
done
