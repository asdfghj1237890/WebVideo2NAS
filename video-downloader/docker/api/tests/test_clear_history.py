"""Real PostgreSQL lifecycle tests; run with WV2N_TEST_POSTGRES_URL.

The fixture creates a unique disposable schema from init-db.sql, then runs the
production migrations. It never uses the default/production DATABASE_URL.
"""
import asyncio
import importlib
import os
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.orm import sessionmaker


@pytest.fixture
def history_api(monkeypatch, tmp_path):
    url = os.getenv('WV2N_TEST_POSTGRES_URL')
    if not url:
        pytest.skip('Set WV2N_TEST_POSTGRES_URL to a disposable PostgreSQL test database')
    if make_url(url).get_backend_name() != 'postgresql':
        pytest.fail('History lifecycle tests require PostgreSQL')
    schema = 'history_test_' + uuid.uuid4().hex
    admin = create_engine(url)
    with admin.begin() as conn:
        conn.exec_driver_sql(f'CREATE SCHEMA {schema}')
    scoped = make_url(url).update_query_dict({'options': f'-csearch_path={schema},public'})
    engine = create_engine(scoped)
    docker = Path(__file__).resolve().parents[2]
    try:
        with engine.begin() as conn:
            conn.exec_driver_sql((docker / 'init-db.sql').read_text())
        monkeypatch.setenv('DATABASE_URL', scoped.render_as_string(hide_password=False))
        monkeypatch.setenv('API_KEY', 'history-feature-test-key')
        monkeypatch.setenv('RATE_LIMIT_PER_MINUTE', '0')
        monkeypatch.setenv('ALLOWED_CLIENT_CIDRS', '')
        monkeypatch.setenv('STAGING_DIR', str(tmp_path / '.staging'))
        import main
        api = importlib.reload(main)
        monkeypatch.setattr(api, 'engine', engine)
        api._ensure_schema()
        api._ensure_schema()  # idempotent upgrade
        Session = sessionmaker(bind=engine)
        def database():
            with Session() as session:
                yield session
        api.app.dependency_overrides[api.get_db] = database
        monkeypatch.syspath_prepend(str(docker / 'worker'))
        import worker
        worker = importlib.reload(worker)
        monkeypatch.setattr(worker, 'engine', engine)
        monkeypatch.setattr(worker, 'SessionLocal', Session)
        def add(status, *, mode='nas-direct', age=0, created_at=None):
            job_id = str(uuid.uuid4())
            staging = tmp_path / '.staging' / job_id
            with engine.begin() as conn:
                conn.execute(text('INSERT INTO jobs (id,url,title,status,created_at,completed_at,error_message) VALUES (:id,:url,:id,:status,:created,:at,:error)'),
                             {'id': job_id, 'url': 'https://example.com/video.mp4', 'status': status,
                              'created': created_at or datetime.now(UTC).replace(tzinfo=None),
                              'at': datetime.now(UTC).replace(tzinfo=None) - timedelta(hours=age) if status in ('completed','failed','cancelled') else None,
                              'error': 'kept error detail'})
                conn.execute(text('INSERT INTO job_metadata (job_id,mode,source_page,staging_dir) VALUES (:id,:mode,:source,:staging)'),
                             {'id': job_id, 'mode': mode, 'source': 'https://example.com/watch', 'staging': str(staging)})
            return job_id, staging
        yield SimpleNamespace(api=api, worker=worker, engine=engine, Session=Session, add=add)
    finally:
        if 'api' in locals():
            api.app.dependency_overrides.clear()
        engine.dispose()
        with admin.begin() as conn:
            conn.exec_driver_sql(f'DROP SCHEMA {schema} CASCADE')
        admin.dispose()


def run(h, operation):
    async def check():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=h.api.app), base_url='http://test',
                                     headers={'Authorization': 'Bearer history-feature-test-key'}) as client:
            await operation(client)
    asyncio.run(check())


async def snapshot(client):
    response = await client.get('/api/jobs?limit=20&include_active=true')
    assert response.headers['X-WV2N-Active-Jobs'] == 'complete'
    jobs = response.json()
    return {
        'created_through': max(job['created_at'] for job in jobs),
        'unfinished_job_ids': [job['id'] for job in jobs if job['status'] not in ('completed', 'failed', 'cancelled')],
        'failed_job_ids': [job['id'] for job in jobs if job['status'] == 'failed'],
    }


async def clear(client, payload=None):
    if payload is None:
        payload = await snapshot(client)
    return await client.post('/api/history/clear', json=payload)


