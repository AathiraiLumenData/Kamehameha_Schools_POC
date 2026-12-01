#!/bin/bash
# Starts backend + frontend. All output goes to logs/logs.txt. Ctrl+C stops both.

cd "$(dirname "$0")"
mkdir -p logs

echo "=== started $(date) ===" >> logs/logs.txt

(cd backend && PYTHONIOENCODING=utf-8 .venv/Scripts/python -m uvicorn main:app --port 8000 >> ../logs/logs.txt 2>&1) &
(cd frontend && NO_COLOR=1 npm run dev >> ../logs/logs.txt 2>&1) &

echo "Backend:  http://localhost:8000"
echo "Frontend: http://localhost:5173"
echo "Logs:     logs/logs.txt   (Ctrl+C to stop)"

trap "kill 0" EXIT
wait
