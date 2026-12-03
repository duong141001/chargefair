import json
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient

from chargefair.app import create_app
from chargefair.day_api import Approval, DayService, Request


class Clock:
    value = 0

    def __call__(self):
        return self.value


def setup_run(tmp_path):
    path = tmp_path / 'day.db'
    clock = Clock()
    service = DayService(path, clock)
    run_id = service.start(Request(request_id='start'))['run_id']
    return path, clock, service, run_id


def approval(version, key='approve'):
    return Approval(request_id=key, input_version=version, selected_candidate_id='earliest-departure')


def raw(candidate='earliest-departure'):
    return json.dumps({'selected_candidate_id': candidate, 'explanation': 'Fixture response.'})


def test_routes_original_and_day(tmp_path):
    client = TestClient(create_app(tmp_path / 'app.db'))
    assert client.get('/api/state').json()['scenario_id'] is None
    assert client.get('/api/day/runs/missing').status_code == 404
    result = client.post('/api/day/runs', json={'request_id': 'start'}).json()
    assert client.post('/api/day/runs', json={'request_id': 'start'}).json() == result
    conflict = client.post('/api/day/runs', json={'request_id': 'other'})
    assert conflict.status_code == 409
    assert conflict.json()['detail'] == {'code': 'day_run_exists', 'message': 'A day run already exists',
                                         'run_id': result['run_id'], 'status': 'running'}
    url = f"/api/day/runs/{result['run_id']}"
    state = client.get(url).json()
    assert len(state['vehicles']) == 24
    assert len({s['location_name'] for s in state['stations']}) == 3
    assert state['budget']['used'] == 0 and state['decision'] is None
    assert client.get(url).json() == state
    assert client.post(f'{url}/resume', json={'request_id': 'resume'}).status_code == 409
    DayService(tmp_path / 'app.db').pause()
    paused = client.get(url).json()
    conflict = client.post('/api/day/runs', json={'request_id': 'other'})
    assert conflict.status_code == 409
    assert conflict.json()['detail'] == {'code': 'day_run_exists', 'message': 'A day run already exists',
                                         'run_id': result['run_id'], 'status': 'paused'}
    assert client.get(url).json() == paused
    assert client.post(f'{url}/resume', json={'request_id': 'resume-paused'}).json() == result


def test_real_trigger_approval_restart_and_end_of_day(tmp_path):
    path, clock, service, run_id = setup_run(tmp_path)
    clock.value = 9
    assert service.tick(True) is None
    clock.value = 10
    context = service.tick(True)
    assert context['scenario_id'] == run_id
    assert set(context['affected_station_ids']) <= {'north', 'central', 'south'}
    assert context['affected_station_ids']
    assert len(json.dumps(context)) < 4096
    assert len(context['candidates']) == 2
    version = context['input_version']
    state = service.state(run_id)
    assert state['active_rule_id'] == 'equal-share' and state['decision']['status'] == 'in_flight'
    assert all(s['allocated_kw'] <= s['available_kw'] + 1e-7 for s in state['stations'])
    with pytest.raises(Exception, match='stale or invalid'):
        service.approve(run_id, approval(version))
    service.finish(context, (run_id, version, raw()))
    assert service.state(run_id)['decision']['status'] == 'ready'
    assert service.state(run_id)['active_rule_id'] == 'equal-share'
    with pytest.raises(Exception, match='stale or invalid'):
        service.approve(run_id, approval(version - 1, 'wrong'))
    receipt = service.approve(run_id, approval(version))
    assert receipt['simulated'] and receipt['affected_station_ids'] == context['affected_station_ids']
    assert service.state(run_id)['active_rule_id'] == 'earliest-departure'
    service.pause()
    before = service.state(run_id)
    clock.value = 20000
    restarted = DayService(path, clock)
    assert restarted.tick(True) is None
    assert restarted.state(run_id) == before
    restarted.resume(run_id, Request(request_id='resume'))
    assert restarted.state(run_id)['sim_time'] == before['sim_time']
    assert restarted.approve(run_id, approval(version)) == receipt
    clock.value += 3000
    restarted.tick(False)
    final = restarted.state(run_id)
    assert final['status'] == 'completed'
    assert final['summary']['on_time_count'] + final['summary']['missed_count'] == 24
    assert 'baseline_fallback' in {event['event'] for event in final['history']}
    assert all(v['charging_kw'] == 0 for v in final['vehicles'])


@pytest.mark.parametrize('kind', ['envelope', 'policy', 'stale', 'timeout'])
def test_bad_results_cannot_apply(tmp_path, kind):
    _, clock, service, run_id = setup_run(tmp_path)
    clock.value = 10
    context = service.tick(True)
    version = context['input_version']
    if kind == 'stale':
        clock.value = 150
        service.finish(context, (run_id, version, raw()))
    elif kind == 'timeout':
        service.finish(context, failure='timeout')
    else:
        service.finish(context, ('other' if kind == 'envelope' else run_id, version,
                                 raw('equal-share' if kind == 'policy' else 'earliest-departure')))
    state = service.state(run_id)
    assert state['budget']['used'] == 1 and state['active_rule_id'] == 'equal-share'
    assert state['decision']['status'] == {'stale': 'stale', 'timeout': 'timeout'}.get(kind, 'invalid')
    with pytest.raises(Exception, match='stale or invalid'):
        service.approve(run_id, approval(version))


def test_reservation_atomic_and_exhaustion(tmp_path):
    path, clock, service, run_id = setup_run(tmp_path)
    with service.transaction() as db:
        run = service.read(db, run_id)
        run['reserved'] = [-5, -4, -3, -2, -1]
        service.save(db, run)
    clock.value = 10
    with ThreadPoolExecutor(2) as workers:
        results = list(workers.map(lambda _: service.tick(True), range(2)))
    assert sum(ctx is not None for ctx in results) == 1
    service.pause()
    restarted = DayService(path, clock)
    restarted.resume(run_id, Request(request_id='resume'))
    assert restarted.tick(True) is None
    assert restarted.state(run_id)['budget'] == {'limit': 6, 'used': 6, 'remaining': 0, 'exhausted': True}
    assert any(e['event'] == 'interrupted' for e in restarted.state(run_id)['history'])
    clock.value = 5225 / 30  # not used: time is absolute; test next actual drop instead
    clock.value = 21600 / 30
    assert restarted.tick(True) is None
    assert restarted.state(run_id)['budget']['used'] == 6
    assert any(e['event'] == 'budget_exhausted' for e in restarted.state(run_id)['history'])