def test_clear_hides_all_terminal_history_and_keeps_real_rows_metadata_and_files(history_api, tmp_path):
    h = history_api
    active = [h.add(s)[0] for s in ['pending','downloading','processing','merging','browser_pending','browser_uploading','browser_finalizing','future-state']]
    terminal = [h.add(s)[0] for s in ['completed', 'failed', 'cancelled'] * 9]
    video = tmp_path / 'kept.mp4'; video.write_bytes(b'unchanged')
    with h.engine.begin() as db:
        db.execute(text('UPDATE jobs SET file_path=:path'), {'path': str(video)})
    async def check(client):
        assert len((await client.get('/api/jobs?limit=20')).json()) == 20
        payload = await snapshot(client)
        assert set(payload['unfinished_job_ids']) == set(active)
        for headers in ({'Authorization': ''}, {'Authorization': 'Bearer wrong'}):
            assert (await client.post('/api/history/clear', headers=headers, json=payload)).status_code == 401
        response = await clear(client, payload)
        assert response.status_code == 200 and response.json() == {'cleared': len(terminal)}
        assert (await clear(client, payload)).json() == {'cleared': 0}
        for path in ['/api/jobs?limit=50', '/api/jobs?limit=1&status=completed', '/api/jobs?limit=0&include_active=true']:
            rows = (await client.get(path)).json()
            assert not set(terminal) & {j['id'] for j in rows}
        assert {j['id'] for j in (await client.get('/api/jobs?limit=1&include_active=true')).json()} == set(active)
        assert (await client.get('/api/jobs/' + terminal[0])).status_code == 200
        with h.engine.connect() as db:
            assert db.execute(text('SELECT count(*) FROM jobs')).scalar() == len(active) + len(terminal)
            assert db.execute(text('SELECT count(*) FROM job_metadata')).scalar() == len(active) + len(terminal)
            assert db.execute(text('SELECT count(*) FROM jobs WHERE cleared_at IS NOT NULL')).scalar() == len(terminal)
            assert db.execute(text('SELECT count(*) FROM jobs WHERE cleared_at IS NOT NULL AND id = ANY(CAST(:ids AS uuid[]))'), {'ids': active}).scalar() == 0
        assert video.read_bytes() == b'unchanged'
    run(h, check)


def test_cancel_then_clear_preserves_worker_cancellation_and_later_metadata_writes(history_api, tmp_path):
    h = history_api
    job_id, _ = h.add('downloading')
    output = tmp_path / 'worker-output.mp4'; output.write_bytes(b'cancelled output')
    async def check(client):
        assert (await client.delete('/api/jobs/' + job_id)).status_code == 200
        assert (await clear(client)).json() == {'cleared': 1}
        w = h.worker.DownloadWorker.__new__(h.worker.DownloadWorker)
        with h.Session() as db:
            w.db = db
            assert w.is_job_cancelled(job_id)
            assert not w._commit_published_output(job_id, str(output), output.stat().st_size, context='test')
            assert not output.exists()  # cancellation still removes the worker's publication
            db.execute(text('INSERT INTO job_metadata (job_id,duration) VALUES (:id,10) ON CONFLICT (job_id) DO UPDATE SET duration=EXCLUDED.duration'), {'id': job_id}); db.commit()
            assert db.execute(text('SELECT 1')).scalar() == 1
    run(h, check)


def test_cleared_browser_staging_remains_reapable_and_retry_becomes_visible(history_api, monkeypatch):
    h = history_api
    job_id, staging = h.add('failed', mode='browser')
    staging.mkdir(parents=True); (staging / 'piece').write_bytes(b'temporary')
    async def check(client):
        assert (await clear(client)).json() == {'cleared': 1}
        monkeypatch.setattr(h.worker, 'redis_client', SimpleNamespace(lrange=lambda *a: []))
        h.worker._reap_stale_browser_jobs()
        assert staging.exists()  # still inside the cleanup grace period
        with h.engine.begin() as db:
            db.execute(text('UPDATE jobs SET completed_at=:at WHERE id=:id'),
                       {'at': datetime.now(UTC).replace(tzinfo=None) - timedelta(hours=7), 'id': job_id})
        h.worker._reap_stale_browser_jobs()
        assert not staging.exists()
        w = h.worker.DownloadWorker.__new__(h.worker.DownloadWorker)
        with h.Session() as db:
            w.db = db
            assert w.update_job_status(job_id, 'downloading', progress=0)
        assert job_id in {j['id'] for j in (await client.get('/api/jobs')).json()}
        with h.Session() as db:
            w.db = db
            assert w.update_job_status(job_id, 'completed')
        assert (await clear(client)).json() == {'cleared': 1}
    run(h, check)


