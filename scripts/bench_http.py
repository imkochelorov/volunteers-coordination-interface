"""Local HTTP benchmark. Run after installDist. Creates its own DB and never starts Telegram."""
import argparse
import concurrent.futures
import hashlib
import http.client
import json
import math
import os
from pathlib import Path
import secrets
import sqlite3
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
BOARD = '/api/tasks?blocked=1'
QUESTIONS = '/api/questions?box=outgoing'
STANDARD_PHASES = ('board', 'questions', 'detail', 'poll', 'mixed')


def seed(path, schema, cookie, size):
    with sqlite3.connect(path) as db:
        db.executescript(schema.read_text())
        db.executemany('INSERT INTO users(id,name,roles,created_at) VALUES (?,?,?,?)', (
            (i, f'user-{i}', '["manager"]' if i < 3 else '["volunteer"]', '2026-01-01')
            for i in range(1, 801)))
        db.executemany("INSERT INTO task_groups VALUES (?,'demo','',1,'2026-01-01')",
                       ((i,) for i in range(1, (size + 1) // 2 + 1)))
        db.executemany('INSERT INTO tasks(id,group_id,title,description,author_id,status,created_at,updated_at) '
                       "VALUES (?,?,?,'',1,?,'2026-01-01','2026-01-01')", (
                           (i, (i+1)//2, f'task-{i}', 'queued' if i <= 12 else 'done') for i in range(1, size + 1)))
        db.executemany("INSERT INTO audit(task_id,actor_id,event,created_at) VALUES (?,1,'created','2026-01-01')",
                       ((i,) for i in range(1, size+1)))
        db.executemany('INSERT INTO questions(id,task_id,asked_by,controller_id,source,blocking,state,created_at,updated_at) '
                       "VALUES (?,?,?,?,'web',?,?,'2026-01-01','2026-01-01')", (
                           (i, i, 1 if i <= 12 else 2, 2, int(i <= 12), 'open' if i <= 12 else 'closed')
                           for i in range(1, size + 1)))
        db.executemany("INSERT INTO question_messages(question_id,author_id,body,created_at) VALUES (?,1,?,'2026-01-01')",
                       ((i, f'message-{j}') for i in range(1, size + 1) for j in range(3)))
        db.execute('INSERT INTO sessions VALUES (?,1,?,?)',
                   (hashlib.sha256(cookie.encode()).hexdigest(), 'fixture', int(time.time() * 1000) + 3600000))


def exercise(port, cookie, rate, count, size, phases):
    def request(path, body=None, key=None):
        conn = http.client.HTTPConnection('127.0.0.1', port, timeout=30)
        try:
            headers = {'Cookie': 'coord_session=' + cookie}
            if body is not None:
                headers.update({'Content-Type': 'application/json', 'X-CSRF-Token': 'fixture', 'Idempotency-Key': key})
            conn.request('GET' if body is None else 'POST', path, body=body, headers=headers)
            res = conn.getresponse()
            data = res.read()
            if res.status != 200:
                raise RuntimeError(f'{path}: HTTP {res.status}')
            return json.loads(data), len(data)
        finally:
            conn.close()

    boot, _ = request('/api/bootstrap')
    token = boot.get('revision')
    ids = list(range(12, 0, -1))

    def operation(kind, sequence=-1):
        total = 0
        requests = 0
        if kind == 'archive':
            data, nbytes = request('/api/tasks?scope=all')
            assert len(data['tasks']) == size and {t['id'] for t in data['tasks']} == set(range(1, size+1))
            return nbytes, 1
        if kind == 'detail':
            task, nbytes = request('/api/tasks/1')
            assert task['id'] == 1 and [t['id'] for t in task['siblings']] == [1, 2]
            assert len(task['history']) == 1 and len(task['questions']) == 1
            return nbytes, 1
        if kind == 'mixed' and sequence % 10 == 0:
            title = f'benchmark-write-{sequence}'
            body = json.dumps({'title': title})
            initial, n = request('/api/tasks', body, title)
            replay, m = request('/api/tasks', body, title)
            assert initial == replay and len(initial['tasks']) == 1 and initial['tasks'][0]['title'] == title
            return n + m, 2
        if kind == 'poll':
            status, total = request('/api/bootstrap' + (f'?since={token}' if token else ''))
            requests = 1
            if status.get('unchanged'):
                assert token and status['revision'] == token
                return total, requests
            assert len(status['users']) == 800
        data, nbytes = request(QUESTIONS if kind == 'questions' else BOARD)
        items = data['questions' if kind == 'questions' else 'tasks']
        assert [x['id'] for x in items] == ids
        if kind == 'questions':
            assert all(len(q['messages']) == 3 for q in items)
        else:
            assert all(t['blocked'] and t['openQuestions'] == 1 for t in items)
        return total + nbytes, requests + 1

    for _ in range(8):
        for kind in phases:
            if kind == 'mixed':
                continue
            operation(kind)
    results = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
        for kind in phases:
            start = time.perf_counter()
            def run(due, sequence):
                sent = time.perf_counter()
                nbytes, reqs = operation(kind, sequence)
                end = time.perf_counter()
                return ((end-due)*1000, (sent-due)*1000, nbytes, reqs)
            pending = []
            for i in range(count):
                due = start + i / rate
                time.sleep(max(0, due-time.perf_counter()))
                pending.append(pool.submit(run, due, i))
            samples = [f.result() for f in pending]
            elapsed = time.perf_counter() - start
            times = sorted(x[0] for x in samples)
            results[kind] = dict(completed=len(times), elapsed_s=elapsed,
                p50_ms=times[math.ceil(count*.5)-1], p95_ms=times[math.ceil(count*.95)-1],
                p99_ms=times[math.ceil(count*.99)-1], max_ms=times[-1],
                bytes=sum(x[2] for x in samples), requests=sum(x[3] for x in samples), samples=samples)
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repo', type=Path, default=ROOT)
    parser.add_argument('--size', type=int, default=4000)
    parser.add_argument('--count', type=int, default=120)
    parser.add_argument('--rate', type=int, default=20, help='scheduled operations per second per measured phase')
    parser.add_argument('--phase', choices=(*STANDARD_PHASES, 'archive'), help='run a single phase, including full unfiltered board')
    args = parser.parse_args()
    phases = [args.phase] if args.phase else STANDARD_PHASES
    if args.size < 12 or min(args.rate, args.count) <= 0:
        parser.error('size >= 12 and positive rate/count required')
    repo = args.repo.resolve()
    app = repo / 'build/install/volunteers-coordination-interface/bin/volunteers-coordination-interface'
    with tempfile.TemporaryDirectory() as work:
        db = Path(work) / 'fixture.sqlite'
        cookie = secrets.token_hex(32)
        seed(db, repo / 'src/main/resources/schema.sql', cookie, args.size)
        env = {k: os.environ[k] for k in ('JAVA_HOME', 'PATH', 'LANG') if k in os.environ}
        env.update(HOST='127.0.0.1', PORT='0', DATABASE_PATH=str(db), JAVA_OPTS='-Xms256m -Xmx512m')
        proc = subprocess.Popen([app], cwd=work, env=env, stdout=subprocess.PIPE, text=True)
        try:
            port = int(proc.stdout.readline().strip().rsplit(':',1)[1])
            result = exercise(port, cookie, args.rate, args.count, args.size, phases)
            with sqlite3.connect(db) as ledger:
                rows = ledger.execute("SELECT title,count(*),count(audit.id) FROM tasks JOIN audit ON audit.task_id=tasks.id "
                                      "WHERE title LIKE 'benchmark-write-%' GROUP BY tasks.title").fetchall()
                expected = {f'benchmark-write-{i}' for i in range(0,args.count,10)} if 'mixed' in phases else set()
                assert {r[0] for r in rows} == expected and all(r[1:] == (1,1) for r in rows)
                assert ledger.execute('SELECT count(*) FROM tasks').fetchone()[0] == args.size + len(expected)
            print(json.dumps({'size':args.size, 'rate':args.rate, 'verified_writes':len(rows), 'results':result}))
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


if __name__ == '__main__':
    main()