def test_api_and_worker_migrate_the_legacy_schema_idempotently(history_api):
    h = history_api
    for module in (h.api, h.worker):
        with h.engine.begin() as db:
            db.execute(text('ALTER TABLE jobs DROP COLUMN cleared_at'))
        module._ensure_schema()
        module._ensure_schema()
        with h.engine.connect() as db:
            row = db.execute(text("SELECT is_nullable,data_type FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='jobs' AND column_name='cleared_at'")).one()
            assert row.is_nullable == 'YES' and row.data_type == 'timestamp without time zone'


def test_clear_snapshot_keeps_new_jobs_and_unseen_outcomes(history_api, caplog):
    h = history_api
    cutoff = datetime(2026, 11, 1, 12, 0, 0, 123456)
    old, _ = h.add('failed', created_at=cutoff)
    recovered, _ = h.add('failed', created_at=cutoff - timedelta(minutes=1))
    unfinished, _ = h.add('downloading', created_at=cutoff - timedelta(minutes=2))
    active, _ = h.add('pending', created_at=cutoff - timedelta(minutes=3))

    async def check(client):
        payload = await snapshot(client)
        assert payload['created_through'] == cutoff.isoformat()
        assert set(payload['unfinished_job_ids']) == {active, unfinished}
        assert set(payload['failed_job_ids']) == {old, recovered}
        # A still-active row cannot be cleared even if its exclusion is omitted.
        payload['unfinished_job_ids'].remove(active)
        newer, _ = h.add('completed', created_at=cutoff + timedelta(microseconds=1))
        w = h.worker.DownloadWorker.__new__(h.worker.DownloadWorker)
        with h.Session() as db:
            w.db = db
            assert w.update_job_status(unfinished, 'failed') is True
            assert w.update_job_status(recovered, 'completed') is True
        with caplog.at_level('INFO'):
            assert (await clear(client, payload)).json() == {'cleared': 1}
        assert 'Cleared 1 finished history entries' in caplog.text
        assert {j['id'] for j in (await client.get('/api/jobs')).json()} == {active, unfinished, recovered, newer}
        with h.Session() as db:
            w.db = db
            assert w.update_job_status(old, 'failed') is True
            assert old not in {j['id'] for j in (await client.get('/api/jobs')).json()}
            assert w.update_job_status(old, 'completed') is True
        assert old in {j['id'] for j in (await client.get('/api/jobs')).json()}
    run(h, check)


def test_invalid_clear_snapshot_is_rejected(history_api):
    h = history_api
    job_id, _ = h.add('completed')

    async def check(client):
        payload = await snapshot(client)
        for invalid in (
            {},
            {**payload, 'created_through': 'not-a-timestamp'},
            {**payload, 'unfinished_job_ids': ['not-a-uuid']},
            {**payload, 'unfinished_job_ids': [str(uuid.uuid4()) for _ in range(1001)]},
        ):
            assert (await clear(client, invalid)).status_code == 422
        assert {j['id'] for j in (await client.get('/api/jobs')).json()} == {job_id}
    run(h, check)


def test_retry_and_cancel_reset_cleared_history_marker(history_api, monkeypatch):
    h = history_api
    job_id, _ = h.add('failed')
    queued = []
    monkeypatch.setattr(h.worker, 'redis_client', SimpleNamespace(rpush=lambda *args: queued.append(args)))

    async def check(client):
        assert (await clear(client)).json() == {'cleared': 1}
        w = h.worker.DownloadWorker.__new__(h.worker.DownloadWorker)
        with h.Session() as db:
            w.db = db
            w._handle_job_failure(job_id, {}, RuntimeError('transient failure'))
            assert db.execute(text('SELECT cleared_at FROM jobs WHERE id=:id'), {'id': job_id}).scalar_one() is None
        assert queued == [('download_queue', job_id)]
        assert (await client.delete('/api/jobs/' + job_id)).status_code == 200

        for status in ('pending', 'downloading'):
            # Rows left by older code may already carry a marker on retry.
            stale, _ = h.add(status)
            with h.engine.begin() as db:
                db.execute(text('UPDATE jobs SET cleared_at=now() WHERE id=:id'), {'id': stale})
            assert (await client.delete('/api/jobs/' + stale)).status_code == 200
            assert stale in {j['id'] for j in (await client.get('/api/jobs?status=cancelled')).json()}
        assert job_id in {j['id'] for j in (await client.get('/api/jobs?status=cancelled')).json()}
    run(h, check)
